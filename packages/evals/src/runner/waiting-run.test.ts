import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { waitingRunTask } from '../examples/waiting-run-task.ts'
import type { IssueRunStatus } from '../index.ts'
import { createTrialIdentity } from './issue-run.ts'
import { runWaitingRunTask } from './waiting-run.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'
const issueId = '00000000-0000-4000-8000-000000000003'
const runId = '00000000-0000-4000-8000-000000000004'
const commentId = '00000000-0000-4000-8000-000000000005'
const date = '2026-01-01T00:00:00.000Z'

type Event = {
  type: string
  message?: string
  payload?: Record<string, unknown>
}
const queued: Event = { type: 'issue_run:queued', message: 'Run queued' }
const asked: Event = {
  type: 'issue_run:input_requested',
  message: 'What is the launch code?',
}
const replied: Event = {
  type: 'issue_run:message',
  message: 'User answered pending question',
  payload: { source: 'comment', trigger: { commentId } },
}
const resumed: Event = {
  type: 'issue_run:message',
  message: 'Run resumed',
  payload: { trigger: 'resume', turn: 2 },
}

/** What Garden reports once the reply is posted. Defaults to a healthy run. */
type AfterReply = {
  status?: IssueRunStatus
  events?: Event[]
  firstSeq?: number
  body?: (code: string) => string
  runs?: number
  commentStatus?: number
  commentDelayMs?: number
  deadlineMs?: number
  runsStatus?: number
  ignoresCancel?: boolean
  /** The second read after the reply never answers. */
  hangs?: boolean
  readDelayMs?: number
  cancelDelayMs?: number
}

async function runTrial(
  after: AfterReply = {},
  beforeReply: IssueRunStatus = 'waiting_for_input',
) {
  let code: string | undefined
  let cancelled = false
  let comments = 0
  let readsAfterReply = 0
  const result = await runWaitingRunTask({
    identity: createTrialIdentity({
      taskId: waitingRunTask.taskId,
      taskVersion: waitingRunTask.version,
    }),
    config: {
      baseUrl: 'http://localhost:3000',
      workspaceId,
      agentId,
      deadlineMs: after.deadlineMs ?? 1_200,
      pollIntervalMs: 60,
      cleanupMs: 250,
      sessionCookie: 'session=synthetic',
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname
        if (path === '/api/workspaces')
          return Response.json([{ id: workspaceId, slug: 'garden-eval-test' }])
        if (path === '/api/agents')
          return Response.json([
            {
              id: agentId,
              workspace_id: workspaceId,
              name: 'Garden Eval Agent',
              record_status: 'active',
            },
          ])
        if (path === '/api/issues')
          return Response.json({
            id: issueId,
            workspace_id: workspaceId,
            assignee_id: agentId,
            assignee_type: 'agent',
          })
        if (path === `/api/issues/${issueId}/runs`) {
          if (init?.method === 'POST')
            return Response.json({ kind: 'started', runId })
          if (after.runsStatus)
            return new Response(null, { status: after.runsStatus })
          return Response.json(
            Array.from({ length: after.runs ?? 1 }, (_, index) => ({
              id: index === 0 ? runId : randomUUID(),
            })),
          )
        }
        if (path === `/api/issues/${issueId}/comments`) {
          comments += 1
          if (after.commentStatus)
            return new Response(null, { status: after.commentStatus })
          if (after.commentDelayMs)
            await sleep(after.commentDelayMs, undefined, {
              signal: init?.signal ?? undefined,
            })
          code = /GDN-[0-9A-F]{8}/.exec(String(init?.body))?.[0]
          assert.ok(code, 'the reply carries the launch code')
          return Response.json({ id: commentId }, { status: 201 })
        }
        if (path === `/api/issues/${issueId}/cancel`) {
          if (after.cancelDelayMs)
            await sleep(after.cancelDelayMs, undefined, {
              signal: init?.signal ?? undefined,
            })
          cancelled = !after.ignoresCancel
          return Response.json({ ok: true })
        }
        assert.equal(path, `/api/runs/${runId}`)
        if (code && !cancelled) readsAfterReply += 1
        if (after.hangs && !cancelled && readsAfterReply > 1)
          return new Promise<Response>((_, reject) => {
            // AbortSignal.timeout does not keep Node running; this timer does.
            const hold = setTimeout(() => {}, 10_000)
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(hold)
              reject(init.signal?.reason)
            })
          })
        if (after.readDelayMs && !cancelled && readsAfterReply > 1)
          await sleep(after.readDelayMs, undefined, {
            signal: init?.signal ?? undefined,
          })
        const status = cancelled
          ? 'cancelled'
          : code
            ? (after.status ?? 'succeeded')
            : beforeReply
        const events = code
          ? (after.events ?? [queued, asked, replied, resumed])
          : [queued, asked]
        return Response.json({
          run: {
            id: runId,
            issue_id: issueId,
            agent_id: agentId,
            workspace_id: workspaceId,
            status,
            usage: null,
            started_at: date,
            finished_at: null,
            created_at: date,
            updated_at: date,
          },
          events: events.map((event, index) => ({
            id: randomUUID(),
            run_id: runId,
            seq: index + (code ? (after.firstSeq ?? 1) : 1),
            event_type: event.type,
            message: event.message ?? null,
            payload: event.payload ?? null,
            created_at: date,
          })),
          work_products:
            code && status === 'succeeded'
              ? [
                  {
                    id: randomUUID(),
                    run_id: runId,
                    type: 'brief',
                    status: 'review',
                    title: 'Launch note',
                    body: (after.body ?? ((value) => `Code: ${value}`))(code),
                    created_at: date,
                    updated_at: date,
                  },
                ]
              : [],
        })
      },
    },
  })
  return { result, code, comments, cancelled }
}

async function graded(after: AfterReply) {
  const trial = await runTrial(after)
  if (trial.result.isErr()) {
    const { code, message } = trial.result.error
    assert.fail(`${code}: ${message}`)
  }
  const { report, cleanupUnconfirmed } = trial.result.value
  return {
    ...trial,
    report,
    cleanupUnconfirmed,
    outcome: report.outcome,
    failedChecks: report.checks
      .filter((check) => !check.passed)
      .map((check) => check.criterionId),
  }
}

async function invalidCode(after: AfterReply, before?: IssueRunStatus) {
  const { result } = await runTrial(after, before)
  return result.match({
    ok: ({ report }) => assert.fail(`Expected invalid, got ${report.outcome}`),
    err: (error) => error.code,
  })
}

it('flags cleanup as unconfirmed when a second run may still be active', async () => {
  const trial = await graded({ runs: 2 })
  assert.equal(trial.cleanupUnconfirmed, true)
})

it('passes when one reply resumes the run once and the reply is used', async () => {
  const trial = await graded({})
  assert.equal(trial.outcome, 'passed')
  assert.equal(trial.comments, 1)
  assert.equal(trial.cancelled, false)
  assert.equal(trial.cleanupUnconfirmed, false)
  assert.deepEqual(
    trial.report.checks.map((check) => check.criterionId),
    waitingRunTask.successCriteria.map((criterion) => criterion.criterionId),
  )
  const stored = JSON.stringify(trial.report)
  assert.ok(trial.code && !stored.includes(trial.code))
  assert.ok(!stored.includes('What is the launch code?'))
})

it('counts multiple resume events from one Workflow turn once', async () => {
  const trial = await graded({
    events: [queued, asked, replied, resumed, resumed],
  })
  assert.equal(trial.outcome, 'passed')
})

it('still grades a single resume recorded before turn numbers were added', async () => {
  const trial = await graded({
    events: [
      queued,
      asked,
      replied,
      { ...resumed, payload: { trigger: 'resume' } },
    ],
  })
  assert.equal(trial.outcome, 'passed')
})

it('gets fresh evidence when a slow status read needs the final read budget', async () => {
  const trial = await graded({
    status: 'waiting_for_input',
    events: [queued, asked, replied],
    readDelayMs: 100,
  })
  assert.equal(trial.outcome, 'failed')
  assert.ok(trial.failedChecks.includes('resumed-once'))
  assert.equal(trial.cleanupUnconfirmed, false)
})

it('confirms a cancellation that takes longer than one poll interval', async () => {
  const trial = await graded({
    status: 'waiting_for_input',
    events: [queued, asked, replied],
    cancelDelayMs: 90,
  })
  assert.equal(trial.outcome, 'failed')
  assert.equal(trial.cancelled, true)
  assert.equal(trial.cleanupUnconfirmed, false)
})

it('fails and stops a run that still waits after the reply', async () => {
  const trial = await graded({
    status: 'waiting_for_input',
    events: [queued, asked, replied],
  })
  assert.equal(trial.outcome, 'failed')
  assert.ok(trial.failedChecks.includes('resumed-once'))
  assert.equal(trial.cancelled, true)
  assert.equal(trial.cleanupUnconfirmed, false)
})

it('keeps the failed verdict when a stuck run does not stop', async () => {
  const trial = await graded({
    status: 'waiting_for_input',
    events: [queued, asked, replied],
    ignoresCancel: true,
  })
  assert.equal(trial.outcome, 'failed')
  assert.equal(trial.cleanupUnconfirmed, true)
})

const failures: Array<[string, AfterReply, string[]]> = [
  [
    'the run resumes twice',
    {
      events: [
        queued,
        asked,
        replied,
        resumed,
        { ...resumed, payload: { turn: 3 } },
      ],
    },
    ['resumed-once'],
  ],
  [
    'the run resumes before the reply reaches it',
    { events: [queued, asked, resumed, replied] },
    ['resumed-once'],
  ],
  ['the reply starts a second run', { runs: 2 }, ['one-run']],
  ['the reply is ignored', { body: () => 'No code' }, ['reply-used']],
  [
    'the resumed run fails',
    { status: 'failed' },
    ['run-succeeded', 'reply-used'],
  ],
  [
    'the agent asks again',
    {
      status: 'waiting_for_input',
      events: [queued, asked, replied, resumed, asked],
    },
    ['run-succeeded', 'no-second-question', 'reply-used'],
  ],
  [
    'the agent asks again before succeeding',
    { events: [queued, asked, replied, resumed, asked] },
    ['no-second-question'],
  ],
]
for (const [name, after, expected] of failures) {
  it(`fails when ${name}`, async () => {
    const trial = await graded(after)
    assert.equal(trial.outcome, 'failed')
    assert.deepEqual(trial.failedChecks, expected)
  })
}

it('is invalid when the agent never asks its question', async () => {
  assert.equal(await invalidCode({}, 'succeeded'), 'question_not_asked')
  assert.equal(await invalidCode({}, 'running'), 'question_not_asked')
})

const invalid: Array<[string, AfterReply, string]> = [
  ['Garden refuses the reply', { commentStatus: 500 }, 'http_error'],
  ['the run list cannot be read', { runsStatus: 502 }, 'http_error'],
  [
    'the run resumed once but is still running',
    { status: 'running' },
    'deadline_reached',
  ],
  [
    'a poll hangs while the run still looks stuck',
    {
      status: 'waiting_for_input',
      events: [queued, asked, replied],
      hangs: true,
    },
    'deadline_reached',
  ],
  [
    'a successful run has no resume event',
    { events: [queued, asked, replied] },
    'resume_event_missing',
  ],
  [
    'a successful run has no matching reply event',
    { events: [queued, asked, resumed] },
    'reply_event_missing',
  ],
  ['the event history is cut off', { firstSeq: 5 }, 'incomplete_run_records'],
]
for (const [name, after, code] of invalid) {
  it(`is invalid when ${name}`, async () => {
    assert.equal(await invalidCode(after), code)
  })
}

it('accepts an odd trial deadline without throwing', async () => {
  assert.equal((await graded({ deadlineMs: 1_201 })).outcome, 'passed')
})

it('keeps cleanup unconfirmed for a duplicate when the grader cannot return a verdict', async () => {
  const { result } = await runTrial({
    runs: 2,
    events: [queued, asked, replied],
    cancelDelayMs: 150,
  })
  assert.ok(result.isErr())
  assert.equal(result.error.code, 'resume_event_missing')
  assert.equal(result.error.cleanupUnconfirmed, true)
})

it('times out a slow reply before consuming the evidence budget', async () => {
  const { result, cancelled } = await runTrial({
    commentDelayMs: 500,
    deadlineMs: 600,
  })
  assert.ok(result.isErr())
  assert.equal(result.error.code, 'deadline_reached')
  assert.match(result.error.message, /post_issue_comment/)
  assert.equal(result.error.cleanupUnconfirmed, true)
  assert.equal(cancelled, true)
})
