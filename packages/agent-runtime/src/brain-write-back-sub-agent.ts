import { AgentDO } from './agent-do'
import {
  authorizeBrainRunTool,
  type BrainRunOrigin,
} from './brain-run-authority'
import {
  Session,
  Think,
  type ThinkSubmissionInspection,
  type TurnConfig,
  type TurnContext,
} from '@cloudflare/think'
import type { LanguageModel, ToolSet, UIMessage } from 'ai'
import { Effect, Schema } from 'effect'
import { Result } from 'better-result'
import { createAgentModel } from './model'
import { configureThinkCompaction } from './think-compaction'
import { thinkTurnTelemetry } from './think-telemetry'
import {
  BRAIN_WRITE_BACK_SYSTEM_PROMPT,
  BRAIN_WRITE_BACK_TOOL_NAMES,
  brainWriteBackSubmissionId,
  brainWriteBackToolContext,
  createBrainWriteBackMessage,
  createBrainWriteBackTools,
  type BrainWriteBackRunInput,
} from './brain-write-back'
import {
  getRunWorkflowTurnCompleteEventType,
  type RunWorkflowBinding,
  type RunWorkflowTurnCompleteEvent,
} from './run-workflow'
import { isTerminalSubmissionStatus } from './runtime-utils'

type AgentRuntimeEnv = Cloudflare.Env & {
  AI: Ai
  AI_GATEWAY_ID?: string
  ENVIRONMENT?: string
  BRAIN_FILES: R2Bucket
  FILES: R2Bucket
  HYPERDRIVE: Hyperdrive
  RUN_WORKFLOW: RunWorkflowBinding
  HELIX_URL?: string
  HELIX_API_KEY?: string
  VITE_PUBLIC_POSTHOG_HOST?: string
  VITE_PUBLIC_POSTHOG_PROJECT_TOKEN?: string
}

type BrainWriteBackConfig = ReturnType<typeof brainWriteBackToolContext> & {
  origin: BrainRunOrigin
  originGeneration: number
}

const THINK_TURN_MAX_RETRIES = 1
const THINK_TURN_TELEMETRY_FUNCTION_ID = 'garden.brain-write-back.turn'

class BrainWriteBackTurnError extends Schema.TaggedError<BrainWriteBackTurnError>()(
  'BrainWriteBackTurnError',
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Runs one bounded write-back pass over a finished run summary. Mirrors
 * BrainAuditSubAgent: only the Brain tools are active, the turn is programmatic,
 * and the facet is reclaimed after the result is terminal.
 */
export class BrainWriteBackSubAgent extends Think<AgentRuntimeEnv> {
  maxSteps = 20

  getModel(): LanguageModel {
    return createAgentModel({
      ai: this.env.AI,
      env: this.env,
      gatewayId: this.env.AI_GATEWAY_ID,
    })
  }

  override async configureSession(session: Session) {
    return configureThinkCompaction(session, this.getModel())
      .withContext('brain-write-back', {
        description: 'Run memory write-back contract.',
        provider: { get: async () => BRAIN_WRITE_BACK_SYSTEM_PROMPT },
      })
      .withCachedPrompt()
  }

  override getSkills() {
    return []
  }

  override getTools(): ToolSet {
    return createBrainWriteBackTools({
      env: {
        ...(this.env.HELIX_URL === undefined
          ? {}
          : { HELIX_URL: this.env.HELIX_URL }),
        ...(this.env.HELIX_API_KEY === undefined
          ? {}
          : { HELIX_API_KEY: this.env.HELIX_API_KEY }),
      },
      ai: this.env.AI,
      files: this.env.BRAIN_FILES,
      databaseUrl: this.env.HYPERDRIVE.connectionString,
      /**
       * Deduplication can overlap a grant change. Both proposal entry and
       * persistence require fresh provenance from the originating facet.
       */
      getContext: async (toolName) => {
        const config = this.getConfig<BrainWriteBackConfig>()
        if (!config?.origin) return null
        const authority = await authorizeBrainRunTool(
          this.env.HYPERDRIVE.connectionString,
          config.origin,
          toolName,
        )
        const context = await authority.andThenAsync((context) =>
          Result.tryPromise(async () => {
            const parent = await this.parentAgent(AgentDO)
            await parent.validateBrainWriteBackOrigin({
              runKind: config.origin.runKind,
              runId: config.origin.runId,
              originObjectId: config.origin.objectId,
              originGeneration: config.originGeneration,
            })
            return { ...context, runId: config.runId }
          }),
        )
        return context.match({ ok: (value) => value, err: () => null })
      },
    })
  }

  override async beforeTurn(_ctx: TurnContext): Promise<TurnConfig> {
    const config = this.getConfig<BrainWriteBackConfig>()
    if (!config?.origin)
      throw new BrainWriteBackTurnError({
        operation: 'authorize write-back',
        message: 'Brain run authority is unavailable.',
      })
    const authority = await authorizeBrainRunTool(
      this.env.HYPERDRIVE.connectionString,
      config.origin,
      'add_to_brain',
    )
    if (authority.isErr())
      throw new BrainWriteBackTurnError({
        operation: 'authorize write-back',
        message: 'Brain run authority is unavailable.',
      })
    // The summary can contain retrieved Brain content and proposals perform a
    // dedupe read. Both grants must remain valid before another model sees it.
    const readAuthority = await authorizeBrainRunTool(
      this.env.HYPERDRIVE.connectionString,
      config.origin,
      'brain_search',
    )
    if (readAuthority.isErr())
      throw new BrainWriteBackTurnError({
        operation: 'authorize write-back read',
        message: 'Brain run authority is unavailable.',
      })
    // This is a new submission after the origin returned its summary. Re-read
    // the origin's durable provenance here; a supplied empty grant list cannot
    // erase earlier neighborhood/private exposure during the handoff.
    const parent = await this.parentAgent(AgentDO)
    const origin = await Result.tryPromise(() =>
      parent.validateBrainWriteBackOrigin({
        runKind: config.origin.runKind,
        runId: config.origin.runId,
        originObjectId: config.origin.objectId,
        originGeneration: config.originGeneration,
      }),
    )
    if (origin.isErr())
      throw new BrainWriteBackTurnError({
        operation: 'validate write-back origin',
        message: 'Brain origin authority is unavailable.',
      })
    return Effect.runPromise(
      Effect.suspend(() => {
        const config = this.getConfig<BrainWriteBackConfig>()
        if (config === null) {
          return Effect.fail(
            new BrainWriteBackTurnError({
              operation: 'configure write-back turn',
              message: 'Brain write-back context is missing.',
            }),
          )
        }

        return Effect.succeed({
          model: this.getModel(),
          experimental_telemetry: thinkTurnTelemetry({
            functionId: THINK_TURN_TELEMETRY_FUNCTION_ID,
            metadata: {
              agentClass: 'BrainWriteBackSubAgent',
              runId: config.runId,
            },
          }),
          activeTools: [...BRAIN_WRITE_BACK_TOOL_NAMES],
          maxRetries: THINK_TURN_MAX_RETRIES,
          maxSteps: this.maxSteps,
          sendReasoning: true,
        } satisfies TurnConfig)
      }),
    )
  }

  /**
   * Submits the write-back turn and returns while it runs. The submission id
   * is fixed per attempt, so a repeated call reattaches to the same turn, and
   * Think's submission recovery resumes it after an eviction instead of
   * starting a second pass.
   */
  async runWriteBack(
    input: BrainWriteBackRunInput,
  ): Promise<{ submissionId: string; status: string }> {
    this.configure<BrainWriteBackConfig>({
      ...brainWriteBackToolContext(input),
      origin: {
        runtimeName: this.parentPath.at(-1)?.name ?? '',
        objectId: input.originObjectId,
        runId: input.runId,
        runKind: input.runKind,
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        ownerUserId: input.ownerUserId,
      },
      originGeneration: input.originGeneration,
      ...(input.runKind === 'issue' ? { readAudience: 'org' as const } : {}),
    })
    const submissionId = brainWriteBackSubmissionId(input)
    const message: UIMessage = {
      id: `${submissionId}:summary`,
      role: 'user',
      parts: [{ type: 'text', text: createBrainWriteBackMessage(input) }],
    }
    const submitted = await this.submitMessages([message], {
      submissionId,
      idempotencyKey: submissionId,
      metadata: { runId: input.runId },
    })
    return { submissionId: submitted.submissionId, status: submitted.status }
  }

  /** Think's status for the write-back turn, or null before it was submitted. */
  async readWriteBackStatus(
    submissionId: string,
  ): Promise<{ status: string | null }> {
    const inspection = await this.inspectSubmission(submissionId)
    return { status: inspection?.status ?? null }
  }

  /**
   * Reads whether the write-back turn's actual brain write attempt succeeded.
   * The turn can complete with status 'completed' even when every
   * propose_brain_item tool call returned `{ ok: false }` (e.g. Helix proxy
   * returned 503). Returns `{ ok: true }` when no failed tool call was found.
   * Only checks tool results from the assistant message this submission
   * produced, so stale results from earlier attempts are ignored.
   */
  async readWriteBackOutcome(
    submissionId: string,
  ): Promise<{ ok: boolean; reason?: string }> {
    const inspection = await this.inspectSubmission(submissionId)
    if (!inspection || !isTerminalSubmissionStatus(inspection.status))
      return { ok: false, reason: 'unsettled' }
    if (inspection.status !== 'completed')
      return { ok: false, reason: inspection.status }
    const messageId = inspection.messageId
    if (!messageId) return { ok: true }
    const messages = await this.getMessages()
    const assistantMessage = messages.find((m) => m.id === messageId)
    if (!assistantMessage) return { ok: true }
    const toolParts = assistantMessage.parts.filter(
      (p) =>
        (p.type === 'dynamic-tool' &&
          'toolName' in p &&
          p.toolName === 'propose_brain_item') ||
        p.type === 'tool-propose_brain_item',
    ) as Array<
      | {
          type: 'dynamic-tool'
          toolName: string
          state: string
          output?: unknown
        }
      | { type: 'tool-propose_brain_item'; state: string; output?: unknown }
    >
    for (const p of toolParts) {
      if (p.state === 'output-available' && 'output' in p) {
        const output =
          typeof p.output === 'object' && p.output !== null
            ? (p.output as Record<string, unknown>)
            : {}
        if (output.ok === false) {
          const reason =
            typeof output.error === 'string'
              ? output.error
              : 'Brain write failed.'
          return { ok: false, reason }
        }
      }
    }
    return { ok: true }
  }

  /**
   * Wakes the run's Workflow when the write-back turn settles. Workflow also
   * polls `readWriteBackStatus`, so a lost event delays it rather than
   * stranding it.
   */
  override async onSubmissionStatus(submission: ThinkSubmissionInspection) {
    if (!isTerminalSubmissionStatus(submission.status)) return
    const runId = submission.metadata?.runId
    if (typeof runId !== 'string') return
    const payload: RunWorkflowTurnCompleteEvent = {
      submissionId: submission.submissionId,
      status: submission.status,
    }
    const sent = await Result.tryPromise(
      {
        try: async () => {
          const instance = await this.env.RUN_WORKFLOW.get(runId)
          await instance.sendEvent({
            type: getRunWorkflowTurnCompleteEventType(submission.submissionId),
            payload,
          })
        },
        catch: (cause) => cause,
      },
      { retry: { times: 3, delayMs: 250, backoff: 'exponential' } },
    )
    if (sent.isErr())
      console.warn('brain_write_back.workflow_notify_failed', {
        runId,
        submissionId: submission.submissionId,
      })
  }
}
