import { and, eq } from 'drizzle-orm'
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
  },
) {
  const { threadId, userId, messageId, rating } = input
  if (rating === null) {
    await db
      .delete(ratings)
      .where(
        and(
          eq(ratings.threadId, threadId),
          eq(ratings.userId, userId),
          eq(ratings.messageId, messageId),
        ),
      )
    return
  }

  await db
    .insert(ratings)
    .values({ threadId, userId, messageId, rating })
    .onConflictDoUpdate({
      target: [ratings.threadId, ratings.userId, ratings.messageId],
      set: { rating },
    })
}
