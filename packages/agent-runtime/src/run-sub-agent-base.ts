import {
  Think,
  type ChatResponseResult,
  type Session,
  type StepContext,
  type SubmitMessagesResult,
  type ThinkSubmissionInspection,
  type TurnConfig,
  type TurnContext,
} from '@cloudflare/think'
import { Workspace } from '@cloudflare/computer'
import { Workspace as ShellWorkspace } from '@cloudflare/shell'
import type { Connection } from 'agents'
import type { McpAgent } from 'agents/mcp'
import { getSandbox, type Sandbox as SandboxDO } from '@cloudflare/sandbox'
import type { LanguageModel, UIMessage } from 'ai'
import { Result, type Result as ResultValue } from 'better-result'
import { eq } from 'drizzle-orm'
import { getPooledDb } from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import type { AgentPermissions } from '@garden/core/agents/permissions'
import {
  runFailure,
  toPublicRunFailure,
  type RunFailure,
} from '@garden/core/runs/failure'
import {
  errorFields,
  type GardenLogFields,
  type GardenLogger,
} from '@garden/observability/logger'
import {
  evaluateExecutorCallTeamPolicy,
  evaluateRuntimeToolPermission,
  isTeamToolAllowed,
} from './chat-permissions'
import {
  NO_TEAM_AGENT_POLICY,
  type EffectiveTeamAgentPolicy,
} from '@garden/core/teams/agent-policy'
import { loadTeamAgentPolicyForUser } from '@garden/core/teams/agent-policy-store'
import {
  type AgentModelEnv,
  createAgentModel,
  resolveAgentModelProfile,
} from './model'
import { createRetiredModelTracker } from './model-retirement'
import { classifyRunFailure as classifyRuntimeFailure } from './run-failure-matchers'
import { thinkTurnTelemetry } from './think-telemetry'
import { AiObservation, type AiTurnIdentity } from './ai-observation'
import {
  classifyGardenContextOverflow,
  configureThinkCompaction,
  createGardenContextOverflow,
} from './think-compaction'
import {
  RuntimeMcpConnectionPreparer,
  RuntimeMcpController,
  type RuntimeMcpError,
  type RuntimeMcpServerStates,
  type ThreadRuntimeIdentity,
} from './runtime-mcp-controller'
import { mcpRuntimeConfig } from './mcp-runtime-config'
import { assembleFoundationPrompt } from './prompt'
import { loadRuntimeSkillSources } from './skills'
import { isHistoryUnverifiedMessage } from './brain-run-authority'
import {
  RUN_TOKEN_BUDGET_EXCEEDED,
  parsePersistedRunUsage,
  runTokenBudgetReached,
  runTokenBudgetStopCondition,
} from './run-token-budget'
import {
  isOutputCapFinishReason,
  RUN_OUTPUT_CAP_REACHED,
} from './run-output-cap'
import {
  addStepUsage,
  normalizeRunUsage,
  type RunUsageSnapshot,
} from './run-usage'
import {
  getRunWorkflowTurnCompleteEventType,
  type RunWorkflowBinding,
  type RunWorkflowTurnCompleteEvent,
  type RunWorkflowTurnStartResult,
  type RunWorkflowWait,
} from './run-workflow'
import type { DecideAnalysisOwner } from './decide-analysis-types'
import { runExceededTimeout } from './run-timeout'
import { latestUserText, loadBrainInjection } from './brain-injection'
import { logAgentSocketError } from './websocket-errors'
import {
  agentSandboxId,
  errorMessage,
  isTerminalSubmissionStatus,
  operationFailedMessage,
  unresolvedSettledTurnReason,
} from './runtime-utils'

/**
 * Shared lifecycle for the per-run Think facets (`IssueRunSubAgent` and
 * `AutomationRunSubAgent`).
 *
 * Both facets used to carry their own copy of workflow submission,
 * cancellation, timeout guards, usage persistence, sandbox and MCP wiring.
 * This base owns that lifecycle; subclasses supply only what differs: the
 * run ledger table, the per-run context block, the tools, how a run is marked
 * started/cancelled/failed, and the finish policy for a settled turn.
 */

export type RunSubAgentEnv = Cloudflare.Env &
  AgentModelEnv & {
    BETTER_AUTH_SECRET: string
    BETTER_AUTH_URL: string
    HYPERDRIVE: Hyperdrive
    DISCORD_BOT_TOKEN?: string
    EXA_API_KEY?: string
    AI: Ai
    AI_GATEWAY_ID?: string
    ENVIRONMENT?: string
    VITE_PUBLIC_POSTHOG_HOST?: string
    VITE_PUBLIC_POSTHOG_PROJECT_TOKEN?: string
    BRAIN_FILES: R2Bucket
    FILES: R2Bucket
    LOADER: WorkerLoader
    Sandbox: DurableObjectNamespace<SandboxDO>
    EXECUTOR_MCP_SESSION: DurableObjectNamespace<McpAgent>
    RUN_WORKFLOW: RunWorkflowBinding
    HELIX_URL?: string
    HELIX_API_KEY?: string
  }

export type RunKind = 'issue' | 'automation'

export type RunTurnMode = 'start' | 'resume'

/** How a person-approval wait ended before a resume turn. */
export type ApprovalWaitSettlement =
  | { kind: 'continue'; note: string | null }
  | { kind: 'stop'; status: string }

export type RunTurnInput = {
  runId: string
  turn: number
}

export type RunSubAgentErrorCode =
  | 'database_failed'
  | 'history_unverified'
  | 'invalid_state'
  | 'not_found'
  | 'runtime_failed'

export type RunSubAgentErrorFields = {
  code: RunSubAgentErrorCode
  message: string
  cause?: unknown
}

/**
 * Structural type of the run facets' tagged errors. Each facet keeps its own
 * tag (`IssueRunSubAgentError`, `AutomationRunSubAgentError`) so error names
 * in logs and Workflow failures stay as they were.
 */
export type RunSubAgentError = Error &
  Readonly<RunSubAgentErrorFields> & { readonly _tag: string }

/** `history_unverified` only reaches a caller that asked for it with `'report'`. */
export type RunFacetTurnStartResult =
  | RunWorkflowTurnStartResult
  | { kind: 'history_unverified' }

/**
 * Thrown from `beforeTurn` when a boundary guard (cancellation, timeout or a
 * run that is no longer live) stops the turn. `submitWorkflowTurn` treats it
 * as a clean stop rather than a failure.
 */
export class RunTurnStopped extends Error {
  constructor(name: string, message: string) {
    super(message)
    this.name = name
  }
}

export type RunSubAgentConfig = {
  kind: RunKind
  /** Concrete class name, used in error text and telemetry metadata. */
  agentClass: string
  logger: GardenLogger
}

/** The run ledger row fields the shared boundary guards read. */
export type LoadedRun = {
  contextBlock: string
  permissions: AgentPermissions
  run: {
    id: string
    agentId: string
    status: string
    cancelRequestedAt: Date | null
    startedAt: Date | null
    createdAt: Date | null
  }
}

type RunLedgerTable = typeof schema.issueRun | typeof schema.automationRun

type DriveTurnResult =
  | { kind: 'stopped' }
  | {
      kind: 'submitted'
      status: SubmitMessagesResult['status']
      submissionId: string
    }

type BoundaryGuardResult =
  | { kind: 'continue'; usage: RunUsageSnapshot | null }
  | { kind: 'cancelled' | 'timeout' | typeof RUN_TOKEN_BUDGET_EXCEEDED }

const DEFAULT_RUN_TIMEOUT_SEC = 2 * 60 * 60
const THINK_TURN_MAX_RETRIES = 1

export abstract class RunSubAgentBase<
  TLoaded extends LoadedRun,
  TInput extends RunTurnInput,
  TEnv extends RunSubAgentEnv = RunSubAgentEnv,
> extends Think<TEnv> {
  /**
   * Handles run websocket disconnects as expected lifecycle churn while
   * preserving non-connection runtime failures as errors. This prevents deploy
   * or client network closes from polluting observability as app exceptions.
   */
  override onError(connection: Connection, error: unknown): void
  override onError(error: unknown): void
  override onError(connectionOrError: Connection | unknown, error?: unknown) {
    const config = this.runConfig()
    logAgentSocketError({
      logger: config.logger,
      component: `${config.kind}-run-sub-agent`,
      connection:
        error === undefined ? null : (connectionOrError as Connection),
      error: error ?? connectionOrError,
    })
  }

  override contextOverflow = createGardenContextOverflow(
    // Field initializers run after super(), so this.env is populated: offline
    // local models need overflow bounds scaled to their context window, not
    // the 262k Workers AI default.
    resolveAgentModelProfile(this.env),
  )
  override classifyChatError = classifyGardenContextOverflow

  waitForMcpConnections = {
    timeout: mcpRuntimeConfig.connectionWaitTimeoutMs,
  }

  // Each facet owns its filesystem. The shared FILES bucket also holds
  // documents from other facets and must never be mounted in its sandbox.
  override workspace = new Workspace({ storage: this.ctx.storage })
  protected readonly documentFiles = new ShellWorkspace({
    sql: this.ctx.storage.sql,
    r2: this.env.FILES,
    name: () => this.name,
  })

  protected currentRunId: string | null = null
  protected currentPermissions: AgentPermissions | null = null
  /** Team policies of the user who started the run, reloaded every turn. */
  protected currentTeamPolicy: EffectiveTeamAgentPolicy = NO_TEAM_AGENT_POLICY
  protected aggUsage: RunUsageSnapshot | null = null
  /** Set when the run token budget, not the model or a terminal tool, ended the turn. */
  private stoppedByTokenBudget = false
  private stoppedByOutputCap = false
  protected readonly aiObservation = new AiObservation(this.ctx, this.env)
  private mcpRuntime: {
    runId: string | null
    preparer: RuntimeMcpConnectionPreparer
  } | null = null

  maxSteps = 30

  /**
   * Identifies the run kind. A method rather than a field so the base's own
   * field initializers can read it before subclass fields exist.
   */
  protected abstract runConfig(): RunSubAgentConfig
  /** The Postgres ledger table that holds this kind of run. */
  protected abstract runTable(): RunLedgerTable
  protected abstract runError(fields: RunSubAgentErrorFields): RunSubAgentError
  /** Run-kind instructions added to the session after the foundation prompt. */
  protected abstract runInstructionsContext(): {
    key: string
    description: string
    get: () => Promise<string>
  }
  protected abstract loadTurnContext(
    runId: string,
  ): Promise<ResultValue<TLoaded, RunSubAgentError>>
  protected abstract isActiveRunStatus(status: string): boolean
  /** Copies run-specific state from a loaded context onto the facet. */
  protected abstract activateRun(loaded: TLoaded): void
  /** Resets per-turn state at the start of a Think turn. */
  protected abstract startTurnState(runId: string, loaded: TLoaded): void
  protected abstract observationIdentity(
    loaded: TLoaded,
    runId: string,
  ): AiTurnIdentity
  /** Correlation fields for turn logs, or null to skip turn logging. */
  protected abstract runLogFields(): GardenLogFields | null
  protected abstract turnStopConditions(): NonNullable<TurnConfig['stopWhen']>
  protected abstract turnPrompt(mode: RunTurnMode): string
  protected abstract turnMetadata(
    mode: RunTurnMode,
    input: TInput,
  ): Record<string, unknown>
  protected abstract markRunStarted(
    loaded: TLoaded,
  ): Promise<ResultValue<void, RunSubAgentError>>
  protected abstract markRunResumed(
    loaded: TLoaded,
  ): Promise<ResultValue<void, RunSubAgentError>>
  protected abstract setCancelRequested(
    runId: string,
    reason: string,
  ): Promise<ResultValue<void, RunSubAgentError>>
  /** Moves a live run to `cancelled`; a no-op for runs already settled. */
  protected abstract finishCancelledRun(
    runId: string,
    reason: string,
    loaded?: TLoaded,
  ): Promise<ResultValue<void, RunSubAgentError>>
  /** Moves a live run to `failed`; a no-op for runs already settled. */
  protected abstract forceCloseFailed(
    runId: string,
    failure: RunFailure,
    loaded?: TLoaded,
  ): Promise<ResultValue<void, RunSubAgentError>>
  /**
   * The finish policy for a turn that ended normally (not aborted or errored).
   * Turn state is cleared by the caller afterwards.
   */
  protected abstract finishSettledTurn(
    runId: string,
    result: ChatResponseResult,
  ): Promise<void>
  protected abstract resolveMcpIdentity(): Promise<
    ResultValue<ThreadRuntimeIdentity, RuntimeMcpError>
  >

  /** Called after a turn has started and been logged. */
  protected async onTurnStarted(_runId: string): Promise<void> {}

  /** Called for each finished step, after usage is aggregated. */
  protected async onRunStepFinished(
    _runId: string,
    _ctx: StepContext,
    _usage: RunUsageSnapshot,
  ): Promise<void> {}

  /**
   * Workspace and viewer used to inject Brain context for this turn. Returning
   * null skips injection for run kinds that should not read workspace memory.
   * The run facet knows these from its loaded context; the shared base must not
   * assume fields that differ between issue and automation ledgers.
   */
  protected async brainInjectionIdentity(_loaded: TLoaded): Promise<{
    workspaceId: string
    userId: string | undefined
    teamIds: readonly string[]
  } | null> {
    return null
  }

  /**
   * Runs after the run boundary guards on every turn and before a run is marked
   * started or resumed. Issue runs use it to verify the facet's Brain audience,
   * so a shared run never resumes history created under another audience.
   * `initializeEmpty` is true only on the Workflow-driven start/resume path,
   * where a fresh facet may be stamped before its first turn is persisted.
   * Run kinds without such a requirement keep the default no-op.
   */
  protected async prepareRun(
    _loaded: TLoaded,
    _initializeEmpty: boolean,
  ): Promise<ResultValue<void, RunSubAgentError>> {
    return Result.ok(undefined)
  }

  /** Validates the exact originating run before a mutating Workflow RPC. */
  protected async verifyRunEntry(
    _runId: string,
  ): Promise<ResultValue<void, RunSubAgentError>> {
    return Result.ok(undefined)
  }

  /** Run facets can refuse the final analytics copy of retained context. */
  protected async authorizeFinalObservation(
    _runId: string,
  ): Promise<ResultValue<void, RunSubAgentError>> {
    return Result.ok(undefined)
  }

  /**
   * Returns the run's workspace/owner and a short product summary for post-turn
   * Brain write-back. Defaults keep run kinds that do not write back on the
   * same Workflow RPC contract without adding a subclass requirement.
   */
  protected async readWorkflowTurnSummary(_runId: string): Promise<{
    workspaceId: string | null
    ownerUserId: string | null
    summary: string
  }> {
    return { workspaceId: null, ownerUserId: null, summary: '' }
  }

  /**
   * Moves the run to a person-approval wait when its settled turn left
   * approvals pending, and reports whether the run is waiting on one. Run
   * kinds without an approval wait keep the default.
   */
  protected async holdForPendingApproval(
    _runId: string,
  ): Promise<ResultValue<boolean, RunSubAgentError>> {
    return Result.ok(false)
  }

  /**
   * Settles a person-approval wait before the resume turn of a run that was
   * `waiting_for_approval`. `continue` carries the text the resume prompt
   * adds; `stop` names the run status to report without starting a turn.
   */
  protected async settleApprovalWait(
    _runId: string,
  ): Promise<ResultValue<ApprovalWaitSettlement, RunSubAgentError>> {
    return Result.ok({ kind: 'continue', note: null })
  }

  /**
   * What a settled turn left the run waiting on outside the agent loop.
   * `RunWorkflow` waits on it before the next turn. Run kinds that never
   * pause this way keep the default.
   */
  protected async readWorkflowWait(
    _runId: string,
    _status: string,
  ): Promise<RunWorkflowWait | null> {
    return null
  }

  /**
   * Time the run spent paused in its Workflow, which the `runTimeoutSec`
   * guard does not count as working time. Run kinds that never pause keep 0.
   */
  protected async loadPausedMs(
    _loaded: TLoaded,
  ): Promise<ResultValue<number, RunSubAgentError>> {
    return Result.ok(0)
  }

  /**
   * The user text that opens a Workflow turn. Most turns send the fixed
   * prompt; an automation resume after a Decide pause also carries the
   * analysis outcome. The text must be the same on a Workflow retry, since
   * the submission is idempotent by ID and only the first text is kept.
   */
  protected async buildTurnPrompt(
    mode: RunTurnMode,
    _input: TInput,
    approvalNote: string | null = null,
  ): Promise<ResultValue<string, RunSubAgentError>> {
    const prompt = this.turnPrompt(mode)
    return Result.ok(
      approvalNote === null ? prompt : `${prompt}\n\n${approvalNote}`,
    )
  }

  /**
   * The owner of a `decide_analyze` call made from this facet, or null for
   * the controller's chat default. Automation runs own their analyses.
   */
  protected decideAnalysisOwner(): DecideAnalysisOwner | null {
    return null
  }

  /** Id of the issue or automation run this facet serves; the facet name by default. */
  protected runObjectId() {
    return this.name
  }

  /** Run identity copied into AI SDK 7 runtimeContext via thinkTurnTelemetry. */
  protected telemetryMetadata(runId: string): Record<string, string> {
    return { agentClass: this.runConfig().agentClass, runId }
  }

  private readonly retiredModel = createRetiredModelTracker()

  getModel(): LanguageModel {
    return createAgentModel({
      ai: this.env.AI,
      env: this.env,
      gatewayId: this.env.AI_GATEWAY_ID,
    })
  }

  override async configureSession(session: Session) {
    const instructions = this.runInstructionsContext()
    return configureThinkCompaction(
      session,
      this.getModel(),
      resolveAgentModelProfile(this.env),
    )
      .withContext('foundation', {
        description:
          'Base Garden operating contract. Later context refines this but does not override it.',
        provider: {
          get: async () => assembleFoundationPrompt(),
        },
      })
      .withContext(instructions.key, {
        description: instructions.description,
        provider: { get: instructions.get },
      })
      .withCachedPrompt()
  }

  override getSkills() {
    return loadRuntimeSkillSources(
      {
        bucket: this.env.FILES,
        databaseUrl: this.env.HYPERDRIVE.connectionString,
      },
      { kind: this.runConfig().kind, id: this.runObjectId() },
    )
  }

  override async beforeTurn(ctx: TurnContext): Promise<TurnConfig | void> {
    const config = this.runConfig()
    const bodyRunId = ctx.body?.run_id
    const runId =
      this.currentRunId ??
      (typeof bodyRunId === 'string' && bodyRunId.trim()
        ? bodyRunId.trim()
        : null)
    if (!runId) {
      throw this.runError({
        code: 'invalid_state',
        message: `${config.agentClass}.beforeTurn missing run_id.`,
      })
    }

    const loadedResult = await this.loadTurnContext(runId)
    if (loadedResult.isErr())
      throw await this.errorForOutput(runId, loadedResult.error)

    const guardResult = await this.applyRunBoundaryGuards(loadedResult.value)
    if (guardResult.isErr())
      throw await this.errorForOutput(runId, guardResult.error)
    if (guardResult.value.kind !== 'continue') {
      throw new RunTurnStopped(this.turnStoppedName(), guardResult.value.kind)
    }
    const priorUsage = guardResult.value.usage

    const prepareResult = await this.prepareRun(loadedResult.value, false)
    if (prepareResult.isErr())
      throw await this.errorForOutput(runId, prepareResult.error)

    this.currentRunId = runId
    this.currentPermissions = loadedResult.value.permissions
    const teamPolicyResult = await this.loadActingUserTeamPolicy()
    if (teamPolicyResult.isErr()) throw teamPolicyResult.error
    this.currentTeamPolicy = teamPolicyResult.value
    this.activateRun(loadedResult.value)
    this.startTurnState(runId, loadedResult.value)
    this.aggUsage = priorUsage
    this.stoppedByTokenBudget = false
    this.stoppedByOutputCap = false
    this.aiObservation.startTurn(
      this.observationIdentity(loadedResult.value, runId),
      ctx,
    )
    config.logger.info(
      `${config.kind}_run.turn.started`,
      this.runLogFields() ?? undefined,
    )
    await this.onTurnStarted(runId)

    const mcpController = await this.prepareMcpForTurn(`${config.kind}-turn`)
    const observedChangesResult = mcpController.captureObservedMcpToolChanges()
    if (observedChangesResult.isErr()) {
      this.logRunWarning('mcp_tool_changes_capture_failed', {
        runId,
        ...errorFields(observedChangesResult.error),
      })
    }

    const stableMcpTools = mcpController.wrapGetAITools(
      this.mcp.getAITools.bind(this.mcp),
      undefined,
      {
        shouldAutoApprove: ({ riskClass }) =>
          this.shouldAutoApproveRiskClass(riskClass),
      },
    )

    const brainIdentity = await this.brainInjectionIdentity(loadedResult.value)
    const brainContext = brainIdentity
      ? (
          await Result.tryPromise({
            try: () =>
              loadBrainInjection({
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
                workspaceId: brainIdentity.workspaceId,
                viewer: {
                  teamIds: new Set(brainIdentity.teamIds),
                  userId: brainIdentity.userId,
                },
                query: latestUserText(ctx.messages),
                log: (event) =>
                  console.info('[brain-injection]', {
                    ...event,
                    surface: `${config.kind}_run`,
                  }),
              }),
            catch: (cause) =>
              cause instanceof Error ? cause.message : String(cause),
          })
        ).match({
          ok: (injection) => injection.text,
          err: (error) => {
            this.logRunWarning('brain_injection_failed', {
              runId,
              message: String(error),
            })
            return ''
          },
        })
      : ''

    return {
      model: createAgentModel({
        ai: this.env.AI,
        env: this.env,
        gatewayId: this.env.AI_GATEWAY_ID,
        onModelRetired: this.retiredModel.observeTurn(runId),
        tracing: this.aiObservation.modelTracing(),
      }),
      experimental_telemetry: thinkTurnTelemetry({
        functionId: `garden.${config.kind}-run.turn`,
        metadata: this.telemetryMetadata(runId),
      }),
      maxRetries: THINK_TURN_MAX_RETRIES,
      maxSteps: this.maxSteps,
      maxOutputTokens: resolveAgentModelProfile(this.env).maxOutputTokens,
      sendReasoning: true,
      stopWhen: this.turnStopWhen(priorUsage?.total_tokens ?? 0),
      system: `${ctx.system}\n\n${[loadedResult.value.contextBlock, brainContext].filter((part) => part.trim() !== '').join('\n\n')}`,
      tools: stableMcpTools,
      activeTools: mcpController
        .activeToolKeysWithoutRawMcp({
          assembledTools: ctx.tools,
          stableMcpTools,
        })
        .filter((key) => isTeamToolAllowed(this.currentTeamPolicy, key)),
    } satisfies TurnConfig
  }

  /**
   * Wakes the owning RunWorkflow when Think records a terminal submission.
   * This is the event-driven bridge that replaces DO-local waiters/timeouts
   * while keeping Think as the durable turn ledger.
   */
  override async onSubmissionStatus(submission: ThinkSubmissionInspection) {
    if (!isTerminalSubmissionStatus(submission.status)) return
    const runId =
      typeof submission.metadata?.runId === 'string'
        ? submission.metadata.runId
        : null
    if (!runId) return

    const failure = submission.error
      ? await this.failureReasonForOutput(runId, submission.error)
      : null
    if (failure?.diagnostic) {
      this.logRunWarning('turn_failed', {
        runId,
        cause: failure.cause,
        diagnostic: failure.diagnostic,
      })
    }
    const payload: RunWorkflowTurnCompleteEvent = {
      submissionId: submission.submissionId,
      status: submission.status,
      ...(failure ? { failure: toPublicRunFailure(failure) } : {}),
    }
    // RunWorkflow also reconciles from Think's submission state when this
    // event never arrives, so a delivery that still fails after these retries
    // delays the run rather than stranding it.
    const sendResult = await Result.tryPromise(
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
    if (sendResult.isErr()) {
      this.logRunWarning('workflow_notify_failed', {
        runId,
        submissionId: submission.submissionId,
        ...errorFields(sendResult.error),
      })
    }
  }

  override async onStepFinish(ctx: StepContext) {
    this.aiObservation.stepFinished(ctx)
    const runId = this.currentRunId
    if (!runId) return
    if (isOutputCapFinishReason(ctx.finishReason)) {
      this.stoppedByOutputCap = true
    }

    const nextUsage = addStepUsage(this.aggUsage, ctx)
    this.aggUsage = nextUsage

    await this.onRunStepFinished(runId, ctx, nextUsage)

    const persistResult = await this.persistUsage(runId, nextUsage)
    if (persistResult.isErr()) {
      this.logRunWarning('usage_persist_failed', {
        runId,
        ...errorFields(persistResult.error),
      })
    }
  }

  override async onChatResponse(result: ChatResponseResult) {
    const runId = this.currentRunId
    if (!runId) return

    const config = this.runConfig()
    const logFields = this.runLogFields()
    if (logFields) {
      config.logger.info(`${config.kind}_run.turn.finished`, {
        ...logFields,
        status: result.status,
      })
    }

    if (this.aggUsage) {
      const usageResult = await this.persistUsage(runId, this.aggUsage)
      if (usageResult.isErr()) {
        this.logRunWarning('usage_persist_failed', {
          runId,
          final: true,
          ...errorFields(usageResult.error),
        })
      }
    }

    if (result.status === 'aborted') {
      const cancelResult = await this.cancelRunIfRequested(runId)
      if (cancelResult.isErr()) {
        this.logRunWarning('cancel_failed', {
          runId,
          ...errorFields(cancelResult.error),
        })
      } else if (!cancelResult.value) {
        const failedResult = await this.closeFailedRun(runId, 'turn_aborted')
        if (failedResult.isErr()) {
          this.logRunWarning('close_failed', {
            runId,
            reason: 'turn_aborted',
            ...errorFields(failedResult.error),
          })
        }
      }
    } else if (result.status === 'error') {
      const failedResult = await this.closeFailedRun(
        runId,
        result.error ?? 'chat_error',
      )
      if (failedResult.isErr()) {
        this.logRunWarning('close_failed', {
          runId,
          reason: 'turn_error',
          ...errorFields(failedResult.error),
        })
      }
    } else if (this.stoppedByTokenBudget) {
      const failedResult = await this.closeFailedRun(
        runId,
        RUN_TOKEN_BUDGET_EXCEEDED,
      )
      if (failedResult.isErr()) {
        this.logRunWarning('close_failed', {
          runId,
          reason: RUN_TOKEN_BUDGET_EXCEEDED,
          ...errorFields(failedResult.error),
        })
      }
    } else if (this.stoppedByOutputCap) {
      const failedResult = await this.closeFailedRun(
        runId,
        RUN_OUTPUT_CAP_REACHED,
      )
      if (failedResult.isErr()) {
        this.logRunWarning('close_failed', {
          runId,
          reason: RUN_OUTPUT_CAP_REACHED,
          ...errorFields(failedResult.error),
        })
      }
    } else {
      await this.finishSettledTurn(runId, result)
    }

    const observationAuthority = await this.authorizeFinalObservation(runId)
    if (observationAuthority.isOk()) this.aiObservation.finishTurn(result)
    else this.aiObservation.discardTurn()
    this.clearTurnState()
  }

  /**
   * Submits one idempotent Think turn for RunWorkflow and returns as soon as the
   * SDK ledger accepts it. The previous implementation waited inside the DO
   * with an arbitrary timer; Workflow now does the durable wait via the terminal
   * submission event emitted from `onSubmissionStatus`.
   *
   * This and `completeWorkflowTurn` are Workflow RPC targets, so failures are
   * thrown (the Workflow step must reject to retry) — always as the run's
   * tagged error, keeping its code and cause.
   *
   * With `historyUnverified: 'report'`, a start refused because retained
   * history cannot be verified returns `history_unverified` and leaves the run
   * open, so the caller can start it on a fresh context. With `'fail'`, that
   * refusal fails the run with its fixed reason.
   */
  async executeWorkflowTurn(
    mode: RunTurnMode,
    input: TInput,
    historyUnverified: 'fail' | 'report' = 'fail',
  ): Promise<RunFacetTurnStartResult> {
    const entry = await this.verifyRunEntry(input.runId)
    if (entry.isErr()) throw entry.error

    const table = this.runTable()
    const [runRow] = await this.getDb()
      .select({
        cancelRequestedAt: table.cancelRequestedAt,
        status: table.status,
      })
      .from(table)
      .where(eq(table.id, input.runId))
      .limit(1)

    if (runRow?.cancelRequestedAt) {
      const cancelResult = await this.finishCancelledRun(
        input.runId,
        'cancelled',
      )
      if (cancelResult.isErr()) {
        await this.closeFailedRun(input.runId, cancelResult.error.message)
        throw await this.errorForOutput(input.runId, cancelResult.error)
      }
      return { kind: 'run_status', status: 'cancelled' }
    }

    let approvalNote: string | null = null
    if (mode === 'resume' && runRow?.status === 'waiting_for_approval') {
      const settled = await this.settleApprovalWait(input.runId)
      if (settled.isErr()) {
        await this.closeFailedRun(input.runId, settled.error.message)
        throw await this.errorForOutput(input.runId, settled.error)
      }
      if (settled.value.kind === 'stop')
        return { kind: 'run_status', status: settled.value.status }
      approvalNote = settled.value.note
    }

    const driveResult = await this.driveTurn(mode, input, approvalNote)
    if (
      driveResult.isErr() &&
      driveResult.error.code === 'history_unverified' &&
      mode === 'start' &&
      historyUnverified === 'report'
    )
      return { kind: 'history_unverified' }
    if (driveResult.isErr()) {
      await this.closeFailedRun(input.runId, driveResult.error.message)
      throw await this.errorForOutput(input.runId, driveResult.error)
    }
    if (driveResult.value.kind === 'stopped') {
      const statusResult = await this.readRunStatus(input.runId)
      if (statusResult.isErr()) {
        await this.closeFailedRun(input.runId, statusResult.error.message)
        throw await this.errorForOutput(input.runId, statusResult.error)
      }
      return { kind: 'run_status', status: statusResult.value }
    }

    return {
      kind: 'submitted',
      submissionId: driveResult.value.submissionId,
      submissionStatus: driveResult.value.status,
    }
  }

  /**
   * Converts a terminal Think submission into Garden's product run status after
   * Workflow receives the durable event. This preserves Garden's cancellation,
   * skipped-turn, and failure bookkeeping without making the DO own the wait.
   */
  async completeWorkflowTurn(input: {
    runId: string
    submissionId: string
  }): Promise<{
    status: string
    workspaceId: string | null
    ownerUserId: string | null
    summary: string
    waitingOn?: RunWorkflowWait
  }> {
    const entry = await this.verifyRunEntry(input.runId)
    if (entry.isErr()) throw entry.error

    const kind = this.runConfig().kind
    const inspectionResult = await Result.tryPromise({
      try: async () => await this.inspectSubmission(input.submissionId),
      catch: (cause) => cause,
    })
    if (inspectionResult.isErr()) {
      const reason = await this.failureReasonForOutput(
        input.runId,
        String(inspectionResult.error),
      )
      await this.forceCloseFailed(input.runId, reason)
      throw this.runtimeFailure(reason.cause)
    }

    const inspection = inspectionResult.value
    if (!inspection) {
      const message = `Submitted ${kind} turn ${input.submissionId} was not found.`
      await this.closeFailedRun(input.runId, message)
      throw this.runError({ code: 'not_found', message })
    }
    if (!isTerminalSubmissionStatus(inspection.status)) {
      throw this.runError({
        code: 'invalid_state',
        message: `Submitted ${kind} turn ${input.submissionId} is still ${inspection.status}.`,
      })
    }

    if (inspection.status === 'error') {
      const failedResult = await this.closeFailedRun(
        input.runId,
        inspection.error ?? `Submitted ${kind} turn failed.`,
      )
      if (failedResult.isErr())
        throw await this.errorForOutput(input.runId, failedResult.error)
      this.clearTurnState()
    }
    if (inspection.status === 'aborted') {
      const cancelResult = await this.cancelRunIfRequested(input.runId)
      if (cancelResult.isErr()) {
        await this.closeFailedRun(input.runId, cancelResult.error.message)
        throw await this.errorForOutput(input.runId, cancelResult.error)
      }
      if (!cancelResult.value) {
        const failedResult = await this.closeFailedRun(
          input.runId,
          'turn_aborted',
        )
        if (failedResult.isErr())
          throw await this.errorForOutput(input.runId, failedResult.error)
      }
      this.clearTurnState()
    }
    if (inspection.status === 'skipped') {
      const failedResult = await this.closeFailedRun(
        input.runId,
        'turn_skipped',
      )
      if (failedResult.isErr())
        throw await this.errorForOutput(input.runId, failedResult.error)
      this.clearTurnState()
    }

    if (inspection.status === 'completed') {
      const held = await this.holdForPendingApproval(input.runId)
      if (held.isErr()) {
        await this.closeFailedRun(input.runId, held.error.message)
        throw await this.errorForOutput(input.runId, held.error)
      }
    }

    const statusResult = await this.readRunStatus(input.runId)
    if (statusResult.isErr()) {
      await this.closeFailedRun(input.runId, statusResult.error.message)
      throw await this.errorForOutput(input.runId, statusResult.error)
    }
    const waitingOn = await this.readWorkflowWait(
      input.runId,
      statusResult.value,
    )
    const status = await this.closeUnresolvedSettledTurn({
      runId: input.runId,
      submissionStatus: inspection.status,
      runStatus: statusResult.value,
      waiting: waitingOn !== null,
    })
    const turnSummary = await this.readWorkflowTurnSummary(input.runId)
    return {
      status,
      workspaceId: turnSummary.workspaceId,
      ownerUserId: turnSummary.ownerUserId,
      summary: turnSummary.summary,
      ...(waitingOn === null ? {} : { waitingOn }),
    }
  }

  /**
   * Fails a run whose Think turn completed without settling it, and returns
   * the run status the Workflow should act on. Before, `completeWorkflowTurn`
   * returned the still-live `running` status and the Workflow completed,
   * stranding the run row (FLO-150). The policy lives in
   * `unresolvedSettledTurnReason`; `forceCloseFailed` writes the failed row
   * and its `issue_run:failed` / automation failure event.
   */
  private async closeUnresolvedSettledTurn(input: {
    runId: string
    submissionStatus: string
    runStatus: string
    waiting: boolean
  }) {
    const reason = unresolvedSettledTurnReason(input)
    if (reason === null) return input.runStatus

    this.logRunWarning('turn_ended_without_resolution', {
      runId: input.runId,
      runStatus: input.runStatus,
    })
    const failedResult = await this.forceCloseFailed(
      input.runId,
      runFailure('turn_ended_without_resolution'),
    )
    if (failedResult.isErr()) throw failedResult.error
    this.clearTurnState()

    const statusResult = await this.readRunStatus(input.runId)
    if (statusResult.isErr()) throw statusResult.error
    return statusResult.value
  }

  /**
   * Workflow RPC used when the turn-complete event has not arrived: reports
   * the submission's current Think status (null when Think has no record) so
   * Workflow can continue without the event once the turn is terminal.
   */
  async readWorkflowTurnStatus(input: {
    submissionId: string
  }): Promise<{ status: string | null }> {
    const inspectionResult = await Result.tryPromise({
      try: async () => await this.inspectSubmission(input.submissionId),
      catch: (cause) => cause,
    })
    if (inspectionResult.isErr()) {
      throw this.runtimeFailure('Cannot inspect submitted run status.')
    }
    return { status: inspectionResult.value?.status ?? null }
  }

  /**
   * Workflow RPC that closes a run whose turn never settled, so the run is
   * failed with a reason rather than left in progress.
   */
  async failWorkflowTurn(input: {
    runId: string
    failure: RunFailure
  }): Promise<{ status: string }> {
    const entry = await this.verifyRunEntry(input.runId)
    if (entry.isErr()) throw entry.error

    const failedResult = await this.forceCloseFailed(input.runId, input.failure)
    if (failedResult.isErr())
      throw await this.errorForOutput(input.runId, failedResult.error)
    this.clearTurnState()

    const statusResult = await this.readRunStatus(input.runId)
    if (statusResult.isErr())
      throw await this.errorForOutput(input.runId, statusResult.error)
    return { status: statusResult.value }
  }

  async requestCancel(input: { runId: string }): Promise<void> {
    const entry = await this.verifyRunEntry(input.runId)
    if (entry.isErr()) throw entry.error

    const cancelResult = await this.setCancelRequested(input.runId, 'cancelled')
    if (cancelResult.isErr()) {
      this.logRunWarning('cancel_request_failed', {
        runId: input.runId,
        ...errorFields(cancelResult.error),
      })
    }
    await this.cancelRunSubmissions(input.runId, 'cancelled')
    this.abortAllRequests()
  }

  /**
   * Cancels accepted-but-not-terminal Think submissions for this run. SDK
   * durable submissions can sit pending before inference starts; aborting only
   * active requests would let those turns wake later after Garden already
   * recorded cancellation.
   */
  private async cancelRunSubmissions(runId: string, reason: string) {
    const submissionsResult = await Result.tryPromise({
      try: async () =>
        await this.listSubmissions({ status: ['pending', 'running'] }),
      catch: (cause) => cause,
    })
    if (submissionsResult.isErr()) {
      this.logRunWarning('submissions_list_failed', {
        runId,
        ...errorFields(submissionsResult.error),
      })
      return
    }

    const cancelResult = await Result.tryPromise({
      try: async () =>
        await Promise.all(
          submissionsResult.value
            .filter((submission) => submission.metadata?.runId === runId)
            .map((submission) =>
              this.cancelSubmission(submission.submissionId, reason),
            ),
        ),
      catch: (cause) => cause,
    })
    if (cancelResult.isErr()) {
      this.logRunWarning('submissions_cancel_failed', {
        runId,
        ...errorFields(cancelResult.error),
      })
    }
  }

  private async driveTurn(
    mode: RunTurnMode,
    input: TInput,
    approvalNote: string | null,
  ): Promise<ResultValue<DriveTurnResult, RunSubAgentError>> {
    const loadedResult = await this.loadTurnContext(input.runId)
    if (loadedResult.isErr()) return Result.err(loadedResult.error)

    const boundaryResult = await this.applyRunBoundaryGuards(loadedResult.value)
    if (boundaryResult.isErr()) return Result.err(boundaryResult.error)
    if (boundaryResult.value.kind !== 'continue') {
      return Result.ok({ kind: 'stopped' })
    }

    const prepareResult = await this.prepareRun(loadedResult.value, true)
    if (prepareResult.isErr()) return Result.err(prepareResult.error)

    const statusResult =
      mode === 'start'
        ? await this.markRunStarted(loadedResult.value)
        : await this.markRunResumed(loadedResult.value)
    if (statusResult.isErr()) return Result.err(statusResult.error)

    this.currentRunId = input.runId
    this.currentPermissions = loadedResult.value.permissions
    this.activateRun(loadedResult.value)

    const promptResult = await this.buildTurnPrompt(mode, input, approvalNote)
    if (promptResult.isErr()) return Result.err(promptResult.error)

    const submissionId = `${this.runConfig().kind}-run:${input.runId}:${input.turn}:${mode}`
    const message: UIMessage = {
      id: `${submissionId}:user`,
      role: 'user',
      parts: [{ type: 'text', text: promptResult.value }],
    }

    return await this.submitWorkflowTurn({
      submissionId,
      message,
      metadata: this.turnMetadata(mode, input),
    })
  }

  /**
   * Submits a durable Think turn and returns immediately to the Workflow.
   * Waiting now lives in `Workflow.waitForEvent()` and completion is reported
   * from `onSubmissionStatus`, so long-running turns are no longer constrained
   * by a DO-local timer or in-memory callback map. References: Cloudflare Think
   * durable submissions and Cloudflare Workflow event docs.
   */
  private async submitWorkflowTurn(args: {
    submissionId: string
    message: UIMessage
    metadata: Record<string, unknown>
  }): Promise<ResultValue<DriveTurnResult, RunSubAgentError>> {
    const submitResult = await Result.tryPromise({
      try: async () =>
        await this.submitMessages([args.message], {
          submissionId: args.submissionId,
          idempotencyKey: args.submissionId,
          metadata: args.metadata,
        }),
      catch: (cause) => cause,
    })
    if (submitResult.isErr()) {
      if (submitResult.error instanceof RunTurnStopped) {
        return Result.ok({ kind: 'stopped' })
      }
      return Result.err(this.runtimeFailure(submitResult.error))
    }

    return Result.ok({
      kind: 'submitted',
      submissionId: submitResult.value.submissionId,
      status: submitResult.value.status,
    })
  }

  /** Raw SDK errors can contain retained context; check before failure records or RPCs. */
  private async failureReasonForOutput(runId: string, reason: string) {
    if (isHistoryUnverifiedMessage(reason)) {
      return { ...runFailure('unknown'), diagnostic: reason }
    }
    const authority = await this.authorizeFinalObservation(runId)
    if (authority.isOk()) {
      return classifyRuntimeFailure({
        error: reason,
        turnFlags: {
          modelRetired: this.retiredModel.wasRetired(runId, reason),
        },
      })
    }
    this.aiObservation.discardTurn()
    return runFailure('brain_output_authority_denied')
  }

  private async errorForOutput(runId: string, error: RunSubAgentError) {
    if (isHistoryUnverifiedMessage(error.message)) {
      return { ...runFailure('unknown'), diagnostic: error.message }
    }
    const authority = await this.authorizeFinalObservation(runId)
    if (authority.isOk()) return error
    this.aiObservation.discardTurn()
    return this.runError({
      code: 'runtime_failed',
      message: 'brain_output_authority_denied',
    })
  }

  private async closeFailedRun(
    runId: string,
    reason: string,
    loaded?: TLoaded,
  ) {
    return this.forceCloseFailed(
      runId,
      await this.failureReasonForOutput(runId, reason),
      loaded,
    )
  }

  /** Logs `<kind>_run.<event>` at warn level through the run's logger. */
  protected logRunWarning(event: string, fields: GardenLogFields) {
    const config = this.runConfig()
    config.logger.warn(`${config.kind}_run.${event}`, fields)
  }

  protected runtimeFailure(cause: unknown) {
    return this.runError({
      code: 'runtime_failed',
      message: errorMessage(cause),
      cause,
    })
  }

  protected dbError(operation: string, cause: unknown) {
    return this.runError({
      code: 'database_failed',
      message: operationFailedMessage(operation, cause),
      cause,
    })
  }

  /** `IssueRunTurnStopped` / `AutomationRunTurnStopped`, as before. */
  private turnStoppedName() {
    return `${this.runConfig().agentClass.replace(/SubAgent$/, '')}TurnStopped`
  }

  /**
   * Resolves the run facet's Drizzle client through Hyperdrive's pooled
   * connection string. Previously called `drizzle(this.env.DATABASE_URL)` from
   * the neon-serverless driver, opening a fresh direct-to-Neon WebSocket pool
   * per call that bypassed Hyperdrive, never closed, and defeated Neon
   * autosuspend. `getPooledDb` memoizes one node-postgres pool per connection
   * string per isolate so Hyperdrive owns origin pooling.
   */
  protected getDb() {
    return getPooledDb(this.env.HYPERDRIVE.connectionString)
  }

  protected getAgentSandbox() {
    const sandboxId = agentSandboxId({
      selfPath: this.selfPath,
      parentPath: this.parentPath,
      name: this.name,
    })
    return getSandbox(this.env.Sandbox, sandboxId, {
      normalizeId: true,
      sleepAfter: '5m',
      transport: 'rpc',
    })
  }

  /**
   * Loads the Team policies of the run's acting user, the same identity that
   * drives connector bindings. Read per turn, never cached, so a saved policy
   * applies from the next turn.
   */
  private async loadActingUserTeamPolicy(): Promise<
    ResultValue<EffectiveTeamAgentPolicy, RunSubAgentError>
  > {
    const identityResult = await this.resolveMcpIdentity()
    if (identityResult.isErr()) {
      return Result.err(
        this.runError({
          code: 'runtime_failed',
          message: identityResult.error.message,
        }),
      )
    }
    return Result.tryPromise({
      try: () =>
        loadTeamAgentPolicyForUser(
          getPooledDb(this.env.HYPERDRIVE.connectionString),
          {
            workspaceId: identityResult.value.workspaceId,
            userId: identityResult.value.userId,
          },
        ),
      catch: (cause) =>
        this.runError({
          code: 'runtime_failed',
          message:
            cause instanceof Error
              ? cause.message
              : 'Failed to load Team agent policy',
        }),
    })
  }

  /**
   * Applies the agent's tool permissions and the acting user's Team policies
   * to a runtime tool call. Executor calls are also checked against the
   * connectors their code names, which only the input reveals.
   */
  protected assertToolAllowed(
    runtimeToolName: string,
    input?: unknown,
  ): ResultValue<void, RunSubAgentError> {
    const permissionDecision = evaluateRuntimeToolPermission(
      this.currentPermissions,
      this.currentTeamPolicy,
      runtimeToolName,
    )
    const decision =
      permissionDecision.allowed && input !== undefined
        ? evaluateExecutorCallTeamPolicy(this.currentTeamPolicy, input)
        : permissionDecision
    if (decision.allowed) return Result.ok()
    return Result.err(
      this.runError({
        code: 'runtime_failed',
        message: decision.reason,
      }),
    )
  }

  private shouldAutoApproveRiskClass(riskClass: string) {
    const permissions = this.currentPermissions
    if (!permissions) return false
    if (riskClass !== 'send_external' && riskClass !== 'destructive') {
      return false
    }
    return permissions.approval_overrides[riskClass] === 'auto'
  }

  protected async readRunStatus(
    runId: string,
  ): Promise<ResultValue<string, RunSubAgentError>> {
    const table = this.runTable()
    const result = await Result.tryPromise({
      try: async () => {
        const [row] = await this.getDb()
          .select({ status: table.status })
          .from(table)
          .where(eq(table.id, runId))
          .limit(1)
        return row?.status ?? 'unknown'
      },
      catch: (cause) =>
        this.dbError(`load ${this.runConfig().kind} run status`, cause),
    })
    if (result.isErr()) return Result.err(result.error)
    return Result.ok(result.value)
  }

  /**
   * Stops a turn before it starts when the run is no longer live, was asked to
   * cancel, or has outlived the agent's run timeout.
   */
  private async applyRunBoundaryGuards(
    loaded: TLoaded,
  ): Promise<ResultValue<BoundaryGuardResult, RunSubAgentError>> {
    if (!this.isActiveRunStatus(loaded.run.status)) {
      return Result.ok({ kind: 'cancelled' })
    }

    if (loaded.run.cancelRequestedAt) {
      const cancelResult = await this.finishCancelledRun(
        loaded.run.id,
        'cancelled',
        loaded,
      )
      if (cancelResult.isErr()) return Result.err(cancelResult.error)
      return Result.ok({ kind: 'cancelled' })
    }

    const timeoutSec = await this.loadRunTimeoutSec(loaded.run.agentId)
    if (timeoutSec.isErr()) return Result.err(timeoutSec.error)
    const pausedMs = await this.loadPausedMs(loaded)
    if (pausedMs.isErr()) return Result.err(pausedMs.error)
    if (
      runExceededTimeout({
        startedAt: loaded.run.startedAt ?? loaded.run.createdAt,
        timeoutSec: timeoutSec.value,
        pausedMs: pausedMs.value,
        now: new Date(),
      })
    ) {
      const cancelResult = await this.setCancelRequested(
        loaded.run.id,
        'timeout',
      )
      if (cancelResult.isErr()) return Result.err(cancelResult.error)
      const failedResult = await this.closeFailedRun(
        loaded.run.id,
        'timeout',
        loaded,
      )
      if (failedResult.isErr()) return Result.err(failedResult.error)
      return Result.ok({ kind: 'timeout' })
    }

    const usage = await this.loadRunUsage(loaded.run.id)
    if (usage.isErr()) return Result.err(usage.error)
    if (usage.value && runTokenBudgetReached(usage.value.total_tokens)) {
      const failedResult = await this.closeFailedRun(
        loaded.run.id,
        RUN_TOKEN_BUDGET_EXCEEDED,
        loaded,
      )
      if (failedResult.isErr()) return Result.err(failedResult.error)
      return Result.ok({ kind: RUN_TOKEN_BUDGET_EXCEEDED })
    }

    return Result.ok({ kind: 'continue', usage: usage.value })
  }

  /**
   * The run's terminal-tool stop conditions, then the run token budget. The
   * budget is checked last so a step that both calls a terminal tool and
   * crosses the budget settles normally instead of failing.
   */
  private turnStopWhen(
    priorTurnTokens: number,
  ): NonNullable<TurnConfig['stopWhen']> {
    const terminal = [this.turnStopConditions()].flat()
    const budget = runTokenBudgetStopCondition({ priorTurnTokens })
    return async (options) => {
      const results = await Promise.all(terminal.map((c) => c(options)))
      if (results.some(Boolean)) return true
      if (!(await budget(options))) return false
      this.stoppedByTokenBudget = true
      return true
    }
  }

  /** Usage the run has already spent, summed across its earlier turns. */
  private async loadRunUsage(
    runId: string,
  ): Promise<ResultValue<RunUsageSnapshot | null, RunSubAgentError>> {
    const table = this.runTable()
    const result = await Result.tryPromise({
      try: async () =>
        await this.getDb()
          .select({ usageJson: table.usageJson })
          .from(table)
          .where(eq(table.id, runId))
          .limit(1),
      catch: (cause) =>
        this.dbError(`load ${this.runConfig().kind} run usage`, cause),
    })
    return result.andThen((rows) =>
      parsePersistedRunUsage(rows[0]?.usageJson).mapError((cause) =>
        this.dbError(`parse ${this.runConfig().kind} run usage`, cause),
      ),
    )
  }

  private async loadRunTimeoutSec(
    agentId: string,
  ): Promise<ResultValue<number, RunSubAgentError>> {
    const result = await Result.tryPromise({
      try: async () => {
        const [agent] = await this.getDb()
          .select({ runTimeoutSec: schema.agent.runTimeoutSec })
          .from(schema.agent)
          .where(eq(schema.agent.id, agentId))
          .limit(1)
        return Math.max(
          agent?.runTimeoutSec ?? DEFAULT_RUN_TIMEOUT_SEC,
          DEFAULT_RUN_TIMEOUT_SEC,
        )
      },
      catch: (cause) =>
        this.dbError(`load ${this.runConfig().kind} run timeout`, cause),
    })
    if (result.isErr()) return Result.err(result.error)
    return Result.ok(result.value)
  }

  private async persistUsage(
    runId: string,
    usage: RunUsageSnapshot,
  ): Promise<ResultValue<void, RunSubAgentError>> {
    const table = this.runTable()
    const normalizedUsage = normalizeRunUsage(usage)
    const result = await Result.tryPromise({
      try: async () => {
        await this.getDb()
          .update(table)
          .set({ usageJson: normalizedUsage, updatedAt: new Date() })
          .where(eq(table.id, runId))
      },
      catch: (cause) =>
        this.dbError(`persist ${this.runConfig().kind} run usage`, cause),
    })
    if (result.isErr()) return Result.err(result.error)
    return Result.ok()
  }

  /** Cancels the run if cancellation was requested; returns whether it did. */
  private async cancelRunIfRequested(
    runId: string,
  ): Promise<ResultValue<boolean, RunSubAgentError>> {
    const table = this.runTable()
    const [run] = await this.getDb()
      .select({ cancelRequestedAt: table.cancelRequestedAt })
      .from(table)
      .where(eq(table.id, runId))
      .limit(1)
    if (!run?.cancelRequestedAt) return Result.ok(false)
    const cancelResult = await this.finishCancelledRun(runId, 'cancelled')
    if (cancelResult.isErr()) return Result.err(cancelResult.error)
    return Result.ok(true)
  }

  protected clearTurnState() {
    this.currentRunId = null
    this.currentPermissions = null
    this.aggUsage = null
    this.stoppedByTokenBudget = false
    this.stoppedByOutputCap = false
  }

  /**
   * One controller and preparer per run. A facet hosts successive runs, and
   * the preparer skips its refresh while warm, so sharing them across runs
   * would hand a new run the previous run's connector accounts.
   */
  private mcpConnectionPreparer() {
    const runId = this.currentRunId
    if (this.mcpRuntime?.runId === runId) return this.mcpRuntime.preparer

    const controller = this.createMcpController()
    const preparer = new RuntimeMcpConnectionPreparer({
      getController: () => controller,
      fullSyncIntervalMs: mcpRuntimeConfig.connectorFullSyncIntervalMs,
      waitForConnections: async (timeoutMs) =>
        await this.mcp.waitForConnections({ timeout: timeoutMs }),
      getServerStates: () =>
        this.getMcpServers().servers as RuntimeMcpServerStates,
      connectionWaitTimeoutMs: mcpRuntimeConfig.connectionWaitTimeoutMs,
      logger: this.runConfig().logger,
      readinessPolicy: 'required',
    })
    this.mcpRuntime = { runId, preparer }
    return preparer
  }

  private async prepareMcpForTurn(reason: string) {
    return await this.mcpConnectionPreparer().ensureForTurn(reason)
  }

  private createMcpController() {
    return new RuntimeMcpController({
      name: this.name,
      env: this.env,
      ctx: this.ctx,
      mcp: this.mcp,
      getServerStates: () =>
        this.getMcpServers().servers as RuntimeMcpServerStates,
      addExecutorMcpServer: async ({ id, remoteName, props }) =>
        await this.addMcpServer(remoteName, this.env.EXECUTOR_MCP_SESSION, {
          id,
          props,
        }),
      removeMcpServer: this.removeMcpServer.bind(this),
      resolveRuntimeIdentity: async () => await this.resolveMcpIdentity(),
      decideAnalysisOwner: () => this.decideAnalysisOwner(),
    })
  }

  /** Loads MCP connections on demand for a tool that needs them mid-turn. */
  protected async ensureMcpConnectionsLoaded(reason: string) {
    return await this.mcpConnectionPreparer().ensureLoaded(reason)
  }
}
