// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDocumentMetadata } from './metadata-service'

const mocks = vi.hoisted(() => ({
  getDocumentMetadataById: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/server/queries/documents', () => ({
  getDocumentMetadataById: mocks.getDocumentMetadataById,
}))

vi.mock('@garden/observability/logger', () => ({
  createGardenLogger: () => ({ error: mocks.loggerError }),
  errorFields: (cause: unknown) => ({ cause }),
}))

describe('getDocumentMetadata', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps a row to the public metadata DTO', async () => {
    mocks.getDocumentMetadataById.mockResolvedValue({
      id: 'doc-1',
      filename: 'brief.md',
      fileType: 'md',
      sizeBytes: 128,
      pageCount: null,
      structureTree: { blocks: [] },
      status: 'ready',
      updatedAt: new Date('2026-11-26T12:00:00.000Z'),
    })

    const result = await getDocumentMetadata({} as never, 'doc-1')

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value).toEqual({
      id: 'doc-1',
      filename: 'brief.md',
      file_type: 'md',
      size_bytes: 128,
      page_count: null,
      structure_tree: { blocks: [] },
      status: 'ready',
      updated_at: '2026-11-26T12:00:00.000Z',
    })
  })

  it('returns 404 when the row is missing', async () => {
    mocks.getDocumentMetadataById.mockResolvedValue(null)

    const result = await getDocumentMetadata({} as never, 'missing')

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.status).toBe(404)
    expect(result.error.message).toBe('Not found')
  })

  it('returns sanitized 503 when the metadata query throws', async () => {
    const cause = new Error('db down')
    mocks.getDocumentMetadataById.mockRejectedValue(cause)

    const result = await getDocumentMetadata({} as never, 'doc-1')

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.status).toBe(503)
    expect(result.error.message).toBe(
      'The database is unavailable. Try again shortly.',
    )
    expect(result.error.message).not.toContain('db down')
    expect(result.error.cause).toBe(cause)
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'document.metadata_lookup_failed',
      expect.anything(),
    )
  })
})
