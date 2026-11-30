import { documentDownloadUrl } from '@garden/agent-runtime'
import type { Db } from '@/lib/server/db'
import { listThreadDocumentsWithVersions } from '@/lib/server/queries/documents'

export type ThreadDocumentAttachmentDto = {
  id: string
  filename: string
  file_type: string
  status: string
  size_bytes: number
  page_count: number | null
  structure_tree: unknown
  version_id: string | null
  version_number: number | null
  download_url: string
  updated_at: string | null
}

/**
 * Lists attachments for a chat thread the caller already authorized.
 * Mirrors `listWorkspaceAgents`: DTO map only, no failure Result.
 */
export async function listThreadDocumentAttachments(
  db: Db,
  input: { threadId: string; workspaceId: string },
): Promise<ThreadDocumentAttachmentDto[]> {
  const rows = await listThreadDocumentsWithVersions(db, input)
  return rows.map((row) => ({
    id: row.id,
    filename: row.filename,
    file_type: row.fileType,
    status: row.status,
    size_bytes: row.sizeBytes,
    page_count: row.pageCount,
    structure_tree: row.structureTree,
    version_id: row.versionId,
    version_number: row.versionNumber,
    download_url: documentDownloadUrl(row.id, row.filename),
    updated_at: row.updatedAt?.toISOString() ?? null,
  }))
}
