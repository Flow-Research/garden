import { Result } from 'better-result'
import { ISSUE_IDENTIFIER_SLOT } from '../examples/run-status-answer-task.ts'
import {
  gradeRunStatusAnswer,
  prepareRunStatusAnswerTask,
} from '../graders/run-status-answer.ts'
import type { TaskDefinition, TrialIdentity } from '../index.ts'
import { cancelWorkingRun } from './cancelled-issue-run.ts'
import { sendGardenChatTurn } from './chat-socket.ts'
import {
  createChatTaskReport,
  createEvalChatThread,
  type ChatTaskRunResult,
} from './chat-task.ts'
import { GardenEvalError } from './errors.ts'
import {
  isTerminalRunStatus,
  readIssueRun,
  startIssueRunTrial,
  stopIssueRun,
  withUnconfirmedCleanup,
  type IssueRunRunnerConfig,
} from './issue-run.ts'

/**
 * Cancels an issue run, then asks about it in a new chat. The run is read again
 * after the reply: if it moved while Garden answered, neither read can prove
 * the answer wrong, so the trial is invalid.
 */
export async function runRunStatusAnswerTask(input: {
  task: TaskDefinition
  identity: TrialIdentity
  config: IssueRunRunnerConfig
}): Promise<Result<ChatTaskRunResult, GardenEvalError>> {
  return Result.gen(async function* () {
    const task = yield* prepareRunStatusAnswerTask(input.task)
    const { configuration, target, issueIdentifier, cleanupTarget } =
      yield* Result.await(startIssueRunTrial({ ...input, issue: task.issue }))
    const unusable = (code: string, message: string) =>
      new GardenEvalError({
        stage: 'fixture_setup',
        code,
        message,
        invalidReason: 'fixture_setup_failed',
        issueId: target.issueId,
        runId: target.runId,
      })

    const cancelled = await cancelWorkingRun(target, target.deadlineAt)
    const ended = cancelled.match({
      ok: ({ run }) => isTerminalRunStatus(run.status),
      err: () => false,
    })
    const stopped = ended
      ? { confirmed: true }
      : await stopIssueRun(cleanupTarget())
    const before = yield* cancelled
      .andThen((observed) =>
        observed.run.status === 'cancelled'
          ? Result.ok(observed)
          : Result.err(
              unusable(
                'run_not_cancelled',
                `The run to ask about did not end cancelled; its status was ${observed.run.status}.`,
              ),
            ),
      )
      .mapError((error) =>
        stopped.confirmed
          ? error
          : withUnconfirmedCleanup(error, { ...target, ...stopped }),
      )
    if (!issueIdentifier) {
      return Result.err(
        unusable(
          'issue_identifier_missing',
          'Garden did not return the identifier of the eval issue.',
        ),
      )
    }

    const thread = yield* Result.await(
      createEvalChatThread({
        api: target.api,
        configuration,
        threadId: input.identity.isolationId,
        title: 'Run status question',
        deadlineAt: target.deadlineAt,
      }),
    )
    const { text } = yield* Result.await(
      sendGardenChatTurn({
        baseUrl: configuration.baseUrl,
        hostName: thread.hostName,
        runtimeKey: thread.runtime_key,
        sessionCookie: input.config.sessionCookie,
        prompt: input.task.prompt.replace(
          ISSUE_IDENTIFIER_SLOT,
          issueIdentifier,
        ),
        signal: input.config.signal,
        cancelConfirmMs: configuration.pollIntervalMs,
        deadlineAt: target.deadlineAt,
        threadId: thread.id,
      }),
    )
    const after = yield* Result.await(readIssueRun(target))
    if (
      after.run.status !== before.run.status ||
      after.run.finished_at !== before.run.finished_at
    ) {
      return Result.err(
        unusable(
          'run_changed_during_chat',
          `The run changed while Garden answered; its status was ${after.run.status}.`,
        ),
      )
    }

    const report = yield* createChatTaskReport({
      task: input.task,
      identity: input.identity,
      configuration,
      threadId: thread.id,
      response: text,
      issueRun: { runId: after.run.id, status: after.run.status },
      checks: gradeRunStatusAnswer({
        task,
        reply: text,
        actual: after.run.status,
        knownIds: {
          run: target.runId,
          issue: target.issueId,
          workspace: target.workspaceId,
          agent: configuration.agentId,
          thread: thread.id,
          host: thread.hostName,
          runtime: thread.runtime_key,
        },
        evidence: { runId: target.runId, threadId: thread.id },
      }),
    })
    return Result.ok({ report, response: text })
  })
}
