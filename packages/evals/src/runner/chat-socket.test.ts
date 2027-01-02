import assert from 'node:assert/strict'
import { once } from 'node:events'
import { it, type TestContext } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { sendGardenChatTurn } from './chat-socket.ts'

type Frame = { type: string; id: string }

/** Starts a synthetic Garden chat socket and sends one turn through it. */
async function chatTurn(
  t: TestContext,
  onFrame: (socket: WebSocket, frame: Frame) => void,
  signal?: AbortSignal,
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  server.on('connection', (socket) => {
    socket.send(
      JSON.stringify({
        type: 'cf_agent_identity',
        name: 'synthetic',
        agent: 'AgentDO',
      }),
    )
    socket.send(JSON.stringify({ type: 'cf_agent_chat_messages' }))
    socket.on('message', (data) => onFrame(socket, JSON.parse(data.toString())))
  })

  return sendGardenChatTurn({
    baseUrl: 'http://127.0.0.1:' + address.port,
    hostName: 'synthetic',
    runtimeKey: 'synthetic',
    sessionCookie: 'session=synthetic',
    prompt: 'Synthetic prompt',
    documentContext: '',
    deadlineAt: Date.now() + 30_000,
    cancelConfirmMs: 300,
    threadId: 'synthetic',
    signal,
  })
}

const response = (id: string, fields: Record<string, unknown>) =>
  JSON.stringify({
    type: 'cf_agent_use_chat_response',
    id,
    body: '',
    ...fields,
  })

it('marks cleanup unconfirmed when Garden ignores the cancel', async (t) => {
  const result = await chatTurn(t, (socket, frame) => {
    if (frame.type === 'cf_agent_use_chat_request')
      socket.send(response(frame.id, { error: true, done: false }))
  })
  assert.ok(result.isErr())
  assert.equal(result.error.code, 'chat_turn_failed')
  assert.equal(result.error.cleanupUnconfirmed, true)
})

// Aborting once Garden has the request stands in for the deadline, without
// racing the socket handshake against a short timer.
it('confirms cleanup when Garden ends the cancelled turn', async (t) => {
  const step = new AbortController()
  let cancelled = false
  const result = await chatTurn(
    t,
    (socket, frame) => {
      if (frame.type === 'cf_agent_use_chat_request') step.abort()
      if (frame.type !== 'cf_agent_chat_request_cancel') return
      cancelled = true
      socket.send(response(frame.id, { done: true, outcome: 'aborted' }))
    },
    step.signal,
  )
  assert.ok(cancelled, 'the runner sent a cancel when the step ended')
  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.equal(result.error.cleanupUnconfirmed, false)
})

it('keeps cleanup unconfirmed when Garden schedules a retry instead', async (t) => {
  const step = new AbortController()
  const result = await chatTurn(
    t,
    (socket, frame) => {
      if (frame.type === 'cf_agent_use_chat_request') step.abort()
      if (frame.type === 'cf_agent_chat_request_cancel')
        socket.send(response(frame.id, { done: true, outcome: 'recovering' }))
    },
    step.signal,
  )
  assert.ok(result.isErr())
  assert.equal(result.error.cleanupUnconfirmed, true)
})

it('needs no cancel when Garden ends the turn with an error', async (t) => {
  let cancelled = false
  const result = await chatTurn(t, (socket, frame) => {
    if (frame.type === 'cf_agent_chat_request_cancel') cancelled = true
    if (frame.type === 'cf_agent_use_chat_request')
      socket.send(response(frame.id, { body: 'boom', error: true, done: true }))
  })
  assert.ok(result.isErr())
  assert.equal(result.error.cleanupUnconfirmed, false)
  assert.equal(cancelled, false)
})
