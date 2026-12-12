import { documentDownloadUrl } from '@garden/agent-runtime'
import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { Db } from '@/lib/server/db'
import { listThreadDocumentsWithVersions } from '@/lib/server/queries/documents'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'document-thread-list',
})

export class ThreadDocumentListError extends TaggedError(
  'ThreadDocumentListError',
)<{
  message: string
  status: number
  cause?: unknown
}>() {}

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

/** Lists attachments for a chat thread the caller already authorized. */
export async function listThreadDocumentAttachments(
  db: Db,
  input: { threadId: string; workspaceId: string },
): Promise<
  ResultValue<ThreadDocumentAttachmentDto[], ThreadDocumentListError>
> {
  return Result.tryPromise({
    try: async () => {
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
    },
    catch: (cause) => {
      const error = new ThreadDocumentListError({
        message: 'The database is unavailable. Try again shortly.',
        status: 503,
        cause,
      })
      logger.error('document.thread_list_failed', errorFields(error))
      return error
    },
  })
}
