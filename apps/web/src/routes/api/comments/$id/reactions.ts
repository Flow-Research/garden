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
import {
  addReactionRow,
  getCommentIssueId,
  removeReactionRow,
} from '@/lib/server/queries/issues'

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

        const row = await addReactionRow(access.db, {
          workspaceId: access.issue.workspaceId,
          target: { kind: 'comment', commentId: params.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return Response.json(
          toCommentReaction({ ...row, commentId: params.id }),
        )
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

        await removeReactionRow(access.db, {
          target: { kind: 'comment', commentId: params.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return new Response(null, { status: 204 })
      },
    },
  },
})
