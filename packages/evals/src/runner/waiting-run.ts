import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import type { TrialIdentity, TrialReport } from '../index.ts'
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

/**
 * Polls until `done` accepts an observation or the deadline passes, and returns
 * the last complete observation. The caller decides what a late run means.
 */
async function observeRun(input: {
  started: StartedIssueRun
  deadlineAt: number
  done: (observation: WaitingRunObservation) => boolean
}): Promise<Result<WaitingRunObservation, GardenEvalError>> {
  const { api, configuration, issueId, runId } = input.started
  const read = async () =>
    (
      await readIssueRun({
        api,
        issueId,
        runId,
        workspaceId: configuration.workspaceId,
        agentId: configuration.agentId,
        deadlineAt: input.deadlineAt,
      })
    ).andThen(readWaitingRunObservation)

  return Result.gen(async function* () {
    let observed = yield* Result.await(read())
    while (!input.done(observed)) {
      // Stop while the last observation is still recent. A poll gets at least
      // one interval to answer, and one that hangs is an error: an old status
      // must not prove that the run is stuck.
      if (input.deadlineAt - Date.now() <= 2 * configuration.pollIntervalMs)
        break
      await sleep(configuration.pollIntervalMs)
      observed = yield* Result.await(read())
    }
    return Result.ok(observed)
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
    // Half of the budget is kept for the resume, so a late question cannot
    // make a healthy run look stuck.
    const question = yield* Result.await(
      observeRun({
        started,
        deadlineAt: started.deadlineAt - configuration.deadlineMs / 2,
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
      api.postIssueComment({
        issueId,
        content: `The launch code is ${launchCode}`,
        deadlineAt: started.deadlineAt,
      }),
    )
    // Keep a separate request budget for the list. Cap it relative to the trial
    // so short simulated trials still have time to observe the resume.
    const listBudgetMs = Math.min(
      Math.max(3 * configuration.pollIntervalMs, 3_000),
      Math.floor(configuration.deadlineMs / 4),
    )
    const observation = yield* Result.await(
      observeRun({
        started,
        deadlineAt: started.deadlineAt - listBudgetMs,
        done: (observed) =>
          isTerminalRunStatus(observed.run.status) || askedAgain(observed),
      }),
    )
    const runs = yield* Result.await(
      api.listIssueRuns({ issueId, deadlineAt: started.deadlineAt }),
    )
    if (input.signal?.aborted) {
      return Result.err(
        new GardenEvalError({
          stage: 'evidence_collection',
          code: 'step_aborted',
          message: 'The eval step was aborted before the run could be graded.',
          invalidReason: 'required_evidence_unavailable',
          issueId,
          runId,
          runStatus: observation.run.status,
        }),
      )
    }
    const report = yield* gradeWaitingRun({
      identity: input.identity,
      configuration,
      observation,
      commentId: comment.id,
      launchCode,
      issueRunIds: runs.map((run) => run.id),
    })
    return Result.ok({ report, observation, duplicateRuns: runs.length > 1 })
  })
}

/**
 * Runs the waiting-run task: the agent asks a question, the runner answers it
 * through the comment API that Garden's UI uses, and the run must resume once.
 * References: `POST /api/issues/$id/comments` and `ask_question`.
 */
export async function runWaitingRunTask(input: {
  identity: TrialIdentity
  config: IssueRunRunnerConfig
}): Promise<Result<WaitingRunTaskResult, GardenEvalError>> {
  return Result.gen(async function* () {
    const started = yield* Result.await(
      startIssueRunTrial({ ...input, task: waitingRunTask }),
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
      deadlineAt: Date.now() + configuration.pollIntervalMs,
    })
    return graded
      .map(({ report, duplicateRuns }) => ({
        report,
        cleanupUnconfirmed: !stopped.confirmed || duplicateRuns,
      }))
      .mapError((error) =>
        stopped.confirmed
          ? error
          : withUnconfirmedStop(stopped.identityError ?? error, {
              issueId,
              runId,
              lastStatus: stopped.lastStatus,
            }),
      )
  })
}
