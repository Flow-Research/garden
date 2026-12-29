import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import {
  evalConfigurationSchema,
  type TrialIdentity,
  type TrialReport,
} from '../index.ts'
import {
  readWaitingRunObservation,
  type WaitingRunObservation,
} from '../evidence/waiting-run.ts'
import { waitingRunTask } from '../examples/waiting-run-task.ts'
import { askedAgain, gradeWaitingRun } from '../graders/waiting-run.ts'
import { GardenEvalError } from './errors.ts'
import {
  isTerminalRunStatus,
  readIssueRun,
  startIssueRunTrial,
  stopIssueRun,
  withUnconfirmedStop,
  type IssueRunRunnerConfig,
  type StartedIssueRun,
} from './issue-run.ts'

/**
 * A graded trial. `cleanupUnconfirmed` is separate from the verdict because a
 * run that never resumes is a valid failure that can also still be live.
 */
export type WaitingRunTaskResult = {
  report: TrialReport
  cleanupUnconfirmed: boolean
}

// Matches the cancellation eval's stop budget and fits within the nightly step margin.
export const WAITING_RUN_CLEANUP_MS = 20_000

/** Polls for an outcome, reserving time for one fresh read at the end. */
async function observeRun(input: {
  started: StartedIssueRun
  deadlineAt: number
  finalReadBudgetMs: number
  done: (observation: WaitingRunObservation) => boolean
}): Promise<Result<WaitingRunObservation, GardenEvalError>> {
  const { api, configuration, issueId, runId } = input.started
  const pollUntil = input.deadlineAt - input.finalReadBudgetMs
  const read = async (deadlineAt: number) =>
    (
      await readIssueRun({
        api,
        issueId,
        runId,
        workspaceId: configuration.workspaceId,
        agentId: configuration.agentId,
        deadlineAt,
      })
    ).andThen(readWaitingRunObservation)

  return Result.gen(async function* () {
    while (Date.now() < pollUntil) {
      const polled = await read(pollUntil)
      if (polled.isErr() && polled.error.code === 'deadline_reached') break
      const observed = yield* polled
      if (input.done(observed)) return Result.ok(observed)
      const remainingMs = pollUntil - Date.now()
      if (remainingMs > 0)
        await sleep(Math.min(configuration.pollIntervalMs, remainingMs))
    }
    return await read(input.deadlineAt)
  })
}

/** Waits for the question, replies once, then grades what the run did next. */
async function replyAndGrade(input: {
  identity: TrialIdentity
  started: StartedIssueRun
  signal?: AbortSignal
}): Promise<
  Result<
    {
      report: TrialReport
      observation: WaitingRunObservation
      duplicateRuns: boolean
    },
    GardenEvalError
  >
> {
  const { started } = input
  const { api, configuration, issueId, runId } = started

  return Result.gen(async function* () {
    // Leave separate budgets for the last status read and the run list.
    // Cap each relative to the trial so short trials can still observe the run.
    const readBudgetMs = Math.min(
      Math.max(3 * configuration.pollIntervalMs, 3_000),
      Math.floor(configuration.deadlineMs / 8),
    )
    // Half of the budget is kept for the resume, so a late question cannot
    // make a healthy run look stuck.
    const question = yield* Result.await(
      observeRun({
        started,
        deadlineAt:
          started.deadlineAt - Math.ceil(configuration.deadlineMs / 2),
        finalReadBudgetMs: readBudgetMs,
        done: ({ run }) =>
          run.status === 'waiting_for_input' || isTerminalRunStatus(run.status),
      }),
    )
    if (question.run.status !== 'waiting_for_input') {
      return Result.err(
        new GardenEvalError({
          stage: 'fixture_setup',
          code: 'question_not_asked',
          message: `The agent did not ask its question in time, so there was no waiting run to resume; its last status was ${question.run.status}.`,
          invalidReason: 'fixture_setup_failed',
          issueId,
          runId,
          runStatus: question.run.status,
        }),
      )
    }

    const launchCode = `GDN-${randomUUID().slice(0, 8).toUpperCase()}`
    const comment = yield* Result.await(
      api
        .postIssueComment({
          issueId,
          content: `The launch code is ${launchCode}`,
          deadlineAt: started.deadlineAt - 2 * readBudgetMs,
        })
        .then((result) =>
          result.mapError((error) =>
            error.code === 'deadline_reached' || error.code === 'network_error'
              ? new GardenEvalError({
                  ...error,
                  message:
                    error.message +
                    ' Garden did not confirm whether it posted the reply.',
                  cleanupUnconfirmed: true,
                })
              : error,
          ),
        ),
    )
    const observation = yield* Result.await(
      observeRun({
        started,
        deadlineAt: started.deadlineAt - readBudgetMs,
        finalReadBudgetMs: readBudgetMs,
        done: (observed) =>
          isTerminalRunStatus(observed.run.status) || askedAgain(observed),
      }),
    )
    const runs = yield* Result.await(
      api.listIssueRuns({ issueId, deadlineAt: started.deadlineAt }),
    )
    const duplicateRuns = runs.length > 1
    const rememberDuplicate = (error: GardenEvalError) =>
      duplicateRuns
        ? new GardenEvalError({
            ...error,
            message:
              error.message +
              ' Garden did not confirm that every run on the issue stopped.',
            cleanupUnconfirmed: true,
          })
        : error
    if (input.signal?.aborted) {
      return Result.err(
        rememberDuplicate(
          new GardenEvalError({
            stage: 'evidence_collection',
            code: 'step_aborted',
            message:
              'The eval step was aborted before the run could be graded.',
            invalidReason: 'required_evidence_unavailable',
            issueId,
            runId,
            runStatus: observation.run.status,
          }),
        ),
      )
    }
    const report = yield* gradeWaitingRun({
      identity: input.identity,
      configuration,
      observation,
      commentId: comment.id,
      launchCode,
      issueRunIds: runs.map((run) => run.id),
    }).mapError(rememberDuplicate)
    return Result.ok({ report, observation, duplicateRuns })
  })
}

/**
 * Runs the waiting-run task: the agent asks a question, the runner answers it
 * through the comment API that Garden's UI uses, and the run must resume once.
 * References: `POST /api/issues/$id/comments` and `ask_question`.
 */
export async function runWaitingRunTask(input: {
  identity: TrialIdentity
  config: IssueRunRunnerConfig & { cleanupMs?: number }
}): Promise<Result<WaitingRunTaskResult, GardenEvalError>> {
  return Result.gen(async function* () {
    const { cleanupMs = WAITING_RUN_CLEANUP_MS, ...config } = input.config
    if (
      !evalConfigurationSchema.shape.deadlineMs.safeParse(cleanupMs).success
    ) {
      return Result.err(
        new GardenEvalError({
          stage: 'fixture_setup',
          code: 'invalid_runner_config',
          message: 'The waiting run cleanup deadline is invalid.',
          invalidReason: 'unsupported_environment',
        }),
      )
    }
    const started = yield* Result.await(
      startIssueRunTrial({
        identity: input.identity,
        config,
        task: waitingRunTask,
      }),
    )
    const graded = await replyAndGrade({
      identity: input.identity,
      started,
      signal: input.config.signal,
    })
    if (
      graded.isOk() &&
      isTerminalRunStatus(graded.value.observation.run.status)
    )
      return Result.ok({
        report: graded.value.report,
        cleanupUnconfirmed: graded.value.duplicateRuns,
      })

    const { issueId, runId, configuration } = started
    const stopped = await stopIssueRun({
      api: started.cleanupApi,
      issueId,
      runId,
      workspaceId: configuration.workspaceId,
      agentId: configuration.agentId,
      pollIntervalMs: configuration.pollIntervalMs,
      deadlineAt: Date.now() + cleanupMs,
    })
    return graded
      .map(({ report, duplicateRuns }) => ({
        report,
        cleanupUnconfirmed: stopped.isErr() || duplicateRuns,
      }))
      .mapError((error) =>
        stopped.match({
          ok: () => error,
          err: (stopError) =>
            withUnconfirmedStop(
              stopError.code === 'identity_mismatch' ? stopError : error,
              {
                issueId,
                runId,
                lastStatus: stopError.runStatus,
                observationStatus: error.runStatus,
              },
            ),
        }),
      )
  })
}
