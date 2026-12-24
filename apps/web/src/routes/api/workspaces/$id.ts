import { createFileRoute } from '@tanstack/react-router'
import { Result } from 'better-result'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  parseJsonBody,
  updateWorkspaceBodySchema,
} from '@/lib/server/validation/workspaces'
import { refreshChatThreadPromptConfig } from '@/lib/server/chat-agents'
import { logApiFailure } from '@/lib/server/api-logging'
import { listWorkspaceChatThreadHosts } from '@/lib/server/queries/workspaces/chat-thread-hosts'
import {
  badRequest,
  notFound,
  requireSession,
  toWorkspaceFromOrganization,
  unauthorized,
} from '@/lib/server/control-plane'

type FullOrganization = {
  id: string
  name: string
  slug: string
  createdAt: Date | string
  logo?: string | null
  metadata?: unknown
  description?: string | null
  context?: string | null
  settings?: unknown
  plan?: string | null
  updatedAt?: Date | string | null
  members: Array<{
    userId: string
    role: string
  }>
} | null

/**
 * `/api/workspaces/$id` get/patch. Better Auth owns org update; chat-thread
 * host lookup lives in `queries/workspaces` so this route stays drizzle-free.
 * Prompt refresh is a best-effort side effect of a saved update.
 */
export const Route = createFileRoute('/api/workspaces/$id')({
  server: {
    handlers: {
      GET: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const auth = await appContext.auth.getAuth()
        const organization = (await auth.api.getFullOrganization({
          headers: request.headers,
          query: {
            organizationId: params.id,
          },
        })) as FullOrganization

        if (!organization) return notFound('Workspace not found')

        const role =
          organization.members.find(
            (member) => member.userId === session.user.id,
          )?.role ?? 'member'

        return Response.json(toWorkspaceFromOrganization(organization, role))
      },
      PATCH: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const bodyResult = await parseJsonBody(
          request,
          updateWorkspaceBodySchema,
          'Invalid workspace payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value

        const auth = await appContext.auth.getAuth()
        const data: Record<string, unknown> = {}
        if (typeof body.name === 'string') data.name = body.name
        if (typeof body.slug === 'string') data.slug = body.slug
        if (typeof body.description === 'string') {
          data.description = body.description
        }
        if (typeof body.context === 'string') data.context = body.context
        if (Object.prototype.hasOwnProperty.call(body, 'settings')) {
          data.settings = body.settings
        }

        await auth.api.updateOrganization({
          headers: request.headers,
          body: {
            organizationId: params.id,
            data,
          },
        })

        const organization = (await auth.api.getFullOrganization({
          headers: request.headers,
          query: {
            organizationId: params.id,
          },
        })) as FullOrganization

        if (!organization) return notFound('Workspace not found')

        const role =
          organization.members.find(
            (member) => member.userId === session.user.id,
          )?.role ?? 'member'

        const threadLookup = await Result.tryPromise(async () =>
          listWorkspaceChatThreadHosts(await appContext.db(), params.id),
        )
        if (threadLookup.isErr()) {
          logApiFailure({
            request,
            event: 'workspace.update.thread_lookup_failed',
            fields: { workspaceId: params.id },
            error: threadLookup.error,
            level: 'warn',
          })
        } else {
          await Promise.all(
            threadLookup.value.map(async ({ id: threadId, hostName }) => {
              if (!hostName) return
              const refresh = await Result.tryPromise(() =>
                refreshChatThreadPromptConfig({ threadId, hostName }),
              )
              if (refresh.isErr()) {
                logApiFailure({
                  request,
                  event: 'workspace.update.prompt_refresh_failed',
                  fields: { workspaceId: params.id, threadId },
                  error: refresh.error,
                  level: 'warn',
                })
              }
            }),
          )
        }

        return Response.json(toWorkspaceFromOrganization(organization, role))
      },
    },
  },
})
