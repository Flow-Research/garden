import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import {
  duplicateStartTrialReportSchema,
  type DuplicateStartEvidence,
  type DuplicateStartTrialReport,
  type EvalConfiguration,
  type TrialIdentity,
} from '../index.ts'
import { GardenEvalError } from '../runner/errors.ts'

/**
 * Grades how Garden answered two start requests for one new issue. The run's
 * own ending is not graded: a run that later fails is still one run.
 *
 * A run that ended before the next one was created means that the requests did
 * not overlap. Two runs are then correct, so the trial proves nothing.
 */
export function gradeDuplicateStart(input: {
  identity: TrialIdentity
  configuration: EvalConfiguration
  evidence: DuplicateStartEvidence
}): Result<DuplicateStartTrialReport, GardenEvalError> {
  const { starts, runs, issueId } = input.evidence
  const started = starts.find((start) => start.kind === 'started')
  const startedIds = new Set(
    starts.flatMap((start) => (start.kind === 'started' ? [start.runId] : [])),
  )
  const ordered = runs
    .filter((run) => startedIds.size === 2 && startedIds.has(run.id))
    .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  const sequential = ordered.some((run, index) => {
    const next = ordered[index + 1]
    return (
      next !== undefined &&
      run.finishedAt !== null &&
      Date.parse(run.finishedAt) <= Date.parse(next.createdAt)
    )
  })
  const finishedBeforeSecondStart =
    started !== undefined &&
    starts.some(
      (start) => start.kind === 'skipped' && start.reason === 'terminal_issue',
    )
  if (sequential || finishedBeforeSecondStart) {
    return Result.err(
      new GardenEvalError({
        stage: 'garden_execution',
        code: 'starts_did_not_overlap',
        message:
          'The first run ended before the second request could start a run.',
        invalidReason: 'garden_execution_failed',
        issueId,
      }),
    )
  }

  const duplicate = starts.find((start) => start.kind === 'already_running')
  const evidenceReferences = runs.map((run) => `issue-run:${run.id}`)
  const checks = [
    {
      criterionId: 'one-run-created',
      passed: runs.length === 1,
      evidenceReferences,
    },
    {
      criterionId: 'duplicate-gets-same-run',
      passed:
        started !== undefined &&
        duplicate !== undefined &&
        started.runId === duplicate.runId &&
        runs.some((run) => run.id === started.runId),
      evidenceReferences,
    },
  ]
  const report = duplicateStartTrialReportSchema.safeParse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    issueId,
    recordedAt: new Date().toISOString(),
    outcome: checks.every((check) => check.passed) ? 'passed' : 'failed',
    checks,
    evidence: input.evidence,
  })
  return report.success
    ? Result.ok(report.data)
    : Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'invalid_report',
          message:
            'The duplicate-start grader produced an invalid trial report.',
          invalidReason: 'grader_execution_failed',
          issueId,
        }),
      )
}
