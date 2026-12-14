import {
  addReaction,
  listCommentReactions,
  listIssueReactions,
  removeReaction,
  type ReactionActor,
  type ReactionTarget,
} from '@garden/db/reactions'
import type { Db } from '@/lib/server/db'

export type { ReactionActor, ReactionTarget }

/**
 * Issue and comment reactions. Wraps `@garden/db/reactions` so API routes
 * never import `@garden/db` directly.
 */
export async function addReactionRow(
  db: Db,
  input: {
    workspaceId: string
    target: ReactionTarget
    actor: ReactionActor
    emoji: string
  },
) {
  return await addReaction(db, input)
}

export async function removeReactionRow(
  db: Db,
  input: { target: ReactionTarget; actor: ReactionActor; emoji: string },
) {
  await removeReaction(db, input)
}

export async function listIssueReactionRows(db: Db, issueId: string) {
  return await listIssueReactions(db, { issueId })
}

export async function listCommentReactionRows(db: Db, commentIds: string[]) {
  return await listCommentReactions(db, { commentIds })
}
