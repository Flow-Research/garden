import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type DocumentAccessRow = {
  filename: string
  fileType: string
  hostName: string | null
  threadId: string | null
  threadOwnerUserId: string
  workspaceId: string
}

/**
 * Document row joined to its chat thread agent host. Null when the document
 * id is missing or the thread/agent join fails. Joins match workspace so a
 * document recorded under another workspace never looks present.
 */
export async function getDocumentAccessRow(
  db: Db,
  documentId: string,
): Promise<DocumentAccessRow | null> {
  const [row] = await db
    .select({
      filename: schema.document.filename,
      fileType: schema.document.fileType,
      hostName: schema.agent.hostName,
      threadId: schema.document.threadId,
      threadOwnerUserId: schema.chatThread.ownerUserId,
      workspaceId: schema.document.workspaceId,
    })
    .from(schema.document)
    .innerJoin(
      schema.chatThread,
      and(
        eq(schema.document.threadId, schema.chatThread.id),
        eq(schema.document.workspaceId, schema.chatThread.workspaceId),
      ),
    )
    .innerJoin(
      schema.agent,
      and(
        eq(schema.chatThread.agentId, schema.agent.id),
        eq(schema.chatThread.workspaceId, schema.agent.workspaceId),
      ),
    )
    .where(eq(schema.document.id, documentId))
    .limit(1)
  return row ?? null
}

/** True when the user is a member of the document's workspace. */
export async function isDocumentWorkspaceMember(
  db: Db,
  input: { workspaceId: string; userId: string },
): Promise<boolean> {
  const [membership] = await db
    .select({ id: schema.member.id })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, input.workspaceId),
        eq(schema.member.userId, input.userId),
      ),
    )
    .limit(1)
  return Boolean(membership)
}
