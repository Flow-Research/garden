import { and, eq, sql } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

const ratings = schema.chatMessageRating

/** Lists the signed-in thread owner's saved ratings for one chat. */
export function listChatMessageRatings(
  db: Db,
  threadId: string,
  userId: string,
) {
  return db
    .select({ messageId: ratings.messageId, rating: ratings.rating })
    .from(ratings)
    .where(and(eq(ratings.threadId, threadId), eq(ratings.userId, userId)))
}

/** Stores or clears one rating for a reply whose membership has been verified. */
export async function saveChatMessageRating(
  db: Db,
  input: {
    threadId: string
    userId: string
    messageId: string
    rating: 'up' | 'down' | null
    modelId: string | null
    traceId: string | null
  },
): Promise<'saved' | 'thread_not_found'> {
  const { threadId, userId, messageId, rating, modelId, traceId } = input
  const threads = schema.chatThread
  return db.transaction(async (tx) => {
    // Hold the parent row through the write so a concurrent delete either
    // wins here or waits and cascades the saved rating afterward.
    const [thread] = await tx
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.id, threadId), eq(threads.ownerUserId, userId)))
      .for('key share')
    if (!thread) return 'thread_not_found'

    if (rating === null) {
      await tx
        .delete(ratings)
        .where(
          and(
            eq(ratings.threadId, threadId),
            eq(ratings.userId, userId),
            eq(ratings.messageId, messageId),
          ),
        )
    } else {
      await tx
        .insert(ratings)
        .values({ threadId, userId, messageId, rating, modelId, traceId })
        .onConflictDoUpdate({
          target: [ratings.threadId, ratings.userId, ratings.messageId],
          set: {
            rating,
            modelId,
            traceId,
            // An older transaction can write after a newer one commits.
            updatedAt: sql`greatest(${ratings.updatedAt}, clock_timestamp())`,
          },
        })
    }
    return 'saved'
  })
}
