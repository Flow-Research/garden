import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import {
  parseJsonBody,
  reactionBodySchema,
} from '@/lib/server/validation/issues'
import { badRequest, toIssueReaction } from '@/lib/server/control-plane'
import { requireIssueAccess } from '@/lib/server/issue-access'
import { addReactionRow, removeReactionRow } from '@/lib/server/queries/issues'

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

        const row = await addReactionRow(access.db, {
          workspaceId: access.issue.workspaceId,
          target: { kind: 'issue', issueId: access.issue.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return Response.json(
          toIssueReaction({ ...row, issueId: access.issue.id }),
        )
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

        await removeReactionRow(access.db, {
          target: { kind: 'issue', issueId: access.issue.id },
          actor: { actorType: 'member', actorId: access.session.user.id },
          emoji: bodyResult.value.emoji,
        })
        return new Response(null, { status: 204 })
      },
    },
  },
})
