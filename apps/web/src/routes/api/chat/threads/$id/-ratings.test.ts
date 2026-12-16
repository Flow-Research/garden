import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './ratings'

const { hasReply, getAccess, listRatings, saveRating } = vi.hoisted(() => ({
  hasReply: vi.fn(),
  getAccess: vi.fn(),
  listRatings: vi.fn(),
  saveRating: vi.fn(),
}))

vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: vi.fn(),
}))
vi.mock('@/lib/server/control-plane', () => ({
  badRequest: (error: string) => Response.json({ error }, { status: 400 }),
  notFound: (error: string) => Response.json({ error }, { status: 404 }),
}))
vi.mock('@/lib/server/chat-agents', () => ({
  getChatThreadAssistantReplyAttribution: hasReply,
}))
vi.mock('@/lib/server/chat-threads', () => ({
  getThreadAccess: getAccess,
}))
vi.mock('@/lib/server/queries/chat-message-ratings', () => ({
  listChatMessageRatings: listRatings,
  saveChatMessageRating: saveRating,
}))

const access = {
  db: {},
  thread: { id: 'thread-one', runtimeKey: 'runtime-one', runtimeKind: 'chat' },
  session: { user: { id: 'owner-one' } },
  hostName: 'host-one',
}

function request(method: 'GET' | 'PUT', body?: object) {
  const handlers = Route.options.server?.handlers
  if (!handlers || typeof handlers === 'function') {
    throw new Error('Expected chat rating handlers')
  }

  const handle = handlers[method] as (input: {
    context: object
    params: { id: string }
    request: Request
  }) => Promise<Response>
  return handle({
    context: {},
    params: { id: access.thread.id },
    request: new Request(
      'https://garden.test/api/chat/threads/thread-one/ratings',
      method === 'PUT' ? { method, body: JSON.stringify(body) } : undefined,
    ),
  })
}

describe('chat response rating API', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getAccess.mockResolvedValue(access)
    hasReply.mockResolvedValue({ modelId: 'model-one', traceId: 'trace-one' })
    saveRating.mockResolvedValue('saved')
  })

  it('loads the current thread owner’s saved ratings', async () => {
    const ratings = [{ messageId: 'reply-one', rating: 'up' }]
    listRatings.mockResolvedValue(ratings)
    const response = await request('GET')
    expect(await response.json()).toEqual({ ratings })
    expect(listRatings).toHaveBeenCalledWith(
      access.db,
      'thread-one',
      'owner-one',
    )
  })

  it.each(['up', 'down', null])(
    'saves a rating of %s for the authenticated owner',
    async (rating) => {
      const body = { messageId: 'reply-one', rating }
      const response = await request('PUT', body)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual(body)
      expect(saveRating).toHaveBeenCalledWith(access.db, {
        ...body,
        threadId: 'thread-one',
        userId: 'owner-one',
        modelId: rating === null ? null : 'model-one',
        traceId: rating === null ? null : 'trace-one',
      })
    },
  )

  it('saves a rating when an older reply has no model or trace metadata', async () => {
    hasReply.mockResolvedValue({ modelId: null, traceId: null })
    const response = await request('PUT', {
      messageId: 'reply-one',
      rating: 'up',
    })
    expect(response.status).toBe(200)
    expect(saveRating).toHaveBeenCalledWith(
      access.db,
      expect.objectContaining({ modelId: null, traceId: null }),
    )
  })

  it('rejects model or trace IDs supplied by the client', async () => {
    const response = await request('PUT', {
      messageId: 'reply-one',
      rating: 'up',
      modelId: 'spoofed',
      traceId: 'spoofed',
    })
    expect(response.status).toBe(400)
    expect(hasReply).not.toHaveBeenCalled()
    expect(saveRating).not.toHaveBeenCalled()
  })

  it('returns 404 when the chat is deleted after the reply lookup', async () => {
    saveRating.mockResolvedValue('thread_not_found')
    const response = await request('PUT', {
      messageId: 'reply-one',
      rating: 'up',
    })
    expect(hasReply).toHaveBeenCalledOnce()
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Chat thread not found' })
  })

  it('leaves unrelated database failures on the server error path', async () => {
    saveRating.mockRejectedValue(new Error('Database unavailable'))
    await expect(
      request('PUT', { messageId: 'reply-one', rating: 'up' }),
    ).rejects.toThrow('Database unavailable')
  })

  it('rejects a NUL message ID before trying to clear its rating', async () => {
    const response = await request('PUT', {
      messageId: 'reply\u0000one',
      rating: null,
    })
    expect(response.status).toBe(400)
    expect(saveRating).not.toHaveBeenCalled()
  })

  it('refuses a message outside the chat or a message from a non-assistant', async () => {
    hasReply.mockResolvedValue(null)
    const response = await request('PUT', {
      messageId: 'other-message',
      rating: 'up',
    })
    expect(response.status).toBe(404)
    expect(hasReply).toHaveBeenCalledWith({
      messageId: 'other-message',
      threadId: 'runtime-one',
      hostName: 'host-one',
    })
    expect(saveRating).not.toHaveBeenCalled()
  })

  it('refuses ratings on a non-chat thread for both reads and writes', async () => {
    getAccess.mockResolvedValue({
      ...access,
      thread: { ...access.thread, runtimeKind: 'issue_run' },
    })
    expect((await request('GET')).status).toBe(404)
    expect(
      (await request('PUT', { messageId: 'reply-one', rating: 'up' })).status,
    ).toBe(404)
    expect(listRatings).not.toHaveBeenCalled()
    expect(hasReply).not.toHaveBeenCalled()
    expect(saveRating).not.toHaveBeenCalled()
  })

  it('checks thread access before either operation', async () => {
    getAccess.mockResolvedValue(new Response(null, { status: 404 }))
    expect((await request('GET')).status).toBe(404)
    expect(
      (await request('PUT', { messageId: 'reply-one', rating: 'up' })).status,
    ).toBe(404)
    expect(listRatings).not.toHaveBeenCalled()
    expect(hasReply).not.toHaveBeenCalled()
    expect(saveRating).not.toHaveBeenCalled()
  })
})
