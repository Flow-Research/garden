import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  parseJsonBody,
  reactionBodySchema,
} from '@/lib/server/validation/issues'
import {
  badRequest,
  notFound,
  toCommentReaction,
} from '@/lib/server/control-plane'
import { requireIssueAccess } from '@/lib/server/issue-access'
import { getCommentIssueId } from '@/lib/server/queries/issues'
import {
  addReaction,
  removeReaction,
} from '@/lib/server/issues/reactions-service'
import { serviceErrorResponse } from '@/lib/server/service-error-response'

async function loadCommentIssueId(
  appContext: ReturnType<typeof requireAppRequestContext>,
  commentId: string,
) {
  const db = await appContext.db()
  return await getCommentIssueId(db, commentId)
}

export const Route = createFileRoute('/api/comments/$id/reactions')({
  server: {
    handlers: {
      /** Adds the caller's reaction. Adding the same emoji twice is a no-op. */
      POST: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const bodyResult = await parseJsonBody(
          request,
          reactionBodySchema,
          'Emoji is required',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)

        const issueId = await loadCommentIssueId(appContext, params.id)
        if (!issueId) return notFound('Comment not found')
        const access = await requireIssueAccess(appContext, issueId)
        if (access instanceof Response) return access

        const added = await addReaction(access.db, {
          workspaceId: access.issue.workspaceId,
          target: { kind: 'comment', commentId: params.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return added.match({
          ok: (row) =>
            Response.json(toCommentReaction({ ...row, commentId: params.id })),
          err: (error) => serviceErrorResponse(error),
        })
      },
      /** Removes the caller's reaction with the emoji in the body. */
      DELETE: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const bodyResult = await parseJsonBody(
          request,
          reactionBodySchema,
          'Emoji is required',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)

        const issueId = await loadCommentIssueId(appContext, params.id)
        if (!issueId) return notFound('Comment not found')
        const access = await requireIssueAccess(appContext, issueId)
        if (access instanceof Response) return access

        const removed = await removeReaction(access.db, {
          target: { kind: 'comment', commentId: params.id },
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
