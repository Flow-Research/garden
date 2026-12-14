// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listThreadDocumentAttachments } from './list-thread-service'

const mocks = vi.hoisted(() => ({
  listThreadDocumentsWithVersions: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/server/queries/documents', () => ({
  listThreadDocumentsWithVersions: mocks.listThreadDocumentsWithVersions,
}))

vi.mock('@garden/agent-runtime', () => ({
  documentDownloadUrl: (id: string, filename: string) =>
    `/api/documents/${id}/docx?filename=${encodeURIComponent(filename)}`,
}))

vi.mock('@garden/observability/logger', () => ({
  createGardenLogger: () => ({ error: mocks.loggerError }),
  errorFields: (cause: unknown) => ({ cause }),
}))

describe('listThreadDocumentAttachments', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('maps rows to attachment DTOs with download URLs', async () => {
    mocks.listThreadDocumentsWithVersions.mockResolvedValue([
      {
        id: 'doc-1',
        filename: 'notes.pdf',
        fileType: 'pdf',
        status: 'ready',
        sizeBytes: 2048,
        pageCount: 2,
        structureTree: null,
        versionId: 'ver-1',
        versionNumber: 1,
        updatedAt: new Date('2026-11-26T12:00:00.000Z'),
      },
    ])

    const result = await listThreadDocumentAttachments({} as never, {
      threadId: 'thread-1',
      workspaceId: 'ws-1',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value).toEqual([
      {
        id: 'doc-1',
        filename: 'notes.pdf',
        file_type: 'pdf',
        status: 'ready',
        size_bytes: 2048,
        page_count: 2,
        structure_tree: null,
        version_id: 'ver-1',
        version_number: 1,
        download_url: '/api/documents/doc-1/docx?filename=notes.pdf',
        updated_at: '2026-11-26T12:00:00.000Z',
      },
    ])
    expect(mocks.listThreadDocumentsWithVersions).toHaveBeenCalledWith(
      {},
      { threadId: 'thread-1', workspaceId: 'ws-1' },
    )
  })

  it('returns sanitized 503 when the list query throws', async () => {
    const cause = new Error('db down')
    mocks.listThreadDocumentsWithVersions.mockRejectedValue(cause)

    const result = await listThreadDocumentAttachments({} as never, {
      threadId: 'thread-1',
      workspaceId: 'ws-1',
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.status).toBe(503)
    expect(result.error.message).toBe(
      'The database is unavailable. Try again shortly.',
    )
    expect(result.error.message).not.toContain('db down')
    expect(result.error.cause).toBe(cause)
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'document.thread_list_failed',
      expect.anything(),
    )
  })
})
