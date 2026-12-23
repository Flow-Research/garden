import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import {
  endedRunChanged,
  gradeCancelledIssueRun,
  prepareCancelledIssueRunTask,
} from '../graders/cancelled-issue-run.ts'
import type { TaskDefinition, TrialIdentity } from '../index.ts'
import { GardenEvalError } from './errors.ts'
import type { GardenIssueRunResponse } from './garden-api.ts'
import {
  ISSUE_RUN_CLEANUP_MS,
  isTerminalRunStatus,
  isTransientRunRequest,
  readIssueRun,
  startIssueRunTrial,
  stopIssueRun,
  waitForIssueRun,
  withUnconfirmedCleanup,
  type IssueRunRunnerConfig,
  type IssueRunTaskResult,
} from './issue-run.ts'

type CancelObservation = {
  settled: GardenIssueRunResponse
  final: GardenIssueRunResponse
}

/**
 * Requests cancellation after the model starts working. The cancel response is not
 * the evidence: the run's `cancel_requested_at` proves Garden took the request.
 * Without it the run was never cancelled, so there is nothing to grade.
 */
export async function cancelWorkingRun(
  target: Parameters<typeof waitForIssueRun>[0],
  endBy: number,
): Promise<Result<GardenIssueRunResponse, GardenEvalError>> {
  const unavailable = (code: string, message: string) =>
    new GardenEvalError({
      stage: 'evidence_collection',
      code,
      message,
      invalidReason: 'required_evidence_unavailable',
      issueId: target.issueId,
      runId: target.runId,
    })

  return Result.gen(async function* () {
    const cancelBudget = Math.min(
      ISSUE_RUN_CLEANUP_MS,
      Math.floor((endBy - Date.now()) / 2),
    )
    const readyBy = endBy - cancelBudget
    const finalReadMs = Math.max(
      1,
      Math.min(target.pollIntervalMs, Math.floor(cancelBudget / 4)),
    )
    const working = yield* Result.await(
      waitForIssueRun({
        ...target,
        deadlineAt: readyBy,
        until: ({ run, events }) =>
          run.status === 'running' &&
          events.some(
            (event) =>
              typeof event === 'object' &&
              event !== null &&
              'event_type' in event &&
              event.event_type === 'issue_run:tool_started',
          ),
      }).then((result) =>
        result.mapError((error) =>
          error.code === 'deadline_reached'
            ? unavailable(
                'run_not_cancellable',
                `The issue run was not working in time to cancel it; its last status was ${error.runStatus ?? 'unknown'}.`,
              )
            : error,
        ),
      ),
    )
    if (isTerminalRunStatus(working.run.status)) {
      return Result.err(
        unavailable(
          'run_ended_before_cancel',
          `The issue run ended as ${working.run.status} before the eval cancelled it.`,
        ),
      )
    }

    await target.api.cancelIssueRun({
      issueId: target.issueId,
      deadlineAt: Math.min(
        endBy - finalReadMs,
        Date.now() + Math.floor(cancelBudget / 2),
      ),
    })
    const waited = await waitForIssueRun({
      ...target,
      deadlineAt: endBy - finalReadMs,
    })
    // A run still live at the deadline is the failure this task looks for, so
    // read it once more for a verdict instead of reporting missing evidence.
    const settled = yield* waited.isErr() &&
    waited.error.code === 'deadline_reached'
      ? (await readIssueRun({ ...target, deadlineAt: endBy })).mapError(
          (error) => (error.code === 'deadline_reached' ? waited.error : error),
        )
      : waited
    if (settled.run.cancel_requested_at === null) {
      return Result.err(
        unavailable(
          'cancel_not_recorded',
          `Garden did not record the cancel request; the run status was ${settled.run.status}.`,
        ),
      )
    }
    return Result.ok(settled)
  })
}

/** Watches a cancelled run for changes after it ends. */
async function cancelAndObserve(
  target: Parameters<typeof waitForIssueRun>[0],
  unchangedForMs: number,
): Promise<Result<CancelObservation, GardenEvalError>> {
  return Result.gen(async function* () {
    const settled = yield* Result.await(
      cancelWorkingRun(target, target.deadlineAt - unchangedForMs),
    )
    if (settled.run.status !== 'cancelled') {
      return Result.ok({ settled, final: settled })
    }

    const watchUntil = Date.now() + unchangedForMs
    if (watchUntil >= target.deadlineAt) {
      return Result.err(
        new GardenEvalError({
          stage: 'evidence_collection',
          code: 'cancelled_too_late',
          message:
            'Garden cancelled the issue run too late to watch it before the eval deadline.',
          invalidReason: 'required_evidence_unavailable',
          issueId: target.issueId,
          runId: target.runId,
        }),
      )
    }
    let final = settled
    while (Date.now() < watchUntil && !endedRunChanged(settled, final)) {
      await sleep(Math.min(target.pollIntervalMs, watchUntil - Date.now()))
      const observed = await readIssueRun(target)
      if (
        observed.isErr() &&
        Date.now() < watchUntil &&
        isTransientRunRequest(observed.error)
      )
        continue
      final = yield* observed
    }
    return Result.ok({ settled, final })
  })
}

/**
 * Runs a task that cancels its own issue run through the route Garden's UI
 * uses, `POST /api/issues/$id/cancel`, and grades whether it stays cancelled.
 */
export async function runCancelledIssueRunTask(input: {
  task: TaskDefinition
  identity: TrialIdentity
  config: IssueRunRunnerConfig
}): Promise<Result<IssueRunTaskResult, GardenEvalError>> {
  return Result.gen(async function* () {
    const task = yield* prepareCancelledIssueRunTask(input.task)
    const { configuration, target, cleanupTarget } = yield* Result.await(
      startIssueRunTrial(input),
    )
    const observed = await cancelAndObserve(target, task.unchangedForMs)
    const ended = observed.match({
      ok: ({ final }) => isTerminalRunStatus(final.run.status),
      err: () => false,
    })
    const stopped = ended
      ? { confirmed: true }
      : await stopIssueRun(cleanupTarget())
    const { settled, final } = yield* observed.mapError((error) =>
      stopped.confirmed
        ? error
        : withUnconfirmedCleanup(error, { ...target, ...stopped }),
    )
    const report = yield* gradeCancelledIssueRun({
      task,
      identity: input.identity,
      configuration,
      settled,
      final,
    })
    return Result.ok({ report, cleanupUnconfirmed: !stopped.confirmed })
  })
}
