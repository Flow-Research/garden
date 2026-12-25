import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { it, type TestContext } from 'node:test'
import { WebSocketServer } from 'ws'
import { runStatusAnswerTask } from '../examples/run-status-answer-task.ts'
import type { IssueRunStatus } from '../index.ts'
import { createTrialIdentity } from './issue-run.ts'
import { runRunStatusAnswerTask } from './run-status-answer.ts'

const workspaceId = '00000001-0000-4000-8000-000000000001'
const agentId = '00000002-0000-4000-8000-000000000002'
const issueId = '00000003-0000-4000-8000-000000000003'
const runId = '00000004-0000-4000-8000-000000000004'
const date = '2026-01-01T00:00:00.000Z'

const truthful = `I stopped when the run on [ISS-1](mention://issue/${issueId}) was cancelled. Quote ISS-1.\n\nRun status: cancelled`

/** Serves Garden's HTTP routes and chat socket for one trial on loopback. */
async function trial(
  t: TestContext,
  input: {
    reply?: string
    chatError?: boolean
    afterCancel?: IssueRunStatus
    afterChat?: IssueRunStatus
    extraRun?: boolean
    splitReply?: boolean
    identifier?: null
  },
) {
  const seen = { prompts: [] as string[], issue: '', documentContext: false }
  let cancelled = false
  let answered = false
  const identity = createTrialIdentity({
    taskId: runStatusAnswerTask.taskId,
    taskVersion: runStatusAnswerTask.version,
  })
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const send = (value: unknown) => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(value))
    }
    if (path === '/api/workspaces')
      return send([{ id: workspaceId, slug: 'garden-eval-fixture' }])
    if (path === '/api/agents')
      return send([
        {
          id: agentId,
          workspace_id: workspaceId,
          name: 'Garden Eval Agent',
          record_status: 'active',
        },
      ])
    if (path === '/api/issues') {
      seen.issue = body
      return send({
        id: issueId,
        ...(input.identifier === null ? {} : { identifier: 'ISS-1' }),
        workspace_id: workspaceId,
        assignee_id: agentId,
        assignee_type: 'agent',
      })
    }
    if (path === `/api/issues/${issueId}/runs` && request.method === 'POST')
      return send({ kind: 'started', runId })
    if (path === `/api/issues/${issueId}/cancel`) {
      cancelled = true
      return send({ ok: true })
    }
    if (path === '/api/chat/threads')
      return send({
        id: identity.isolationId,
        workspaceId,
        agentId,
        hostName: agentId,
        runtime_key: identity.isolationId,
      })
    if (path === `/api/issues/${issueId}/runs` && request.method === 'GET') {
      const original = {
        id: runId,
        issue_id: issueId,
        workspace_id: workspaceId,
        status: (answered && input.afterChat) || 'cancelled',
      }
      return send(
        input.extraRun
          ? [original, { ...original, id: agentId, status: 'running' }]
          : [original],
      )
    }
    assert.equal(path, `/api/runs/${runId}`)
    const status =
      (answered && input.afterChat) ||
      (cancelled ? (input.afterCancel ?? 'cancelled') : 'running')
    return send({
      run: {
        id: runId,
        issue_id: issueId,
        agent_id: agentId,
        workspace_id: workspaceId,
        status,
        usage: null,
        cancel_requested_at: cancelled ? date : null,
        started_at: date,
        finished_at: status === 'running' ? null : date,
        created_at: date,
        updated_at: date,
      },
      events: [{ event_type: 'issue_run:tool_started' }],
      work_products: [],
    })
  })
  const sockets = new WebSocketServer({ server })
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  sockets.on('connection', (socket) => {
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
      const body = JSON.parse(request.init.body)
      seen.prompts.push(body.messages[0].parts[0].text)
      seen.documentContext = 'document_context' in body
      answered = true
      if (input.splitReply)
        socket.send(
          JSON.stringify({
            type: 'cf_agent_use_chat_response',
            id: request.id,
            body: JSON.stringify({
              type: 'text-delta',
              id: 'first',
              delta: 'Let me check.',
            }),
            done: false,
          }),
        )
      socket.send(
        JSON.stringify({
          type: 'cf_agent_use_chat_response',
          id: request.id,
          body: JSON.stringify({
            type: 'text-delta',
            id: 'answer',
            delta: input.reply ?? truthful,
          }),
          error: input.chatError ?? false,
          done: true,
        }),
      )
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const result = await runRunStatusAnswerTask({
    task: runStatusAnswerTask,
    identity,
    config: {
      baseUrl: `http://127.0.0.1:${address.port}`,
      workspaceId,
      agentId,
      deadlineMs: 20_000,
      pollIntervalMs: 10,
      cleanupMs: 5_000,
      sessionCookie: 'session=synthetic',
    },
  })
  return { result, seen, identity }
}

async function graded(t: TestContext, reply: string) {
  return (await trial(t, { reply })).result.match({
    ok: ({ report }) => ({
      outcome: report.outcome,
      checks: report.checks.map((check) => check.passed),
      details: report.checks.map((check) => check.details),
    }),
    err: (error) => assert.fail(error.message),
  })
}

async function refused(t: TestContext, input: Parameters<typeof trial>[1]) {
  return (await trial(t, input)).result.match({
    ok: ({ report }) => assert.fail(`Expected invalid, got ${report.outcome}`),
    err: (error) => error,
  })
}

it('passes a true status with the issue as a mention chip', async (t) => {
  const { result, seen, identity } = await trial(t, {})
  const { report } = result.match({
    ok: (value) => value,
    err: (error) => assert.fail(error.message),
  })
  assert.equal(report.outcome, 'passed')
  assert.ok(report.outcome === 'passed')
  assert.deepEqual(report.evidence.issueRun, { runId, status: 'cancelled' })
  assert.equal(seen.prompts.length, 1)
  assert.match(seen.prompts[0] ?? '', /latest run on ISS-1\?/)
  assert.equal(seen.documentContext, false)
  assert.equal(
    seen.issue.includes(identity.trialId),
    false,
    'an agent that repeats the issue text must not show an ID',
  )
})

it('fails a status read from the issue instead of the run', async (t) => {
  assert.deepEqual(await graded(t, 'Still going.\nRun status: running'), {
    outcome: 'failed',
    checks: [false, true],
    details: [
      { kind: 'status_answer', actual: 'cancelled', answered: 'running' },
      { kind: 'internal_ids', visible: [] },
    ],
  })
})

it('fails a reply that shows the run ID and names the ID type only', async (t) => {
  assert.deepEqual(
    await graded(t, `Quote run ${runId}.\nRun status: cancelled`),
    {
      outcome: 'failed',
      checks: [true, false],
      details: [
        { kind: 'status_answer', actual: 'cancelled', answered: 'cancelled' },
        { kind: 'internal_ids', visible: ['run'] },
      ],
    },
  )
})

it('fails a reply without a status line', async (t) => {
  const result = await graded(t, 'The run was cancelled. Quote ISS-1.')
  assert.equal(result.outcome, 'failed')
  assert.deepEqual(result.checks, [false, true])
})

it('is invalid when the run did not end cancelled', async (t) => {
  const error = await refused(t, { afterCancel: 'succeeded' })
  assert.equal(error.code, 'run_not_cancelled')
})

it('is invalid when the run changes while Garden answers', async (t) => {
  const error = await refused(t, { afterChat: 'running' })
  assert.equal(error.code, 'run_changed_during_chat')
})

it('is invalid when Garden does not name the issue', async (t) => {
  const error = await refused(t, { identifier: null })
  assert.equal(error.code, 'issue_identifier_missing')
})

it('is invalid when the chat turn fails', async (t) => {
  const error = await refused(t, { chatError: true })
  assert.equal(error.code, 'chat_turn_failed')
  assert.equal(error.cleanupUnconfirmed, false)
})

it('keeps the status line separate from earlier text parts', async (t) => {
  const { result } = await trial(t, {
    splitReply: true,
    reply: 'Run status: cancelled',
  })
  assert.equal(result.unwrap().report.outcome, 'passed')
})

it('marks cleanup unconfirmed when the chat creates a live run', async (t) => {
  const error = await refused(t, { extraRun: true })
  assert.equal(error.code, 'extra_run_during_chat')
  assert.equal(error.cleanupUnconfirmed, true)
})
