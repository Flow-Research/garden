import { createHash, randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import {
  chatTrialReportSchema,
  evalConfigurationSchema,
  type ChatTaskEvidence,
  type ChatTrialReport,
  type EvalConfiguration,
  type TaskDefinition,
  type TrialCheck,
  type TrialIdentity,
} from '../index.ts'
import type { ChatEvalTask } from '../examples/chat-tasks.ts'
import { gradeChatTask } from '../graders/chat-task.ts'
import { GardenEvalError } from './errors.ts'
import { createGardenApiClient } from './garden-api.ts'
import { sendGardenChatTurn } from './chat-socket.ts'
import { createTrialIdentity } from './issue-run.ts'

export type ChatTaskRunnerConfig = EvalConfiguration & {
  sessionCookie: string
  fetch?: typeof fetch
  signal?: AbortSignal
}

export type ChatTaskRunResult = {
  report: ChatTrialReport
  response: string
}

/**
 * Runs one chat task through thread creation, document upload, and the normal
 * Agents chat request. Before this runner, evals only covered issue runs.
 * References: Garden's thread, document, and WebSocket routes.
 */
export async function runChatTask(input: {
  task: ChatEvalTask
  config: ChatTaskRunnerConfig
  identity?: TrialIdentity
  repetition?: number
  seed?: number
}): Promise<Result<ChatTaskRunResult, GardenEvalError>> {
  const checkedConfig = evalConfigurationSchema.safeParse({
    baseUrl: input.config.baseUrl,
    workspaceId: input.config.workspaceId,
    agentId: input.config.agentId,
    deadlineMs: input.config.deadlineMs,
    pollIntervalMs: input.config.pollIntervalMs,
  })
  const validCookie =
    input.config.sessionCookie.length > 0 &&
    !/[\r\n]/.test(input.config.sessionCookie)
  const validIdentity =
    !input.identity ||
    (input.identity.taskId === input.task.definition.taskId &&
      input.identity.taskVersion === input.task.definition.version)
  if (!checkedConfig.success || !validCookie || !validIdentity) {
    return Result.err(
      new GardenEvalError({
        stage: 'fixture_setup',
        code: 'invalid_runner_config',
        message:
          'The Garden chat eval target, task identity, or session cookie is invalid.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }
  if (input.task.definition.surface !== 'chat') {
    return Result.err(
      new GardenEvalError({
        stage: 'grading',
        code: 'unsupported_task_surface',
        message: 'The chat runner requires a chat task.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }

  const configuration = {
    baseUrl: checkedConfig.data.baseUrl,
    workspaceId: checkedConfig.data.workspaceId,
    agentId: checkedConfig.data.agentId,
    deadlineMs: checkedConfig.data.deadlineMs,
    pollIntervalMs: checkedConfig.data.pollIntervalMs,
  }
  const identity =
    input.identity ??
    createTrialIdentity({
      taskId: input.task.definition.taskId,
      taskVersion: input.task.definition.version,
      repetition: input.repetition,
      seed: input.seed,
    })
  const deadlineAt = Date.now() + configuration.deadlineMs
  const api = createGardenApiClient({
    baseUrl: configuration.baseUrl,
    sessionCookie: input.config.sessionCookie,
    fetch: input.config.fetch,
    signal: input.config.signal,
  })

  const result = await Result.gen(async function* () {
    yield* Result.await(
      api.verifyEvalTarget({
        workspaceId: configuration.workspaceId,
        agentId: configuration.agentId,
        deadlineAt,
      }),
    )
    const thread = yield* Result.await(
      createEvalChatThread({
        api,
        configuration,
        threadId: identity.isolationId,
        title: `Garden eval ${input.task.definition.taskId} ${identity.trialId}`,
        deadlineAt,
      }),
    )

    const uploaded = yield* Result.await(
      api.uploadChatDocument({
        threadId: thread.id,
        filename: input.task.filename,
        mediaType: input.task.mediaType,
        bytes: new TextEncoder().encode(input.task.contents),
        deadlineAt,
      }),
    )
    const documentContext = [
      'The user uploaded this workspace document for the current turn. Use the internal document handle only in document tool calls. Do not mention its handle or ID.',
      `- handle: ${uploaded.document_id}; filename: ${uploaded.filename} (V${uploaded.version_number})`,
    ].join('\n')
    const turn = yield* Result.await(
      sendGardenChatTurn({
        baseUrl: configuration.baseUrl,
        hostName: thread.hostName,
        runtimeKey: thread.runtime_key,
        sessionCookie: input.config.sessionCookie,
        prompt: input.task.definition.prompt,
        documentContext,
        signal: input.config.signal,
        deadlineAt,
        // The issue runner gives its cancel the same one poll interval.
        cancelConfirmMs: configuration.pollIntervalMs,
        threadId: thread.id,
      }),
    )

    const checks = yield* Result.await(
      gradeChatTask({
        task: input.task.definition,
        threadId: thread.id,
        response: turn.text,
        deadlineAt,
        fetch: input.config.fetch,
        signal: input.config.signal,
      }),
    )
    const report = yield* createChatTaskReport({
      task: input.task.definition,
      identity,
      configuration,
      threadId: thread.id,
      response: turn.text,
      checks,
    })

    return Result.ok({ report, response: turn.text })
  })
  return result
}

/** Creates the trial's own chat thread and refuses one for another target. */
export async function createEvalChatThread(input: {
  api: ReturnType<typeof createGardenApiClient>
  configuration: Pick<EvalConfiguration, 'workspaceId' | 'agentId'>
  threadId: string
  title: string
  deadlineAt: number
}) {
  const { workspaceId, agentId } = input.configuration
  const created = await input.api.createChatThread({
    threadId: input.threadId,
    workspaceId,
    agentId,
    title: input.title,
    deadlineAt: input.deadlineAt,
  })
  return created.andThen((thread) =>
    thread.id === input.threadId &&
    thread.workspaceId === workspaceId &&
    thread.agentId === agentId
      ? Result.ok(thread)
      : Result.err(
          new GardenEvalError({
            stage: 'fixture_setup',
            code: 'thread_identity_mismatch',
            message:
              'Garden returned a chat thread with a different ID, workspace, or agent.',
            invalidReason: 'fixture_setup_failed',
            threadId: thread.id,
          }),
        ),
  )
}

/** Builds a validated `passed` or `failed` chat report from finished checks. */
export function createChatTaskReport(input: {
  task: Pick<TaskDefinition, 'taskId' | 'version'>
  identity: TrialIdentity
  configuration: EvalConfiguration
  threadId: string
  response: string
  checks: TrialCheck[]
  issueRun?: ChatTaskEvidence['issueRun']
}): Result<ChatTrialReport, GardenEvalError> {
  const report = chatTrialReportSchema.safeParse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    task: { taskId: input.task.taskId, version: input.task.version },
    threadId: input.threadId,
    recordedAt: new Date().toISOString(),
    outcome: input.checks.every((check) => check.passed) ? 'passed' : 'failed',
    checks: input.checks,
    evidence: {
      threadId: input.threadId,
      assistantResponseDigest: responseDigest(input.response),
      ...(input.issueRun ? { issueRun: input.issueRun } : {}),
    },
  })
  return report.success
    ? Result.ok(report.data)
    : Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'invalid_report',
          message: 'The Garden chat grader produced an invalid trial report.',
          invalidReason: 'grader_execution_failed',
          threadId: input.threadId,
        }),
      )
}

/** Builds an invalid report when setup, execution, or evidence fails. */
export function createInvalidChatTrialReport(input: {
  task: Pick<TaskDefinition, 'taskId' | 'version'>
  identity: TrialIdentity
  configuration: EvalConfiguration
  error: GardenEvalError
}): ChatTrialReport {
  return chatTrialReportSchema.parse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    task: {
      taskId: input.task.taskId,
      version: input.task.version,
    },
    ...(input.error.threadId ? { threadId: input.error.threadId } : {}),
    ...(input.error.runId ? { runId: input.error.runId } : {}),
    recordedAt: new Date().toISOString(),
    outcome: 'invalid',
    checks: input.error.checks ?? [],
    invalidReason: input.error.invalidReason,
    diagnostic: {
      stage: input.error.stage,
      code: input.error.code,
      message: input.error.message.slice(0, 300),
    },
  })
}

/** Hashes assistant text before the report leaves the eval process. */
function responseDigest(response: string): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(response).digest('hex')}`
}
