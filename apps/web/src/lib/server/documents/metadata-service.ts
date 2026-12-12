import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { Db } from '@/lib/server/db'
import { getDocumentMetadataById } from '@/lib/server/queries/documents'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'document-metadata',
})

export class DocumentMetadataError extends TaggedError(
  'DocumentMetadataError',
)<{
  message: string
  status: number
  cause?: unknown
}>() {}

export type DocumentMetadataDto = {
  id: string
  filename: string
  file_type: string
  size_bytes: number
  page_count: number | null
  structure_tree: unknown
  status: string
  updated_at: string | null
}

/**
 * Loads public metadata for a document the caller already authorized.
 */
export async function getDocumentMetadata(
  db: Db,
  documentId: string,
): Promise<ResultValue<DocumentMetadataDto, DocumentMetadataError>> {
  const rowResult = await Result.tryPromise({
    try: () => getDocumentMetadataById(db, documentId),
    catch: (cause) => {
      const error = new DocumentMetadataError({
        message: 'The database is unavailable. Try again shortly.',
        status: 503,
        cause,
      })
      logger.error('document.metadata_lookup_failed', errorFields(error))
      return error
    },
  })
  if (rowResult.isErr()) return Result.err(rowResult.error)
  if (!rowResult.value) {
    return Result.err(
      new DocumentMetadataError({
        message: 'Not found',
        status: 404,
      }),
    )
  }

  const row = rowResult.value
  return Result.ok({
    id: row.id,
    filename: row.filename,
    file_type: row.fileType,
    size_bytes: row.sizeBytes,
    page_count: row.pageCount,
    structure_tree: row.structureTree,
    status: row.status,
    updated_at: row.updatedAt?.toISOString() ?? null,
  })
}
