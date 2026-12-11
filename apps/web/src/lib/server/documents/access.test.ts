// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getChatDocumentAccess } from './access'

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  unauthorized: vi.fn(() => new Response('unauthorized', { status: 401 })),
  forbidden: vi.fn((message: string) => new Response(message, { status: 403 })),
  notFound: vi.fn((message: string) => new Response(message, { status: 404 })),
  serviceUnavailable: vi.fn(
    (message: string) => new Response(message, { status: 503 }),
  ),
  getDocumentAccessRow: vi.fn(),
  isDocumentWorkspaceMember: vi.fn(),
  loggerError: vi.fn(),
}))

vi.mock('@/lib/server/control-plane', () => ({
  requireSession: mocks.requireSession,
  unauthorized: mocks.unauthorized,
  forbidden: mocks.forbidden,
  notFound: mocks.notFound,
  serviceUnavailable: mocks.serviceUnavailable,
}))

vi.mock('@/lib/server/queries/documents', () => ({
  getDocumentAccessRow: mocks.getDocumentAccessRow,
  isDocumentWorkspaceMember: mocks.isDocumentWorkspaceMember,
}))

vi.mock('@garden/observability/logger', () => ({
  createGardenLogger: () => ({ error: mocks.loggerError }),
  errorFields: (cause: unknown) => ({ cause }),
}))

const session = {
  user: { id: 'user-1' },
}

const accessRow = {
  filename: 'brief.md',
  fileType: 'md',
  hostName: 'agent-host',
  ownerUserId: 'owner-1',
  threadId: 'thread-1',
  workspaceId: 'ws-1',
}

function appContext(db: unknown = {}) {
  return {
    db: async () => db,
  } as never
}

describe('getChatDocumentAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns unauthorized when there is no session', async () => {
    mocks.requireSession.mockResolvedValue(null)

    const result = await getChatDocumentAccess(appContext(), 'doc-1')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.unauthorized).toHaveBeenCalled()
    expect(mocks.getDocumentAccessRow).not.toHaveBeenCalled()
  })

  it('returns 404 when the document row is missing', async () => {
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockResolvedValue(null)

    const result = await getChatDocumentAccess(appContext(), 'missing')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.notFound).toHaveBeenCalledWith('Document not found')
  })

  it('returns 403 when the caller is neither member nor owner', async () => {
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockResolvedValue(accessRow)
    mocks.isDocumentWorkspaceMember.mockResolvedValue(false)

    const result = await getChatDocumentAccess(appContext(), 'doc-1')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.forbidden).toHaveBeenCalledWith('Document access denied')
  })

  it('returns 404 when thread or host is missing', async () => {
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockResolvedValue({
      ...accessRow,
      hostName: null,
    })
    mocks.isDocumentWorkspaceMember.mockResolvedValue(true)

    const result = await getChatDocumentAccess(appContext(), 'doc-1')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.notFound).toHaveBeenCalledWith(
      'Document agent workspace not found',
    )
  })

  it('allows the document owner without workspace membership', async () => {
    const db = { tag: 'db' }
    mocks.requireSession.mockResolvedValue({
      user: { id: 'owner-1' },
    })
    mocks.getDocumentAccessRow.mockResolvedValue(accessRow)
    mocks.isDocumentWorkspaceMember.mockResolvedValue(false)

    const result = await getChatDocumentAccess(appContext(db), 'doc-1')

    expect(result).toEqual({
      db,
      row: {
        ...accessRow,
        hostName: 'agent-host',
        threadId: 'thread-1',
      },
      session: { user: { id: 'owner-1' } },
    })
  })

  it('returns access for a workspace member', async () => {
    const db = { tag: 'db' }
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockResolvedValue(accessRow)
    mocks.isDocumentWorkspaceMember.mockResolvedValue(true)

    const result = await getChatDocumentAccess(appContext(db), 'doc-1')

    expect(result).toEqual({
      db,
      row: {
        ...accessRow,
        hostName: 'agent-host',
        threadId: 'thread-1',
      },
      session,
    })
  })

  it('returns generic 503 when the access query throws', async () => {
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockRejectedValue(new Error('db down'))

    const result = await getChatDocumentAccess(appContext(), 'doc-1')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.serviceUnavailable).toHaveBeenCalledWith(
      'The database is unavailable. Try again shortly.',
    )
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'document.access_lookup_failed',
      expect.anything(),
    )
  })

  it('returns generic 503 when the membership query throws', async () => {
    mocks.requireSession.mockResolvedValue(session)
    mocks.getDocumentAccessRow.mockResolvedValue(accessRow)
    mocks.isDocumentWorkspaceMember.mockRejectedValue(new Error('db down'))

    const result = await getChatDocumentAccess(appContext(), 'doc-1')

    expect(result).toBeInstanceOf(Response)
    expect(mocks.serviceUnavailable).toHaveBeenCalledWith(
      'The database is unavailable. Try again shortly.',
    )
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'document.access_membership_failed',
      expect.anything(),
    )
  })
})
