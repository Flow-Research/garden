import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  crashedIssueRunTask,
  issueRunTaskExample,
} from '../examples/issue-run-task.ts'
import { createIssueRunEvidence } from '../evidence/issue-run.ts'
import { evalConfigurationSchema, type IssueRunStatus } from '../index.ts'
import type { GardenIssueRunResponse } from '../runner/garden-api.ts'
import { createTrialIdentity, runIssueRunTask } from '../runner/issue-run.ts'
import { gradeIssueRunStatus, prepareIssueRunTask } from './issue-run-status.ts'

const issueId = '00000000-0000-4000-8000-000000000001'
const runId = '00000000-0000-4000-8000-000000000002'
const workspaceId = '00000000-0000-4000-8000-000000000003'
const configuration = evalConfigurationSchema.parse({
  baseUrl: 'http://localhost:3000/',
  workspaceId,
  agentId: '00000000-0000-4000-8000-000000000004',
  deadlineMs: 1000,
  pollIntervalMs: 100,
})
const identity = createTrialIdentity({
  taskId: issueRunTaskExample.taskId,
  taskVersion: issueRunTaskExample.version,
})

it('uses private transport settings only when checking the eval target', async () => {
  let cookie: string | null = null
  const result = await runIssueRunTask({
    task: issueRunTaskExample,
    identity,
    config: {
      ...configuration,
      sessionCookie: 'session=fixture',
      fetch: async (_url, init) => {
        cookie = new Headers(init?.headers).get('cookie')
        return Response.json([])
      },
    },
  })
  assert.equal(cookie, 'session=fixture')
  assert.equal(result.isErr() && result.error.code, 'invalid_eval_workspace')
})

function grade(
  status: IssueRunStatus,
  { task = issueRunTaskExample, started = true } = {},
) {
  const prepared = prepareIssueRunTask(task).match({
    ok: (value) => value,
    err: (error) => assert.fail(error.message),
  })
  const now = new Date().toISOString()
  const run: GardenIssueRunResponse['run'] = {
    id: runId,
    issue_id: issueId,
    agent_id: configuration.agentId,
    workspace_id: workspaceId,
    status,
    usage: null,
    started_at: started ? now : null,
    finished_at: status === 'running' ? null : now,
    created_at: now,
    updated_at: now,
  }
  return gradeIssueRunStatus({
    task: prepared,
    identity,
    configuration,
    issueId,
    run,
    evidence: createIssueRunEvidence({
      identity,
      requiredSources: ['issue_run'],
      run,
    }),
  })
}

it('keeps live issue runs invalid instead of grading them as failed', () => {
  const result = grade('running')
  assert.equal(result.isErr(), true)
  result.match({
    ok: () => assert.fail('Expected invalid evidence'),
    err: (error) => assert.equal(error.code, 'non_terminal_run'),
  })
})

it('grades terminal issue runs from their stored status', () => {
  assert.equal(
    grade('succeeded').match({
      ok: (report) => report.outcome,
      err: (error) => assert.fail(error.message),
    }),
    'passed',
  )
  assert.equal(
    grade('failed').match({
      ok: (report) => report.outcome,
      err: (error) => assert.fail(error.message),
    }),
    'failed',
  )
})

for (const [status, outcome] of [
  ['failed', 'passed'],
  ['queued', 'failed'],
  ['running', 'failed'],
  ['cancelled', 'failed'],
  ['blocked', 'failed'],
] as const) {
  it(`grades a crashed run that ends as ${status} as ${outcome}`, () => {
    const result = grade(status, { task: crashedIssueRunTask, started: false })
    assert.equal(
      result.match({
        ok: (report) => report.outcome,
        err: (error) => assert.fail(error.message),
      }),
      outcome,
    )
  })
}

for (const run of [
  { status: 'succeeded', started: false },
  { status: 'failed', started: true },
] as const) {
  it(`refuses to grade a crash that did not happen: ${run.status}, started ${run.started}`, () => {
    const result = grade(run.status, {
      task: crashedIssueRunTask,
      started: run.started,
    })
    assert.equal(result.isErr() && result.error.code, 'crash_not_triggered')
    assert.equal(
      result.isErr() && result.error.invalidReason,
      'fixture_setup_failed',
    )
  })
}

it('refuses a crash fixture that does not ask for the crash seed', () => {
  const result = prepareIssueRunTask({
    ...crashedIssueRunTask,
    fixture: { ...crashedIssueRunTask.fixture, seed: undefined },
  })
  assert.equal(result.isErr(), true)
})
