import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type DocumentAccessRow = {
  filename: string
  fileType: string
  hostName: string | null
  ownerUserId: string
  threadId: string | null
  workspaceId: string
}

/**
 * Document row joined to its chat thread agent host. Null when the document
 * id is missing or the thread/agent join fails.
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
      ownerUserId: schema.document.ownerUserId,
      threadId: schema.document.threadId,
      workspaceId: schema.document.workspaceId,
    })
    .from(schema.document)
    .innerJoin(
      schema.chatThread,
      eq(schema.document.threadId, schema.chatThread.id),
    )
    .innerJoin(schema.agent, eq(schema.chatThread.agentId, schema.agent.id))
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
