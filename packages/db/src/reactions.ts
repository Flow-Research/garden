import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray } from 'drizzle-orm'
import type { GardenDatabase } from './client.js'
import * as schema from './schema/index.js'
import type { issueReactionActorTypeValues } from './schema/issue-values.js'

/**
 * Emoji reactions on issues and issue comments, stored in `issue_reaction`.
 *
 * Adding is idempotent: a second add of the same emoji by the same actor
 * returns the row that already exists. Removing deletes only the caller's
 * row for that emoji, so one person cannot clear another person's reaction.
 */

type GardenDb = GardenDatabase

export type ReactionActorType = (typeof issueReactionActorTypeValues)[number]

export type IssueReactionRow = typeof schema.issueReaction.$inferSelect

/** The thing a reaction is on: an issue or one comment. */
export type ReactionTarget =
  | { kind: 'issue'; issueId: string }
  | { kind: 'comment'; commentId: string }

export interface ReactionActor {
  actorType: ReactionActorType
  actorId: string
}

function targetCondition(target: ReactionTarget) {
  return target.kind === 'issue'
    ? eq(schema.issueReaction.issueId, target.issueId)
    : eq(schema.issueReaction.commentId, target.commentId)
}

function actorEmojiCondition(actor: ReactionActor, emoji: string) {
  return and(
    eq(schema.issueReaction.actorType, actor.actorType),
    eq(schema.issueReaction.actorId, actor.actorId),
    eq(schema.issueReaction.emoji, emoji),
  )
}

/**
 * Store a reaction and return it. When the actor already reacted with this
 * emoji, returns the existing row instead of adding a second one.
 */
export async function addReaction(
  db: GardenDb,
  args: {
    workspaceId: string
    target: ReactionTarget
    actor: ReactionActor
    emoji: string
  },
  retriesLeft = 1,
): Promise<IssueReactionRow> {
  const { target, actor, emoji } = args
  const conflictTarget =
    target.kind === 'issue'
      ? schema.issueReaction.issueId
      : schema.issueReaction.commentId
  const [inserted] = await db
    .insert(schema.issueReaction)
    .values({
      id: randomUUID(),
      workspaceId: args.workspaceId,
      issueId: target.kind === 'issue' ? target.issueId : null,
      commentId: target.kind === 'comment' ? target.commentId : null,
      actorType: actor.actorType,
      actorId: actor.actorId,
      emoji,
    })
    .onConflictDoNothing({
      target: [
        conflictTarget,
        schema.issueReaction.actorType,
        schema.issueReaction.actorId,
        schema.issueReaction.emoji,
      ],
    })
    .returning()
  if (inserted) return inserted

  const [existing] = await db
    .select()
    .from(schema.issueReaction)
    .where(and(targetCondition(target), actorEmojiCondition(actor, emoji)))
    .limit(1)
  if (existing) return existing
  // The conflicting row was deleted between the insert and this read, by the
  // same actor removing the reaction. Try once more, then give up so a
  // add/remove loop cannot keep this request running.
  if (retriesLeft > 0) return await addReaction(db, args, retriesLeft - 1)
  throw new Error('Reaction changed during add; try again')
}

/** Delete the actor's reaction with this emoji. Missing rows are a no-op. */
export async function removeReaction(
  db: GardenDb,
  args: { target: ReactionTarget; actor: ReactionActor; emoji: string },
): Promise<void> {
  await db
    .delete(schema.issueReaction)
    .where(
      and(
        targetCondition(args.target),
        actorEmojiCondition(args.actor, args.emoji),
      ),
    )
}

/** Reactions on one issue, oldest first. */
export async function listIssueReactions(
  db: GardenDb,
  args: { issueId: string },
): Promise<IssueReactionRow[]> {
  return await db
    .select()
    .from(schema.issueReaction)
    .where(eq(schema.issueReaction.issueId, args.issueId))
    .orderBy(asc(schema.issueReaction.createdAt))
}

/** Reactions on the given comments, oldest first. */
export async function listCommentReactions(
  db: GardenDb,
  args: { commentIds: string[] },
): Promise<IssueReactionRow[]> {
  if (args.commentIds.length === 0) return []
  return await db
    .select()
    .from(schema.issueReaction)
    .where(inArray(schema.issueReaction.commentId, args.commentIds))
    .orderBy(asc(schema.issueReaction.createdAt))
}
