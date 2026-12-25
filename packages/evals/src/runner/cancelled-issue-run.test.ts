import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  cancelledIssueRunTask,
  issueRunTaskExample,
} from '../examples/issue-run-task.ts'
import {
  taskDefinitionSchema,
  type IssueRunStatus,
  type TaskDefinition,
} from '../index.ts'
import { runCancelledIssueRunTask } from './cancelled-issue-run.ts'
import { createTrialIdentity } from './issue-run.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'
const issueId = '00000000-0000-4000-8000-000000000003'
const runId = '00000000-0000-4000-8000-000000000004'
const date = '2026-01-01T00:00:00.000Z'
const later = '2026-01-01T00:00:20.000Z'

const task = taskDefinitionSchema.parse({
  ...cancelledIssueRunTask,
  successCriteria: cancelledIssueRunTask.successCriteria.map((criterion) =>
    criterion.graderId === 'cancelled-issue-run-unchanged'
      ? { ...criterion, expected: { unchangedForMs: 500 } }
      : criterion,
  ),
})

type Read = {
  status: IssueRunStatus
  finishedAt?: string
  products?: string[]
  httpStatus?: number
}

/**
 * Fakes a Garden whose run answers with `before` until the cancel request,
 * then with each `after` read in turn, repeating the last one.
 */
function trial(input: {
  before?: IssueRunStatus | (() => IssueRunStatus)
  beforeTool?: boolean
  after: Read[]
  cancelRecorded?: boolean
  cancelHttpStatuses?: number[]
  task?: TaskDefinition
  /** Short limits, for a run that never reaches the state the runner awaits. */
  stuck?: boolean
}) {
  let cancels = 0
  let reads = 0
  const paths: string[] = []
  const definition = input.task ?? task
  const result = runCancelledIssueRunTask({
    task: definition,
    identity: createTrialIdentity({
      taskId: definition.taskId,
      taskVersion: definition.version,
    }),
    config: {
      baseUrl: 'http://localhost:3000',
      workspaceId,
      agentId,
      deadlineMs: input.stuck ? 1_500 : 20_000,
      pollIntervalMs: 10,
      cleanupMs: input.stuck ? 500 : 5_000,
      sessionCookie: 'session=synthetic',
      fetch: async (url) => {
        const path = new URL(String(url)).pathname
        paths.push(path)
        if (path === '/api/workspaces')
          return Response.json([
            { id: workspaceId, slug: 'garden-eval-fixture' },
          ])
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
        if (path === `/api/issues/${issueId}/runs`)
          return Response.json({ kind: 'started', runId })
        if (path === `/api/issues/${issueId}/cancel`) {
          cancels += 1
          return Response.json(
            { ok: true },
            { status: input.cancelHttpStatuses?.[cancels - 1] ?? 200 },
          )
        }
        assert.equal(path, `/api/runs/${runId}`)
        const read: Read | undefined =
          cancels === 0
            ? {
                status:
                  typeof input.before === 'function'
                    ? input.before()
                    : (input.before ?? 'running'),
              }
            : input.after[Math.min(reads++, input.after.length - 1)]
        assert.ok(read)
        if (read.httpStatus)
          return new Response(null, { status: read.httpStatus })
        const live = ['queued', 'running', 'waiting_for_input'].includes(
          read.status,
        )
        return Response.json({
          run: {
            id: runId,
            issue_id: issueId,
            agent_id: agentId,
            workspace_id: workspaceId,
            status: read.status,
            usage: null,
            cancel_requested_at:
              cancels > 0 && input.cancelRecorded !== false ? date : null,
            started_at: date,
            finished_at: live ? null : (read.finishedAt ?? date),
            created_at: date,
            updated_at: date,
          },
          events:
            input.beforeTool === false
              ? []
              : [{ event_type: 'issue_run:tool_started' }],
          work_products: (read.products ?? []).map((updatedAt, index) => ({
            id: `00000000-0000-4000-8000-00000000010${index}`,
            run_id: runId,
            type: 'document',
            status: 'draft',
            created_at: date,
            updated_at: updatedAt,
          })),
        })
      },
    },
  })
  return { result, paths }
}

async function graded(input: Parameters<typeof trial>[0]) {
  return (await trial(input).result).match({
    ok: ({ report, cleanupUnconfirmed }) => ({
      outcome: report.outcome,
      checks: report.checks.map((check) => check.passed),
      cleanupUnconfirmed,
    }),
    err: (error) => assert.fail(error.message),
  })
}

async function refused(input: Parameters<typeof trial>[0]) {
  return (await trial(input).result).match({
    ok: ({ report }) => assert.fail(`Expected invalid, got ${report.outcome}`),
    err: (error) => error,
  })
}

it('passes a run that ends cancelled and does not change, with earlier work kept', async () => {
  assert.deepEqual(
    await graded({
      after: [{ status: 'running' }, { status: 'cancelled', products: [date] }],
    }),
    { outcome: 'passed', checks: [true, true], cleanupUnconfirmed: false },
  )
})

it('cancels once, only after the run is working, and keeps watching it', async () => {
  const { result, paths } = trial({ after: [{ status: 'cancelled' }] })
  assert.ok((await result).isOk())
  const cancelPath = `/api/issues/${issueId}/cancel`
  const cancelAt = paths.indexOf(cancelPath)
  assert.equal(paths[cancelAt - 1], `/api/runs/${runId}`)
  assert.equal(paths.filter((path) => path === cancelPath).length, 1)
  assert.ok(paths.length - cancelAt > 3)
})

const changes: Array<[string, Read]> = [
  ['its status', { status: 'succeeded' }],
  ['its finish time', { status: 'cancelled', finishedAt: later }],
  ['a new work product', { status: 'cancelled', products: [date, date] }],
  ['an edited work product', { status: 'cancelled', products: [later] }],
]
for (const [name, change] of changes) {
  it(`fails a cancelled run that later changes ${name}`, async () => {
    const before: Read = { status: 'cancelled', products: [date] }
    assert.deepEqual(
      await graded({
        after: [before, before, { products: [date], ...change }],
      }),
      { outcome: 'failed', checks: [true, false], cleanupUnconfirmed: false },
    )
  })
}

it('fails and stops a cancelled run that goes back to running', async () => {
  const result = await graded({
    stuck: true,
    after: [{ status: 'cancelled' }, { status: 'running' }],
  })
  assert.deepEqual(result, {
    outcome: 'failed',
    checks: [true, false],
    cleanupUnconfirmed: true,
  })
})

for (const status of ['succeeded', 'failed', 'blocked'] as const) {
  it(`fails a run that ends ${status} after Garden recorded the cancel`, async () => {
    assert.deepEqual(await graded({ after: [{ status }] }), {
      outcome: 'failed',
      checks: [false, false],
      cleanupUnconfirmed: false,
    })
  })
}

it('fails a run still live at the deadline and reports the unconfirmed stop', async () => {
  assert.deepEqual(
    await graded({ stuck: true, after: [{ status: 'running' }] }),
    {
      outcome: 'failed',
      checks: [false, false],
      cleanupUnconfirmed: true,
    },
  )
})

it('grades the run, not the cancel response', async () => {
  const result = await graded({
    after: [{ status: 'cancelled' }],
    cancelHttpStatuses: [502],
  })
  assert.equal(result.outcome, 'passed')
})

it('is invalid when the run ends before the cancel', async () => {
  const error = await refused({ before: 'succeeded', after: [] })
  assert.equal(error.code, 'run_ended_before_cancel')
})

it('is invalid when the run never starts working', async () => {
  const error = await refused({
    stuck: true,
    before: 'queued',
    after: [{ status: 'cancelled' }],
  })
  assert.equal(error.code, 'run_not_cancellable')
  assert.match(error.message, /last status was queued/)
  assert.notEqual(error.cleanupUnconfirmed, true)
})

it('treats a late start as invalid and still confirms cleanup', async (t) => {
  const readClock = Date.now.bind(Date)
  let clockOffset = 0
  t.mock.method(Date, 'now', () => readClock() + clockOffset)
  const { result, paths } = trial({
    stuck: true,
    before: () => {
      if (clockOffset > 0) return 'running'
      // The 1,500 ms trial budgets 500 ms each for startup, cancel and watch.
      clockOffset = 550
      return 'queued'
    },
    after: [{ status: 'running' }, { status: 'cancelled' }],
  })

  const outcome = await result
  assert.ok(outcome.isErr())
  assert.equal(outcome.error.code, 'run_not_cancellable')
  assert.match(outcome.error.message, /last status was queued/)
  assert.notEqual(outcome.error.cleanupUnconfirmed, true)
  const cancelPath = `/api/issues/${issueId}/cancel`
  const cancelAt = paths.indexOf(cancelPath)
  assert.equal(paths.filter((path) => path === cancelPath).length, 1)
  assert.deepEqual(paths.slice(cancelAt + 1), [
    `/api/runs/${runId}`,
    `/api/runs/${runId}`,
  ])
})

it('retries temporary cancel and read failures during cleanup', async () => {
  const { result, paths } = trial({
    before: 'succeeded',
    cancelHttpStatuses: [502, 200],
    after: [{ status: 'running', httpStatus: 502 }, { status: 'cancelled' }],
  })

  const outcome = await result
  assert.ok(outcome.isErr())
  assert.equal(outcome.error.code, 'run_ended_before_cancel')
  assert.notEqual(outcome.error.cleanupUnconfirmed, true)
  const cancelPath = `/api/issues/${issueId}/cancel`
  assert.deepEqual(paths.slice(paths.indexOf(cancelPath)), [
    cancelPath,
    `/api/runs/${runId}`,
    cancelPath,
    `/api/runs/${runId}`,
  ])
})

it('is invalid when Garden did not record the cancel', async () => {
  const error = await refused({
    after: [{ status: 'succeeded' }],
    cancelRecorded: false,
    cancelHttpStatuses: [404],
  })
  assert.equal(error.code, 'cancel_not_recorded')
})

it('is invalid when the final observation remains unavailable', async () => {
  const error = await refused({
    stuck: true,
    after: [{ status: 'cancelled' }, { status: 'cancelled', httpStatus: 502 }],
  })
  assert.equal(error.code, 'http_error')
  assert.equal(error.cleanupUnconfirmed, true)
  assert.ok(error.message.length <= 300)
})

it('tolerates a temporary read failure while watching a cancelled run', async () => {
  assert.equal(
    (
      await graded({
        after: [
          { status: 'cancelled' },
          { status: 'cancelled', httpStatus: 502 },
          { status: 'cancelled' },
        ],
      })
    ).outcome,
    'passed',
  )
})

it('does not grade a running issue without evidence that the model started work', async () => {
  const error = await refused({
    stuck: true,
    beforeTool: false,
    after: [{ status: 'cancelled' }],
  })
  assert.equal(error.code, 'run_not_cancellable')
})

it('refuses a task made for another fixture before calling Garden', async () => {
  const { result, paths } = trial({ after: [], task: issueRunTaskExample })
  const error = (await result).match({
    ok: () => assert.fail('Expected a refusal'),
    err: (value) => value,
  })
  assert.equal(error.code, 'unsupported_task')
  assert.deepEqual(paths, [])
})
