import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import { z } from 'zod'
import {
  trialReportSchema,
  type IssueRunEvidenceBundle,
  type EvalConfiguration,
  type TaskDefinition,
  type TrialIdentity,
  type TrialReport,
} from '../index.ts'
import type { GardenIssueRunResponse } from '../runner/garden-api.ts'
import { GardenEvalError } from '../runner/errors.ts'

const terminalIssueRunStatusSchema = z.enum([
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
])
const expectedStatusSchema = z
  .object({ status: terminalIssueRunStatusSchema })
  .strict()

/** Ties each issue-run fixture to the seed it needs and the grader that reads it. */
const issueRunFixtures = new Map<
  string,
  { seed: TaskDefinition['fixture']['seed']; graderId: string }
>([
  [
    'issue-run-status-v1',
    { seed: undefined, graderId: 'issue-run-status-equals' },
  ],
  [
    'issue-run-crash-v1',
    {
      seed: 'agent_without_permissions',
      graderId: 'crashed-issue-run-status-equals',
    },
  ],
])

export type PreparedIssueRunTask = {
  definition: TaskDefinition
  /**
   * True when the fixture makes the run crash before it starts. A run that is
   * still live at the deadline is then Garden's failure, not missing evidence.
   */
  expectsCrash: boolean
  criteria: Array<{
    criterionId: string
    expectedStatus: z.infer<typeof terminalIssueRunStatusSchema>
  }>
}

/**
 * Checks that a task uses a fixture, grader, and evidence source that the
 * issue-run runner implements. Before this check, unsupported tasks could
 * start a real issue and fail only after execution. References:
 * `taskDefinitionSchema` and `docs/features/evaluation-system-design.md`.
 */
export function prepareIssueRunTask(
  task: TaskDefinition,
): Result<PreparedIssueRunTask, GardenEvalError> {
  const fixture = issueRunFixtures.get(task.fixture.fixtureId)
  if (
    task.surface !== 'issue_run' ||
    task.suite !== 'durability' ||
    !fixture ||
    task.fixture.seed !== fixture.seed ||
    task.fixture.version !== 1
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'unsupported_task',
        message:
          'This runner supports the issue-run status and crash fixtures only.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }

  if (
    task.capabilities.connectors.length > 0 ||
    task.capabilities.permissions.length > 0
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'unsupported_capabilities',
        message:
          'This runner supports issue-run status tasks with no requested connectors or permissions.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }

  const criteria: PreparedIssueRunTask['criteria'] = []
  for (const criterion of task.successCriteria) {
    if (criterion.graderId !== fixture.graderId) {
      return Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'unsupported_grader',
          message: 'This runner supports issue-run status checks only.',
          invalidReason: 'unsupported_environment',
        }),
      )
    }
    if (
      criterion.requiredEvidence.length !== 1 ||
      criterion.requiredEvidence[0] !== 'issue_run'
    ) {
      return Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'unsupported_evidence',
          message: 'This runner requires issue-run status evidence only.',
          invalidReason: 'unsupported_environment',
        }),
      )
    }

    const expected = expectedStatusSchema.safeParse(criterion.expected)
    if (!expected.success) {
      return Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'invalid_criterion',
          message:
            'The issue-run status criterion has an invalid expected value.',
          invalidReason: 'grader_execution_failed',
        }),
      )
    }
    criteria.push({
      criterionId: criterion.criterionId,
      expectedStatus: expected.data.status,
    })
  }

  return Result.ok({
    definition: task,
    expectsCrash: fixture.seed === 'agent_without_permissions',
    criteria,
  })
}

/** Garden sets `started_at` in `markRunStarted`, after the permission check. */
export function issueRunStarted(run: GardenIssueRunResponse['run']) {
  return run.started_at !== null || run.status === 'succeeded'
}

/** The run started, so nothing can be said about how Garden shows a crash. */
export function crashNotTriggeredError(input: {
  issueId: string
  run: GardenIssueRunResponse['run']
}) {
  return new GardenEvalError({
    stage: 'fixture_setup',
    code: 'crash_not_triggered',
    message:
      'The issue run started, so the fixture did not cause the crash this task grades.',
    invalidReason: 'fixture_setup_failed',
    issueId: input.issueId,
    runId: input.run.id,
    runStatus: input.run.status,
  })
}

/**
 * Grades only the stored issue-run status. Before the grader existed, the eval
 * contract had no deterministic status check. A crash task also needs proof
 * that the run never started: Garden checks the agent's permissions before
 * `markRunStarted` sets `started_at`. References: Garden's run-status enum,
 * `issue-run-sub-agent.ts` and `trialReportSchema`.
 */
export function gradeIssueRunStatus(input: {
  task: PreparedIssueRunTask
  identity: TrialIdentity
  configuration: EvalConfiguration
  issueId: string
  run: GardenIssueRunResponse['run']
  evidence: IssueRunEvidenceBundle
  /** True when Garden ended the run only after the deadline, which fails it. */
  endedAfterDeadline?: boolean
}): Result<TrialReport, GardenEvalError> {
  if (input.task.expectsCrash && issueRunStarted(input.run)) {
    return Result.err(crashNotTriggeredError(input))
  }
  if (
    !input.task.expectsCrash &&
    !terminalIssueRunStatusSchema.safeParse(input.run.status).success
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'evidence_collection',
        code: 'non_terminal_run',
        message: 'The issue run has not reached a terminal status.',
        invalidReason: 'required_evidence_unavailable',
        issueId: input.issueId,
        runId: input.run.id,
      }),
    )
  }
  const checks = input.task.criteria.map((criterion) => ({
    criterionId: criterion.criterionId,
    passed:
      !input.endedAfterDeadline &&
      input.run.status === criterion.expectedStatus,
    evidenceReferences: [`issue-run:${input.run.id}`],
  }))
  const outcome = checks.every((check) => check.passed) ? 'passed' : 'failed'

  const report = trialReportSchema.safeParse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    issueId: input.issueId,
    runId: input.run.id,
    recordedAt: new Date().toISOString(),
    outcome,
    checks,
    evidence: input.evidence,
  })
  if (!report.success) {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'invalid_report',
        message: 'The issue-run grader produced an invalid trial report.',
        invalidReason: 'grader_execution_failed',
      }),
    )
  }

  return Result.ok(report.data)
}
