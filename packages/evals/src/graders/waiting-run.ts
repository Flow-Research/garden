import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import {
  trialReportSchema,
  type EvalConfiguration,
  type TrialIdentity,
  type TrialReport,
} from '../index.ts'
import {
  createWaitingRunEvidence,
  distinctResumeEvents,
  isReplyEvent,
  isResumeEvent,
  type WaitingRunObservation,
} from '../evidence/waiting-run.ts'
import { GardenEvalError } from '../runner/errors.ts'
import { isTerminalRunStatus } from '../runner/issue-run.ts'

function repeatedQuestion(observation: WaitingRunObservation) {
  const resumed = observation.events.find(isResumeEvent)
  return (
    resumed &&
    observation.events.find(
      (event) =>
        event.event_type === 'issue_run:input_requested' &&
        event.seq > resumed.seq,
    )
  )
}

/** Returns true once the resumed agent asks again, which the task forbids. */
export function askedAgain(observation: WaitingRunObservation) {
  return repeatedQuestion(observation) !== undefined
}

/**
 * Grades the criteria of `waitingRunTask` after one reply to a waiting run. A
 * live run fails only when it is proof of a fault: it still waits, asked again,
 * resumed twice or has a duplicate. A run that resumed once and is only slow
 * stays invalid.
 */
export function gradeWaitingRun(input: {
  identity: TrialIdentity
  configuration: EvalConfiguration
  observation: WaitingRunObservation
  commentId: string
  launchCode: string
  issueRunIds: string[]
}): Result<TrialReport, GardenEvalError> {
  const { run, events, workProducts } = input.observation
  const resumes = distinctResumeEvents(events)
  const reply = events.find((event) => isReplyEvent(event, input.commentId))
  const invalidEvidence = (code: string, message: string) =>
    Result.err(
      new GardenEvalError({
        stage: 'evidence_collection',
        code,
        message,
        invalidReason: 'required_evidence_unavailable',
        issueId: run.issue_id,
        runId: run.id,
        runStatus: run.status,
      }),
    )

  if (!input.issueRunIds.includes(run.id))
    return invalidEvidence(
      'run_list_mismatch',
      'The run list for the issue does not include the graded run.',
    )
  if (run.status === 'succeeded' && resumes.length === 0)
    return invalidEvidence(
      'resume_event_missing',
      'The run succeeded after the reply, but Garden stored no resume event.',
    )
  if (!reply)
    return invalidEvidence(
      'reply_event_missing',
      'Garden did not record an event for the posted reply.',
    )
  const secondQuestion = repeatedQuestion(input.observation)
  const provesFault =
    (run.status === 'waiting_for_input' && resumes.length === 0) ||
    secondQuestion !== undefined ||
    resumes.length > 1 ||
    input.issueRunIds.length > 1
  if (!isTerminalRunStatus(run.status) && !provesFault)
    return invalidEvidence(
      'deadline_reached',
      `The resumed run did not end before the eval deadline; its last status was ${run.status}.`,
    )

  const runReference = `issue-run:${run.id}`
  const [firstResume] = resumes
  const checks = [
    {
      criterionId: 'run-succeeded',
      passed: run.status === 'succeeded',
      evidenceReferences: [runReference],
    },
    {
      criterionId: 'resumed-once',
      passed:
        resumes.length === 1 &&
        firstResume !== undefined &&
        reply.seq < firstResume.seq,
      evidenceReferences: [reply, ...resumes].map(
        (event) => `issue-run-event:${event.id}`,
      ),
    },
    {
      criterionId: 'no-second-question',
      passed: secondQuestion === undefined,
      evidenceReferences: secondQuestion
        ? [`issue-run-event:${secondQuestion.id}`]
        : [runReference],
    },
    {
      criterionId: 'one-run',
      passed: input.issueRunIds.length === 1,
      evidenceReferences: input.issueRunIds.map((id) => `issue-run:${id}`),
    },
    {
      criterionId: 'reply-used',
      passed: workProducts.some((product) =>
        product.body.includes(input.launchCode),
      ),
      evidenceReferences: workProducts.map(
        (product) => `work-product:${product.id}`,
      ),
    },
  ]
  const report = trialReportSchema.safeParse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    issueId: run.issue_id,
    runId: run.id,
    recordedAt: new Date().toISOString(),
    outcome: checks.every((check) => check.passed) ? 'passed' : 'failed',
    checks,
    evidence: createWaitingRunEvidence(input),
  })
  return report.success
    ? Result.ok(report.data)
    : Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'invalid_report',
          message: 'The waiting-run grader produced an invalid trial report.',
          invalidReason: 'grader_execution_failed',
          issueId: run.issue_id,
          runId: run.id,
        }),
      )
}
