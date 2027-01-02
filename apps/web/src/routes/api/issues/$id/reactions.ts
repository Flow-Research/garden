import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  parseJsonBody,
  reactionBodySchema,
} from '@/lib/server/validation/issues'
import { badRequest, toIssueReaction } from '@/lib/server/control-plane'
import { requireIssueAccess } from '@/lib/server/issue-access'
import {
  addReaction,
  removeReaction,
} from '@/lib/server/issues/reactions-service'
import { serviceErrorResponse } from '@/lib/server/service-error-response'

export const Route = createFileRoute('/api/issues/$id/reactions')({
  server: {
    handlers: {
      /** Adds the caller's reaction. Adding the same emoji twice is a no-op. */
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const access = await requireIssueAccess(appContext, params.id)
        if (access instanceof Response) return access

        const bodyResult = await parseJsonBody(
          request,
          reactionBodySchema,
          'Emoji is required',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)

        const added = await addReaction(access.db, {
          workspaceId: access.issue.workspaceId,
          target: { kind: 'issue', issueId: access.issue.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return added.match({
          ok: (row) =>
            Response.json(
              toIssueReaction({ ...row, issueId: access.issue.id }),
            ),
          err: (error) => serviceErrorResponse(error),
        })
      },
      /** Removes the caller's reaction with the emoji in the body. */
      DELETE: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const access = await requireIssueAccess(appContext, params.id)
        if (access instanceof Response) return access

        const bodyResult = await parseJsonBody(
          request,
          reactionBodySchema,
          'Emoji is required',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)

        const removed = await removeReaction(access.db, {
          target: { kind: 'issue', issueId: access.issue.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return removed.match({
          ok: () => new Response(null, { status: 204 }),
          err: (error) => serviceErrorResponse(error),
        })
      },
    },
  },
})
