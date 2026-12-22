import assert from 'node:assert/strict'
import { once } from 'node:events'
import { it } from 'node:test'
import { WebSocketServer } from 'ws'
import { sendGardenChatTurn } from './chat-socket.ts'

it('marks cleanup unconfirmed when Garden reports an error after dispatch', async (t) => {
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
    socket.on('message', (data) => {
      const request = JSON.parse(data.toString())
      if (request.type !== 'cf_agent_use_chat_request') return
      socket.send(
        JSON.stringify({
          type: 'cf_agent_use_chat_response',
          id: request.id,
          body: '',
          error: true,
          done: false,
        }),
      )
    })
  })

  const result = await sendGardenChatTurn({
    baseUrl: 'http://127.0.0.1:' + address.port,
    hostName: 'synthetic',
    runtimeKey: 'synthetic',
    sessionCookie: 'session=synthetic',
    prompt: 'Synthetic prompt',
    documentContext: '',
    deadlineAt: Date.now() + 2000,
    threadId: 'synthetic',
  })
  assert.ok(result.isErr())
  assert.equal(result.error.code, 'chat_turn_failed')
  assert.equal(result.error.cleanupUnconfirmed, true)
})
