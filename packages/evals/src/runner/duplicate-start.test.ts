import assert from 'node:assert/strict'
import { it } from 'node:test'
import { duplicateStartTask } from '../examples/duplicate-start-task.ts'
import type { IssueRunStart, IssueRunStatus } from '../index.ts'
import { runDuplicateStartTask } from './duplicate-start.ts'
import { createInvalidTrialReport, createTrialIdentity } from './issue-run.ts'

const workspaceId = '00000000-0000-4000-8000-000000000001'
const agentId = '00000000-0000-4000-8000-000000000002'
const issueId = '00000000-0000-4000-8000-000000000003'
const runA = '00000000-0000-4000-8000-00000000000a'
const runB = '00000000-0000-4000-8000-00000000000b'

const configuration = {
  baseUrl: 'http://localhost:3000',
  workspaceId,
  agentId,
  // Cleanup gets one poll interval, so both values leave room for a busy host.
  deadlineMs: 10_000,
  pollIntervalMs: 1000,
}
const identity = createTrialIdentity({
  taskId: duplicateStartTask.taskId,
  taskVersion: duplicateStartTask.version,
})

type FakeRun = {
  id: string
  status: IssueRunStatus
  created: number
  finished: number | null
  issueId?: string
}

const at = (second: number) => new Date(second * 1000).toISOString()
const ended = (id: string, created = 0, finished = 30): FakeRun => ({
  id,
  status: 'succeeded',
  created,
  finished,
})
const live = (id: string): FakeRun => ({
  id,
  status: 'running',
  created: 0,
  finished: null,
})

/**
 * Fakes the Garden API. Start requests are answered only after both arrive, so
 * a runner that sends them one after the other cannot pass. Each cancel ends
 * one live run, as Garden's route does.
 */
function fakeGarden(input: {
  starts: [IssueRunStart | Response, IssueRunStart | Response]
  runs: FakeRun[] | Response
  cancelWorks?: boolean
  deadlineMs?: number
}) {
  const runs = input.runs instanceof Response ? [] : structuredClone(input.runs)
  const bothArrived = Promise.withResolvers<void>()
  const calls = { starts: 0, cancels: 0 }
  const fetchFake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    if (path === '/api/workspaces')
      return Response.json([{ id: workspaceId, slug: 'garden-eval-fixture' }])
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
    if (path === `/api/issues/${issueId}/cancel`) {
      calls.cancels += 1
      const target = runs.find((run) => run.finished === null)
      if (!target) return new Response(null, { status: 404 })
      if (input.cancelWorks !== false) {
        target.status = 'cancelled'
        target.finished = 30
      }
      return Response.json({ ok: true })
    }
    assert.equal(path, `/api/issues/${issueId}/runs`)
    if (init?.method === 'POST') {
      const answer = input.starts[calls.starts]
      calls.starts += 1
      if (calls.starts === 2) bothArrived.resolve()
      await bothArrived.promise
      return answer instanceof Response ? answer : Response.json(answer)
    }
    if (input.runs instanceof Response) return input.runs.clone()
    return Response.json(
      runs.map((run) => ({
        id: run.id,
        issue_id: run.issueId ?? issueId,
        agent_id: agentId,
        workspace_id: workspaceId,
        status: run.status,
        usage: null,
        started_at: at(run.created),
        finished_at: run.finished === null ? null : at(run.finished),
        created_at: at(run.created),
        updated_at: at(run.created),
      })),
    )
  }
  return { calls, fetch: fetchFake }
}

async function runTrial(input: Parameters<typeof fakeGarden>[0]) {
  const garden = fakeGarden(input)
  const result = await runDuplicateStartTask({
    task: duplicateStartTask,
    identity,
    config: {
      ...configuration,
      deadlineMs: input.deadlineMs ?? configuration.deadlineMs,
      cleanupMs: 100,
      sessionCookie: 'session=synthetic',
      fetch: garden.fetch,
    },
  })
  return { result, calls: garden.calls }
}

async function gradedTrial(input: Parameters<typeof fakeGarden>[0]) {
  const { result, calls } = await runTrial(input)
  return result.match({
    ok: ({ report, cleanupUnconfirmed }) => ({
      outcome: report.outcome,
      failed: report.checks
        .filter((check) => !check.passed)
        .map((check) => check.criterionId),
      criteria: report.checks.map((check) => check.criterionId),
      cleanupUnconfirmed,
      calls,
    }),
    err: (error) => assert.fail(error.message),
  })
}

async function invalidTrial(input: Parameters<typeof fakeGarden>[0]) {
  const { result, calls } = await runTrial(input)
  assert.ok(result.isErr())
  const report = createInvalidTrialReport({
    identity,
    configuration,
    error: result.error,
  })
  assert.equal(report.outcome, 'invalid')
  return { error: result.error, calls }
}

const started = (runId: string): IssueRunStart => ({ kind: 'started', runId })
const alreadyRunning = (runId: string): IssueRunStart => ({
  kind: 'already_running',
  runId,
})
const httpError = (status: number) => new Response(null, { status })

it('passes when both requests get the only run, in either order', async () => {
  for (const starts of [
    [started(runA), alreadyRunning(runA)],
    [alreadyRunning(runA), started(runA)],
  ] satisfies [IssueRunStart, IssueRunStart][]) {
    const trial = await gradedTrial({ starts, runs: [ended(runA)] })
    assert.equal(trial.outcome, 'passed')
    assert.equal(trial.cleanupUnconfirmed, false)
    assert.deepEqual(trial.calls, { starts: 2, cancels: 0 })
    assert.deepEqual(
      trial.criteria,
      duplicateStartTask.successCriteria.map((item) => item.criterionId),
    )
  }
})

it('passes when the only run fails, because its ending is not graded', async () => {
  const trial = await gradedTrial({
    starts: [started(runA), alreadyRunning(runA)],
    runs: [{ ...ended(runA), status: 'failed' }],
  })
  assert.equal(trial.outcome, 'passed')
})

it('fails when both requests start a run', async () => {
  const trial = await gradedTrial({
    starts: [started(runA), started(runB)],
    runs: [ended(runB, 1), ended(runA)],
  })
  assert.equal(trial.outcome, 'failed')
  assert.deepEqual(trial.failed, ['one-run-created', 'duplicate-gets-same-run'])
})

it('fails when Garden stores a second run that neither request reports', async () => {
  const trial = await gradedTrial({
    starts: [started(runA), alreadyRunning(runA)],
    runs: [ended(runB, 31, 60), ended(runA, 0, 30)],
  })
  assert.deepEqual(trial.failed, ['one-run-created'])
})

it('fails when the duplicate does not get the ID of the run', async () => {
  for (const duplicate of [
    alreadyRunning(runB),
    { kind: 'skipped', reason: 'busy' } as const,
  ]) {
    const trial = await gradedTrial({
      starts: [started(runA), duplicate],
      runs: [ended(runA)],
    })
    assert.equal(trial.outcome, 'failed')
    assert.deepEqual(trial.failed, ['duplicate-gets-same-run'])
  }
})

it('is invalid when the second start arrives after the issue becomes terminal', async () => {
  const { error } = await invalidTrial({
    starts: [started(runA), { kind: 'skipped', reason: 'terminal_issue' }],
    runs: [ended(runA)],
  })
  assert.equal(error.code, 'starts_did_not_overlap')
})

it('is invalid when the first run ended before the second was created', async () => {
  const { error } = await invalidTrial({
    starts: [started(runA), started(runB)],
    runs: [ended(runB, 31, 60), ended(runA, 0, 30)],
  })
  assert.equal(error.code, 'starts_did_not_overlap')
  assert.equal(error.cleanupUnconfirmed, false)
})

it('is invalid when Garden refuses a start, and stops the other run', async () => {
  const { error, calls } = await invalidTrial({
    starts: [started(runA), httpError(403)],
    runs: [live(runA)],
  })
  assert.equal(error.code, 'http_error')
  assert.equal(error.cleanupUnconfirmed, false)
  assert.equal(calls.cancels, 1)
})

it('does not confirm cleanup when a start has an unknown result', async () => {
  const { error } = await invalidTrial({
    starts: [started(runA), httpError(502)],
    runs: [ended(runA)],
  })
  assert.equal(error.cleanupUnconfirmed, true)
})

it('is invalid when the run list cannot be read or belongs to another issue', async () => {
  const starts: [IssueRunStart, IssueRunStart] = [
    started(runA),
    alreadyRunning(runA),
  ]
  const unreadable = await invalidTrial({ starts, runs: httpError(502) })
  assert.equal(unreadable.error.invalidReason, 'required_evidence_unavailable')
  assert.equal(unreadable.error.cleanupUnconfirmed, true)
  const foreign = await invalidTrial({
    starts,
    runs: [{ ...ended(runA), issueId: runB }],
  })
  assert.equal(foreign.error.code, 'identity_mismatch')
})

it('keeps the verdict and stops every run that is live at the deadline', async () => {
  const trial = await gradedTrial({
    starts: [started(runA), started(runB)],
    runs: [live(runA), live(runB)],
    deadlineMs: 1000,
  })
  assert.equal(trial.outcome, 'failed')
  assert.equal(trial.cleanupUnconfirmed, false)
  assert.equal(trial.calls.cancels, 2)
})

it('keeps the verdict but flags cleanup when the run never stops', async () => {
  const trial = await gradedTrial({
    starts: [started(runA), alreadyRunning(runA)],
    runs: [live(runA)],
    cancelWorks: false,
    deadlineMs: 1000,
  })
  assert.equal(trial.outcome, 'passed')
  assert.equal(trial.cleanupUnconfirmed, true)
})
