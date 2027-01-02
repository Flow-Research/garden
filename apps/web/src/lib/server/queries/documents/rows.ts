import { and, desc, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type DocumentMetadataRow = {
  id: string
  filename: string
  fileType: string
  sizeBytes: number
  pageCount: number | null
  structureTree: unknown
  status: string
  updatedAt: Date | null
}

export type ThreadDocumentListRow = {
  id: string
  filename: string
  fileType: string
  status: string
  sizeBytes: number
  pageCount: number | null
  structureTree: unknown
  versionId: string | null
  versionNumber: number | null
  updatedAt: Date | null
}

/** Metadata columns for `GET /api/documents/$id/metadata`. */
export async function getDocumentMetadataById(
  db: Db,
  documentId: string,
): Promise<DocumentMetadataRow | null> {
  const [row] = await db
    .select({
      id: schema.document.id,
      filename: schema.document.filename,
      fileType: schema.document.fileType,
      sizeBytes: schema.document.sizeBytes,
      pageCount: schema.document.pageCount,
      structureTree: schema.document.structureTree,
      status: schema.document.status,
      updatedAt: schema.document.updatedAt,
    })
    .from(schema.document)
    .where(eq(schema.document.id, documentId))
    .limit(1)
  return row ?? null
}

/**
 * Thread attachment list with current version columns. Scoped to both
 * thread and workspace so a leaked thread id cannot cross workspaces.
 */
export async function listThreadDocumentsWithVersions(
  db: Db,
  input: { threadId: string; workspaceId: string },
): Promise<ThreadDocumentListRow[]> {
  return await db
    .select({
      id: schema.document.id,
      filename: schema.document.filename,
      fileType: schema.document.fileType,
      status: schema.document.status,
      sizeBytes: schema.document.sizeBytes,
      pageCount: schema.document.pageCount,
      structureTree: schema.document.structureTree,
      versionId: schema.documentVersion.id,
      versionNumber: schema.documentVersion.versionNumber,
      updatedAt: schema.document.updatedAt,
    })
    .from(schema.document)
    .leftJoin(
      schema.documentVersion,
      eq(schema.document.currentVersionId, schema.documentVersion.id),
    )
    .where(
      and(
        eq(schema.document.threadId, input.threadId),
        eq(schema.document.workspaceId, input.workspaceId),
      ),
    )
    .orderBy(desc(schema.document.updatedAt))
}
