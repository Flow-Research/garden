import { createFileRoute } from '@tanstack/react-router'
import { and, eq } from 'drizzle-orm'
import { Result, TaggedError } from 'better-result'
import { requireAppRequestContext } from '@/lib/server/context'
import { schema } from '@/lib/server/db'
import {
  badRequest,
  forbidden,
  requireSession,
  unauthorized,
} from '@/lib/server/control-plane'
import {
  parseJsonBody,
  updateWorkspaceMemberBodySchema,
} from '@/lib/server/validation/workspaces'
import {
  canEditMemberGithubIdentity,
  linkOrRefreshMemberGithubIdentity,
  readActorWorkspaceRole,
  readWorkspaceMember,
  toMemberResponse,
  WorkspaceMemberGithubError,
} from '@/lib/server/workspace-members'
import { isWorkspaceManager } from '@/lib/server/team-access'
import { disconnectConnectorSync } from '@/lib/server/connector-sync/disconnect'
import { GOOGLE_DRIVE_CONNECTOR } from '@/lib/server/connector-sync/drive-adapter'
import { createGardenLogger, errorFields } from '@garden/observability/logger'

class WorkspaceMemberRoleUpdateError extends TaggedError(
  'WorkspaceMemberRoleUpdateError',
)<{
  message: string
  status: number
  cause?: unknown
}>() {}

function messageFromCause(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

export const Route = createFileRoute('/api/workspaces/$id/members/$memberId')({
  server: {
    handlers: {
      /**
       * Updates member role (Better Auth) and/or GitHub identity (Garden member
       * row). Role changes keep Better Auth as the permission boundary. GitHub
       * link/unlink is owner/admin only, for every row including their own;
       * plain members get 403 even on their own row.
       */
      PATCH: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()
        const bodyResult = await parseJsonBody(
          request,
          updateWorkspaceMemberBodySchema,
          'Invalid member payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value
        const [auth, db] = await Promise.all([
          appContext.auth.getAuth(),
          appContext.db(),
        ])

        const result = await Result.gen(async function* () {
          // Permission before the member read: otherwise 404 vs 403 tells a
          // non-manager which member ids exist in the workspace.
          const actorRole = yield* Result.await(
            Result.tryPromise({
              try: () =>
                readActorWorkspaceRole({
                  db,
                  workspaceId: params.id,
                  actorUserId: session.user.id,
                }),
              catch: (cause) =>
                new WorkspaceMemberRoleUpdateError({
                  message: messageFromCause(
                    cause,
                    'Failed to check member permission',
                  ),
                  status: 500,
                  cause,
                }),
            }),
          )
          if (!isWorkspaceManager(actorRole)) {
            return Result.err(
              new WorkspaceMemberGithubError({
                message: 'Only a workspace owner or admin can update members',
                status: 403,
              }),
            )
          }

          const existing = yield* Result.await(
            Result.tryPromise({
              try: async () =>
                await readWorkspaceMember({
                  db,
                  workspaceId: params.id,
                  memberId: params.memberId,
                }),
              catch: (cause) =>
                new WorkspaceMemberRoleUpdateError({
                  message: messageFromCause(cause, 'Failed to read member'),
                  status: 500,
                  cause,
                }),
            }),
          )

          if (!existing) {
            return Result.err(
              new WorkspaceMemberRoleUpdateError({
                message: 'Member not found',
                status: 404,
              }),
            )
          }

          // GitHub identity before role: schema rejects combined bodies, and
          // this order still avoids a role write when identity auth fails.
          if (
            body.github_user_id !== undefined &&
            body.github_login !== undefined
          ) {
            if (
              !canEditMemberGithubIdentity({
                actorRole,
                targetRole: existing.role,
              })
            ) {
              return Result.err(
                new WorkspaceMemberGithubError({
                  message:
                    "Only a workspace owner can update an owner's GitHub identity",
                  status: 403,
                }),
              )
            }

            yield* Result.await(
              linkOrRefreshMemberGithubIdentity({
                db,
                workspaceId: params.id,
                memberId: params.memberId,
                existingGithubUserId: existing.githubUserId,
                githubUserId: body.github_user_id,
                githubLogin: body.github_login,
              }),
            )
          }

          const nextRole = body.role
          if (nextRole !== undefined) {
            yield* Result.await(
              Result.tryPromise({
                try: async () => {
                  await auth.api.updateMemberRole({
                    headers: request.headers,
                    body: {
                      memberId: params.memberId,
                      organizationId: params.id,
                      role: nextRole,
                    },
                  })
                },
                catch: (cause) =>
                  new WorkspaceMemberRoleUpdateError({
                    message: messageFromCause(
                      cause,
                      'Failed to update member role',
                    ),
                    status: 400,
                    cause,
                  }),
              }),
            )
          }

          const member = yield* Result.await(
            Result.tryPromise({
              try: async () =>
                await readWorkspaceMember({
                  db,
                  workspaceId: params.id,
                  memberId: params.memberId,
                }),
              catch: (cause) =>
                new WorkspaceMemberRoleUpdateError({
                  message: messageFromCause(
                    cause,
                    'Failed to read updated member',
                  ),
                  status: 500,
                  cause,
                }),
            }),
          )

          if (!member) {
            return Result.err(
              new WorkspaceMemberRoleUpdateError({
                message: 'Member not found',
                status: 404,
              }),
            )
          }

          return Result.ok(toMemberResponse(member))
        })

        return result.match({
          ok: (member) => Response.json(member),
          err: (error) => {
            if (
              error instanceof WorkspaceMemberGithubError &&
              error.status === 403
            ) {
              return forbidden(error.message)
            }
            return Response.json(
              { error: error.message },
              { status: error.status },
            )
          },
        })
      },
      DELETE: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()
        const auth = await appContext.auth.getAuth()
        const db = await appContext.db()
        const [member] = await db
          .select({ userId: schema.member.userId })
          .from(schema.member)
          .where(
            and(
              eq(schema.member.id, params.memberId),
              eq(schema.member.organizationId, params.id),
            ),
          )
        await auth.api.removeMember({
          headers: request.headers,
          body: {
            memberIdOrEmail: params.memberId,
            organizationId: params.id,
          },
        })
        if (member?.userId) {
          await db
            .update(schema.project)
            .set({ leadType: null, leadId: null })
            .where(
              and(
                eq(schema.project.workspaceId, params.id),
                eq(schema.project.leadType, 'member'),
                eq(schema.project.leadId, member.userId),
              ),
            )
          const cleared = await disconnectConnectorSync(appContext.env, db, {
            workspaceId: params.id,
            userId: member.userId,
            connector: GOOGLE_DRIVE_CONNECTOR,
          })
          if (cleared.isErr()) {
            createGardenLogger({
              service: 'garden-staging',
              component: 'workspace-members',
            }).error('connector_sync.leave_cleanup_failed', {
              workspaceId: params.id,
              connector: GOOGLE_DRIVE_CONNECTOR,
              ...errorFields(cleared.error),
            })
          }
        }
        return new Response(null, { status: 204 })
      },
    },
  },
})
