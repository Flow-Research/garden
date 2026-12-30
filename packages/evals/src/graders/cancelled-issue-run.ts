import { Result } from 'better-result'
import { z } from 'zod'
import { createIssueRunEvidence } from '../evidence/issue-run.ts'
import type {
  EvalConfiguration,
  TaskDefinition,
  TrialIdentity,
  TrialReport,
} from '../index.ts'
import { GardenEvalError } from '../runner/errors.ts'
import type { GardenIssueRunResponse } from '../runner/garden-api.ts'
import { createIssueRunReport } from './issue-run-status.ts'

const cancelCriteriaSchema = z.tuple([
  z.object({
    criterionId: z.string(),
    graderId: z.literal('cancelled-issue-run-status-equals'),
    expected: z.object({ status: z.literal('cancelled') }).strict(),
    requiredEvidence: z.tuple([z.literal('issue_run')]),
  }),
  z.object({
    criterionId: z.string(),
    graderId: z.literal('cancelled-issue-run-unchanged'),
    expected: z
      .object({ unchangedForMs: z.number().int().positive() })
      .strict(),
    requiredEvidence: z.tuple([
      z.literal('issue_run'),
      z.literal('issue_work_products'),
    ]),
  }),
])

export type PreparedCancelledIssueRunTask = {
  statusCriterionId: string
  unchangedCriterionId: string
  /** How long the runner keeps reading the run after Garden cancels it. */
  unchangedForMs: number
}

/** Refuses a task this grader cannot grade before the runner starts a run. */
export function prepareCancelledIssueRunTask(
  task: TaskDefinition,
): Result<PreparedCancelledIssueRunTask, GardenEvalError> {
  const criteria = cancelCriteriaSchema.safeParse(task.successCriteria)
  if (
    task.surface !== 'issue_run' ||
    task.suite !== 'durability' ||
    task.fixture.fixtureId !== 'issue-run-cancel-v1' ||
    task.fixture.version !== 1 ||
    task.capabilities.connectors.length > 0 ||
    task.capabilities.permissions.length > 0 ||
    !criteria.success
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'unsupported_task',
        message: 'This runner supports the issue-run cancel fixture only.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }
  const [status, unchanged] = criteria.data
  return Result.ok({
    statusCriterionId: status.criterionId,
    unchangedCriterionId: unchanged.criterionId,
    unchangedForMs: unchanged.expected.unchangedForMs,
  })
}

/**
 * Whether a later read of a run differs from the first read that showed it
 * ended. It compares reads instead of timestamps from different clocks.
 * `updated_at` on the run is ignored: Garden may record the cancel request
 * again after the run ends, which changes nothing the user sees.
 */
export function endedRunChanged(
  ended: GardenIssueRunResponse,
  later: GardenIssueRunResponse,
) {
  const products = new Map(
    ended.work_products.map((product) => [product.id, product.updated_at]),
  )
  return (
    later.run.status !== ended.run.status ||
    later.run.finished_at !== ended.run.finished_at ||
    later.work_products.length !== products.size ||
    later.work_products.some(
      (product) => products.get(product.id) !== product.updated_at,
    )
  )
}

/**
 * Grades a run whose cancel request Garden recorded. `settled` is the first
 * read that showed the run ended, or the read at the deadline if it never did.
 * `final` is the last read.
 */
export function gradeCancelledIssueRun(input: {
  task: PreparedCancelledIssueRunTask
  identity: TrialIdentity
  configuration: EvalConfiguration
  settled: GardenIssueRunResponse
  final: GardenIssueRunResponse
}): Result<TrialReport, GardenEvalError> {
  const { run } = input.final
  const cancelled = input.settled.run.status === 'cancelled'
  const evidenceReferences = [`issue-run:${run.id}`]
  return createIssueRunReport({
    identity: input.identity,
    configuration: input.configuration,
    issueId: run.issue_id,
    run,
    evidence: createIssueRunEvidence({
      identity: input.identity,
      requiredSources: ['issue_run', 'issue_work_products'],
      run,
      workProducts: input.final.work_products,
    }),
    checks: [
      {
        criterionId: input.task.statusCriterionId,
        passed: cancelled,
        evidenceReferences,
      },
      {
        criterionId: input.task.unchangedCriterionId,
        passed: cancelled && !endedRunChanged(input.settled, input.final),
        evidenceReferences,
      },
    ],
  })
}
