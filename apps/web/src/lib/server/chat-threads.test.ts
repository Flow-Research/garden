import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppRequestContext } from '@/lib/server/context'
import { getThreadAccess } from './chat-threads'

const { requireSession } = vi.hoisted(() => ({ requireSession: vi.fn() }))

vi.mock('@/lib/server/control-plane', () => ({
  requireSession,
  requireWorkspaceAccess: vi.fn(),
  notFound: (message: string) =>
    Response.json({ error: message }, { status: 404 }),
  unauthorized: () => new Response(null, { status: 401 }),
}))

describe('chat thread access', () => {
  const db = vi.fn()
  const context = { db } as Pick<AppRequestContext, 'db'> as AppRequestContext

  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('returns 404 for a malformed ID before querying Postgres', async () => {
    requireSession.mockResolvedValue({ user: { id: 'owner-one' } })
    const response = await getThreadAccess(context, 'not-a-uuid')
    if (!(response instanceof Response)) throw new Error('Expected a 404')
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Chat thread not found' })
    expect(db).not.toHaveBeenCalled()
  })

  it('authenticates before rejecting malformed IDs', async () => {
    requireSession.mockResolvedValue(null)
    const response = await getThreadAccess(context, 'not-a-uuid')
    if (!(response instanceof Response)) throw new Error('Expected a 401')
    expect(response.status).toBe(401)
    expect(db).not.toHaveBeenCalled()
  })
})
