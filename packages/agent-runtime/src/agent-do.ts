import { thinkTurnTelemetry } from './think-telemetry'
import {
  BrainRunAuthorityError,
  resolveBrainRuntimeAgentId,
} from './brain-run-authority'
// ─────────────────────────────────────────────────────────────────────────────
// Per-agent Durable Object + multi-agent data-driven personas
// ─────────────────────────────────────────────────────────────────────────────
// One `AgentDO` per agent runtime name. New agents use their UUID as that
// name; migrated chat agents can keep their saved `agent.host_name` so their
// Durable Object storage remains addressable. Inside, `ChatSubAgent` facets
// are keyed by threadId, `IssueRunSubAgent` facets by issueId plus this
// agent's context generation on the issue (`issueRunFacetName`), and
// `AutomationRunSubAgent` facets by automation run id. Ephemeral
// `BrainAuditSubAgent` facets are keyed by indexed item id and reclaimed after
// one programmatic turn. Per-agent personality (name, role, skills,
// instructions, runtimeConfig, permissions) comes from `agent` rows in
// Postgres.
//
// Future moves still to land:
//   - Workspace-level WS hoist: open one WS per host at WorkspaceLayout mount,
//     register agents/threads in zustand. Tabs consume from registry instead
//     of calling useAgent themselves.
//   - Org-shared agents (deferred): drop ownerUserId NOT NULL, add org_agent
//     join, host keyed by (workspaceId, null).
// ─────────────────────────────────────────────────────────────────────────────

import {
  type Session,
  Think,
  type ChatResponseResult,
  type MessageConcurrency,
  type PrepareStepContext,
  type StepContext,
  type ToolCallContext,
  type ToolCallResultContext,
  type TurnConfig,
  type TurnContext,
} from '@cloudflare/think'
import { Buffer } from 'node:buffer'
import { Agent, callable, type Connection } from 'agents'
import type { McpAgent } from 'agents/mcp'
import {
  type LanguageModel,
  type ModelMessage,
  type PrepareStepResult,
  type Tool,
  type ToolSet,
  type UIMessage,
} from 'ai'
import { Workspace } from '@cloudflare/computer'
import { Workspace as ShellWorkspace } from '@cloudflare/shell'
import { createAITools } from '@cloudflare/computer/tools/ai-sdk'
import { getSandbox, type Sandbox as SandboxDO } from '@cloudflare/sandbox'
import { getPooledDb } from '@garden/db/runtime'
import { and, asc, eq, or, sql } from 'drizzle-orm'
import { Result, TaggedError } from 'better-result'
import { Effect, Layer, ManagedRuntime, Option, Schema, Stream } from 'effect'
import { connectorRegistry } from '@garden/connectors'
import {
  executorCatalogSchema,
  type ExecutorCatalog,
} from '@garden/core/executor/catalog'
import {
  derivePermissions,
  type AgentPermissions,
} from '@garden/core/agents/permissions'
import type { RunFailure } from '@garden/core/runs/failure'
import { formatRunFailure, parseRunFailure } from '@garden/core/runs/failure'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import * as schema from '@garden/db/schema'
import {
  describeSandboxProbe,
  probeSandboxCommand,
  type SandboxExecResult,
} from './sandbox-debug'
import {
  type AgentModelEnv,
  createAgentModel,
  resolveAgentModelProfile,
} from './model'
import { AiObservation } from './ai-observation'
import {
  classifyGardenContextOverflow,
  configureThinkCompaction,
  createGardenContextOverflow,
} from './think-compaction'
import { loadRuntimeSkillAssignments, loadRuntimeSkillSources } from './skills'
import {
  PostgresAgentPromptCatalog,
  createPromptContextProviders,
} from './prompt'
import {
  EXECUTOR_TOOL_KEY_PREFIX,
  RuntimeMcpConnectionPreparer,
  RuntimeMcpController,
  type McpHost,
  type RuntimeMcpServerStates,
} from './runtime-mcp-controller'
import { latestUserText } from './brain-injection'
import { mcpRuntimeConfig } from './mcp-runtime-config'
import {
  extractExecutorToolFailure,
  extractExecutorToolRefsFromInput,
  type ExecutorToolFailure,
} from './executor-codemode'
import { redactSavedExecutorFailures } from './executor-failure-history'
import {
  renderIntegrationRouteDirective,
  isIntegrationToolAllowed,
  requestNeedsConnectedTools,
  selectIntegrationRoute,
  type IntegrationRouteDecision,
  type RouteAttachment,
} from './integration-router'
import {
  DECIDE_ANALYSIS_DELIVERY_INSTRUCTIONS,
  DECIDE_ANALYZE_TOOL_KEY,
  decideAnalysisDeliveryMessage,
  isDecideAnalysisDeliveryTurn,
  chatTurnActiveTools,
  stopAfterDecideAnalysisStarts,
} from './decide-analysis-chat'
import { createChatSubAgentTools } from './chat-sub-agent-tools'
import { gardenToolDenialMessage } from './tool-denial-reason'
import {
  evaluateExecutorCallTeamPolicy,
  isChatToolAllowed,
  isTeamToolAllowed,
} from './chat-permissions'
import {
  NO_TEAM_AGENT_POLICY,
  type EffectiveTeamAgentPolicy,
} from '@garden/core/teams/agent-policy'
import { loadTeamAgentPolicyForUser } from '@garden/core/teams/agent-policy-store'
import {
  getDocumentBytes,
  getDocumentVersionBytes,
  listDocumentVersions,
  registerUploadedDocument,
  type DocumentArtifactToolAuthority,
} from './documents/document-tools'
import {
  DocumentArtifactEvent,
  DocumentArtifactValidationError,
  DocumentOperation,
  toDocumentArtifactRpcError,
} from './documents/document-artifact-model'
import {
  DocumentArtifactEvents,
  documentArtifactOperationEvent,
  documentArtifactEventsLayer,
} from './documents/document-artifact-events'
import {
  DocumentArtifactEngine,
  documentArtifactEngineLayer,
} from './documents/document-artifact-engine'
import {
  DocumentArtifactProjection,
  documentArtifactProjectionLayer,
  documentMarkdownLayerForEnv,
} from './documents/document-artifact-projection'
import { makeDocumentArtifactDurableRepositoryLayer } from './documents/document-artifact-repository'
import { IssueRunSubAgent } from './issue-run-sub-agent'
import type { RunFacetTurnStartResult } from './run-sub-agent-base'
import {
  issueIdFromFacetName,
  issueRunFacetName,
  readIssueAgentContextGeneration,
  resetIssueAgentContext,
} from './issue-agent-context'
import { AutomationRunSubAgent } from './automation-run-sub-agent'
import { BrainAuditSubAgent } from './brain-audit-sub-agent'
import type { BrainAuditRunInput } from './brain-audit'
import {
  BrainAuditRunner,
  makeBrainAuditRunnerLayer,
} from './brain-audit-runner'
import { BrainWriteBackSubAgent } from './brain-write-back-sub-agent'
import { type BrainWriteBackRunInput } from './brain-write-back'
import {
  BrainWriteBackRunner,
  makeBrainWriteBackRunnerLayer,
} from './brain-write-back-runner'
import {
  RunWorkflowCreateError,
  type BrainWriteBackFailureReason,
  type BrainWriteBackFinishResult,
  type BrainWriteBackSubmitResult,
  type RunWorkflowBinding,
  type RunWorkflowParams,
  type RunWorkflowTurnCompletion,
  type RunWorkflowTurnStartResult,
} from './run-workflow'
import { logAgentSocketError } from './websocket-errors'
import { agentSandboxId, isTerminalSubmissionStatus } from './runtime-utils'

type AgentRuntimeEnv = Cloudflare.Env &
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

type AgentSessionStateItem = {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  lastMessage: string
  messageCount: number
}

type WorkspaceEntry = {
  path: string
  name: string
  type: string
  size: number
  mimeType: string
  updatedAt: number
}

type ToolGroup = 'workspace' | 'custom' | 'session' | 'extension' | 'mcp'

type ToolInventoryEntry = {
  key: string
  group: ToolGroup
  description: string | null
  hasExecute: boolean
  inputKeys: string[]
  /** Optional grouping hint (e.g. the extension that contributed it). */
  source: string | null
}

type ConnectorCapabilityToolEntry = {
  name: string
  description: string | null
  riskClass: string
  trustLevel: string | null
  requiredScopes: string[]
  source: 'synced' | 'registry'
  exposed: boolean
  runtimeKey: string | null
}

type ConnectorCapabilityEntry = {
  id: string
  label: string
  connected: boolean
  exposed: boolean
  status: string | null
  tools: ConnectorCapabilityToolEntry[]
}

type RpcMethodEntry = {
  name: string
  description: string | null
  streaming: boolean
}

type ExtensionEntry = {
  name: string
  version: string
  description: string | null
  tools: string[]
  contextLabels: string[]
}

type ContextBlockEntry = {
  label: string
  contentLength: number
  preview: string
  truncated: boolean
}

type SandboxProcessEntry = {
  id: string
  command: string
  status: string
  pid: number | null
  startTime: string | null
}

type DebugMetaPayload = {
  agentName: string
  requestedSessionId: string | null
  effectiveSessionId: string
  visibleSessionCount: number
  archivedSessionCount: number
  currentMessageCount: number
  currentPreview: string
  sessions: AgentSessionStateItem[]
}

function messageFromUnknown(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

const DUPLICATE_WORKFLOW_INSTANCE_PATTERNS = [
  'instance.already_exists',
  'already exists',
  'duplicate',
]

function isDuplicateWorkflowInstanceError(cause: unknown) {
  const message = messageFromUnknown(cause).toLowerCase()
  return DUPLICATE_WORKFLOW_INSTANCE_PATTERNS.some((pattern) =>
    message.includes(pattern),
  )
}

const SLASH_SKILL_TOKEN_PATTERN = /^\/([a-zA-Z0-9_-]+)$/

/**
 * Extracts text from AI SDK model messages so slash skill invocations can be
 * honored server-side, not just in the composer UI. The composer emits direct
 * `/<slug>` tokens; runtime maps them to attached SDK skill names and injects
 * their native `activate_skill` output before generation.
 */
function textFromModelContent(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content
    .flatMap((part) =>
      part && typeof part === 'object' && 'text' in part
        ? [String(part.text ?? '')]
        : [],
    )
    .join('\n')
}

function latestUserMessageText(messages: readonly ModelMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue

    return textFromModelContent(message.content)
  }

  return ''
}

/**
 * Finds explicit slash-selected skill tokens in the latest user message. The
 * web composer stores readable `/slug` tokens; runtime resolves those tokens to
 * attached SDK skill names before invoking Think's native `activate_skill` tool.
 */
function explicitSkillSlugsFromMessages(messages: readonly ModelMessage[]) {
  const text = latestUserMessageText(messages)
  const slugs = text
    .split(/\s+/)
    .flatMap((token) => SLASH_SKILL_TOKEN_PATTERN.exec(token)?.[1] ?? [])

  return Array.from(new Set(slugs))
}

type DebugWorkspacePayload = {
  rootEntries: WorkspaceEntry[]
  samplePaths: WorkspaceEntry[]
  stats: {
    fileCount: number
    directoryCount: number
    totalBytes: number
    r2FileCount: number
  } | null
  samplePathCount: number
}

type DebugSandboxPayload = {
  id: string
  containerPlacementId: string | null
  reachable: boolean
  pingMessage: string | null
  cwd: string | null
  workspaceListing: string
  currentDirectoryListing: string
  processes: SandboxProcessEntry[]
  processError: string | null
  availableCommands: string[] | null
  commandsError: string | null
}

type DebugToolsPayload = {
  registeredToolKeys: string[]
  inventory: ToolInventoryEntry[]
  connectorCapabilities: ConnectorCapabilityEntry[]
  rpcMethods: RpcMethodEntry[]
  extensions: ExtensionEntry[]
  counts: {
    workspace: number
    custom: number
    session: number
    extension: number
    mcp: number
    rpc: number
    total: number
  }
}

type DebugPromptPayload = {
  prompt: string
  lineCount: number
  charCount: number
  contextBlocks: ContextBlockEntry[]
}

type RuntimeOkPayload = { ok: true }
type RuntimePreparePayload = { ok: true } | { ok: false; error: string }
type ThreadDocumentUploadPayload = Awaited<
  ReturnType<typeof registerUploadedDocument>
>
type ThreadDocumentBytesPayload = Awaited<
  ReturnType<ChatSubAgent['readDocumentBytes']>
>
type ThreadDocumentVersionBytesPayload = Awaited<
  ReturnType<ChatSubAgent['readDocumentVersionBytes']>
>
type ThreadDocumentVersionsPayload = Awaited<
  ReturnType<ChatSubAgent['listDocumentVersions']>
>
type ThreadDocumentArtifactPayload = Awaited<
  ReturnType<ChatSubAgent['readDocumentArtifact']>
>
type ThreadDocumentArtifactOperationPayload = Awaited<
  ReturnType<ChatSubAgent['applyDocumentArtifactOperation']>
>
type ThreadDocumentArtifactSubscription = Awaited<
  ReturnType<ChatSubAgent['subscribeDocumentArtifact']>
>
const THINK_TURN_MAX_RETRIES = 1
const THINK_TURN_TELEMETRY_FUNCTION_ID = 'garden.workspace-agent.turn'
const CHAT_EXECUTOR_CATALOG_TTL_MS = 30_000
const agentRuntimeLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'agent-do',
})

/** Run statuses whose summary is worth writing into workspace memory. */
const ISSUE_WRITE_BACK_STATUSES = new Set(['succeeded', 'blocked'])
const AUTOMATION_WRITE_BACK_STATUSES = new Set(['completed'])
const documentArtifactEventJson = Schema.fromJsonString(DocumentArtifactEvent)
const documentArtifactEventEncoder = new TextEncoder()

/**
 * Extracts filenames and media types from the latest user message so the
 * integration router can use attachment shape (for example CSV) as routing
 * evidence even when the prose only says "analyze this".
 */
function latestUserAttachments(
  messages: readonly unknown[],
): RouteAttachment[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; content?: unknown }
    if (message?.role !== 'user' || !Array.isArray(message.content)) continue
    return message.content.flatMap((part) => {
      if (typeof part !== 'object' || part === null) return []
      const file = part as {
        type?: unknown
        filename?: unknown
        mediaType?: unknown
      }
      if (file.type !== 'file') return []
      return [
        {
          ...(typeof file.filename === 'string'
            ? { filename: file.filename }
            : {}),
          ...(typeof file.mediaType === 'string'
            ? { mediaType: file.mediaType }
            : {}),
        },
      ]
    })
  }
  return []
}

/** Encodes one validated collaboration event using the SSE wire grammar. */
const encodeDocumentArtifactEvent = (
  event: typeof DocumentArtifactEvent.Type,
): Effect.Effect<Uint8Array, unknown> =>
  Effect.gen(function* () {
    const revision = DocumentArtifactEvent.match<number>(event, {
      Snapshot: ({ snapshot }) => snapshot.revision,
      Operation: ({ revision }) => revision,
    })
    const json = yield* Schema.encodeUnknownEffect(documentArtifactEventJson)(
      event,
    )
    return documentArtifactEventEncoder.encode(
      `id: ${revision}\nevent: artifact\ndata: ${json}\n\n`,
    )
  }).pipe(Effect.withSpan('DocumentArtifactEvents.encodeSse'))

type LiveAgentStatePayload = DebugMetaPayload & {
  workspace: DebugWorkspacePayload
  sandbox: DebugSandboxPayload
  tools: DebugToolsPayload
  prompt: DebugPromptPayload
}

/** Narrows a facet turn start whose caller did not ask for `'report'`. */
function startedTurn(
  result: RunFacetTurnStartResult,
): RunWorkflowTurnStartResult {
  if (result.kind === 'history_unverified')
    throw new Error('Run facet reported unverified history without a request.')
  return result
}

export class AgentDO extends Agent<AgentRuntimeEnv> {
  static override options = {
    sendIdentityOnConnect: false,
  }

  private readonly authorizedThreadIds = new Set<string>()
  private readonly authorizedIssueIds = new Set<string>()
  private readonly authorizedAutomationRunIds = new Set<string>()
  private identitySyncedAt = 0
  private runtimeAgentIdValue: string | undefined

  /**
   * Handles Agents SDK websocket errors as lifecycle events. Deploys and client
   * tab refreshes can close long-lived chat sockets with network/upgrade errors;
   * before this override the SDK default logged those expected disconnects as
   * errors. After this override, connection-scoped failures are warn-level and
   * non-connection runtime errors still surface as errors.
   */
  override onError(connection: Connection, error: unknown): void
  override onError(error: unknown): void
  override onError(connectionOrError: Connection | unknown, error?: unknown) {
    logAgentSocketError({
      logger: agentRuntimeLogger,
      component: 'agent-do',
      connection:
        error === undefined ? null : (connectionOrError as Connection),
      error: error ?? connectionOrError,
    })
  }

  async ensureThread(threadId: string): Promise<RuntimeOkPayload> {
    await this.requireThreadAccess(threadId)
    await this.subAgent(ChatSubAgent, threadId)
    void this.warmThreadRuntime(threadId)
    return { ok: true }
  }

  /**
   * Warms the chat facet that will run the turn. Think executes MCP tools from
   * the agent running inference, so parent AgentDO only orchestrates an early
   * child warm; it does not proxy or execute MCP tools itself. Source refs:
   * Think docs say MCP tools are automatically merged into every turn, and
   * installed `think.js` merges `this.mcp.getAITools()` in `_runInferenceLoop`.
   */
  async warmThreadRuntime(threadId: string): Promise<RuntimePreparePayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return await thread.warmRuntime()
  }

  async deleteThread(threadId: string): Promise<RuntimeOkPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    await thread.pauseRuntime('delete-thread')
    await this.deleteSubAgent(ChatSubAgent, threadId)
    return { ok: true }
  }

  async pauseThread(threadId: string): Promise<RuntimeOkPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    await thread.pauseRuntime('archive-thread')
    return { ok: true }
  }

  async debugThreadMeta(threadId: string): Promise<DebugMetaPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    const meta = await thread.debugMeta()
    return {
      ...meta,
      requestedSessionId: threadId,
      effectiveSessionId: threadId,
    }
  }

  async debugThreadWorkspace(threadId: string): Promise<DebugWorkspacePayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.debugWorkspace()
  }

  async debugThreadSandbox(threadId: string): Promise<DebugSandboxPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.debugSandbox()
  }

  async debugThreadTools(threadId: string): Promise<DebugToolsPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.debugTools()
  }

  async debugThreadPrompt(threadId: string): Promise<DebugPromptPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.debugPrompt()
  }

  /** Reads rating attribution for an assistant reply in the authorized chat. */
  async getThreadAssistantReplyAttribution(
    threadId: string,
    messageId: string,
  ) {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.getPersistedAssistantReplyAttribution(messageId)
  }

  async runThreadFixtureTurn(
    threadId: string,
    input: { clear?: boolean; message: string },
  ) {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    if (input.clear) await thread.clearMessages()

    const result = await thread.saveMessages([
      {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: input.message }],
      },
    ])

    return {
      result,
      messages: await thread.getMessages(),
    }
  }

  async uploadThreadDocument(
    threadId: string,
    input: { base64: string; filename: string; mediaType?: string | null },
  ): Promise<ThreadDocumentUploadPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.uploadDocument(input)
  }

  async readThreadDocumentBytes(
    threadId: string,
    documentId: string,
  ): Promise<ThreadDocumentBytesPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.readDocumentBytes(documentId)
  }

  /**
   * Hands one finished Decide run to its chat as a model turn. Before, the
   * Workflow appended Decide's raw blocks as an assistant message, which
   * landed mid-turn with session IDs and progress logs, and it addressed the
   * facet by `chat_thread.id` although facets are named by `runtime_key`.
   * Now the run is joined to its thread to find the facet, and the facet
   * submits an internal user message that the model turns into the answer.
   * Returns `delivered: false` for runs that need no message (cancelled).
   */
  async deliverDecideAnalysisResult(input: {
    threadId: string
    runId: string
    attempt: number
  }): Promise<{ delivered: boolean }> {
    const [run] = await this.getDb()
      .select({
        runId: schema.decideAnalysisRun.id,
        attempt: schema.decideAnalysisRun.attempt,
        status: schema.decideAnalysisRun.status,
        resultJson: schema.decideAnalysisRun.resultJson,
        errorJson: schema.decideAnalysisRun.errorJson,
        runtimeKey: schema.chatThread.runtimeKey,
      })
      .from(schema.decideAnalysisRun)
      .innerJoin(
        schema.chatThread,
        eq(schema.chatThread.id, schema.decideAnalysisRun.threadId),
      )
      .where(
        and(
          eq(schema.decideAnalysisRun.id, input.runId),
          eq(schema.decideAnalysisRun.threadId, input.threadId),
          eq(schema.decideAnalysisRun.attempt, input.attempt),
        ),
      )
      .limit(1)

    if (!run) throw new Error('Decide analysis run not found')
    if (
      run.status !== 'completed' &&
      run.status !== 'failed' &&
      run.status !== 'cancelled'
    ) {
      throw new Error('Decide analysis run is not terminal')
    }

    const message = decideAnalysisDeliveryMessage(run)
    if (!message) return { delivered: false }
    const thread = await this.subAgent(ChatSubAgent, run.runtimeKey)
    await thread.deliverDecideAnalysisResult(message)
    return { delivered: true }
  }

  async readThreadDocumentVersionBytes(
    threadId: string,
    input: {
      documentId: string
      preferPdf?: boolean
      versionId?: string | null
    },
  ): Promise<ThreadDocumentVersionBytesPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.readDocumentVersionBytes(input)
  }

  async listThreadDocumentVersions(
    threadId: string,
    documentId: string,
  ): Promise<ThreadDocumentVersionsPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.listDocumentVersions(documentId)
  }

  async readThreadDocumentArtifact(
    threadId: string,
    documentId: string,
  ): Promise<ThreadDocumentArtifactPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.readDocumentArtifact(documentId)
  }

  async applyThreadDocumentArtifactOperation(
    threadId: string,
    input: { documentId: string; operation: unknown },
  ): Promise<ThreadDocumentArtifactOperationPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.applyDocumentArtifactOperation(
      input.documentId,
      input.operation,
    )
  }

  /**
   * Opens the facet-owned document stream after the same thread authorization
   * used by reads and writes. Native Workers RPC transfers the backpressured
   * stream; the browser-facing Effect HttpApi adapter supplies SSE semantics.
   */
  async subscribeThreadDocumentArtifact(
    threadId: string,
    documentId: string,
  ): Promise<ThreadDocumentArtifactSubscription> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    return thread.subscribeDocumentArtifact(documentId)
  }

  async refreshThreadPrompt(threadId: string): Promise<RuntimeOkPayload> {
    await this.requireThreadAccess(threadId)
    const thread = await this.subAgent(ChatSubAgent, threadId)
    await thread.refreshPromptConfig()
    return { ok: true }
  }

  @callable()
  async startIssueRunWorkflow(input: {
    runId: string
    issueId: string
  }): Promise<void> {
    await this.requireIssueAccess(input.issueId)
    const agentId = await this.resolveRuntimeAgentId()
    agentRuntimeLogger.info('agent_do.issue_workflow.start_requested', {
      agentId,
      issueId: input.issueId,
      runId: input.runId,
    })
    const workflowResult = await Result.tryPromise({
      try: async () =>
        await this.runWorkflow(
          'RUN_WORKFLOW',
          {
            kind: 'issue',
            runId: input.runId,
            issueId: input.issueId,
          },
          {
            id: input.runId,
            agentBinding: 'AgentDO',
            metadata: { kind: 'issue', issueId: input.issueId },
          },
        ),
      catch: (cause) => cause,
    })
    if (
      workflowResult.isOk() ||
      isDuplicateWorkflowInstanceError(workflowResult.error)
    ) {
      agentRuntimeLogger.info('agent_do.issue_workflow.start_completed', {
        agentId,
        issueId: input.issueId,
        runId: input.runId,
        duplicate: workflowResult.isErr(),
      })
      return
    }
    agentRuntimeLogger.error('agent_do.issue_workflow.start_failed', {
      agentId,
      issueId: input.issueId,
      runId: input.runId,
      message: messageFromUnknown(workflowResult.error),
    })
    throw new RunWorkflowCreateError({
      code: 'create_failed',
      message: `create issue run workflow failed: ${messageFromUnknown(workflowResult.error)}`,
      cause: workflowResult.error,
    })
  }

  @callable()
  async startAutomationRunWorkflow(input: { runId: string }): Promise<void> {
    await this.requireAutomationRunAccess(input.runId)
    const agentId = await this.resolveRuntimeAgentId()
    agentRuntimeLogger.info('agent_do.automation_workflow.start_requested', {
      agentId,
      runId: input.runId,
    })
    const workflowResult = await Result.tryPromise({
      try: async () =>
        await this.runWorkflow(
          'RUN_WORKFLOW',
          {
            kind: 'automation',
            runId: input.runId,
          },
          {
            id: input.runId,
            agentBinding: 'AgentDO',
            metadata: { kind: 'automation' },
          },
        ),
      catch: (cause) => cause,
    })
    if (
      workflowResult.isOk() ||
      isDuplicateWorkflowInstanceError(workflowResult.error)
    ) {
      agentRuntimeLogger.info('agent_do.automation_workflow.start_completed', {
        agentId,
        runId: input.runId,
        duplicate: workflowResult.isErr(),
      })
      return
    }
    agentRuntimeLogger.error('agent_do.automation_workflow.start_failed', {
      agentId,
      runId: input.runId,
      message: messageFromUnknown(workflowResult.error),
    })
    throw new RunWorkflowCreateError({
      code: 'create_failed',
      message: `create automation run workflow failed: ${messageFromUnknown(workflowResult.error)}`,
      cause: workflowResult.error,
    })
  }

  /**
   * Runs one static-ingestion audit through an item-keyed ephemeral Think
   * facet. Before the upload route could only ask this DO to start workflow
   * backed issue/automation runs; after this RPC it can use the established
   * `subAgent` + `Think.saveMessages` pattern for a bounded best-effort audit.
   * The facet is reclaimed after either terminal outcome because no chat or
   * product ledger needs to survive this one-shot structuring pass.
   */
  @callable()
  async startBrainAudit(
    input: Omit<BrainAuditRunInput, 'agentId'>,
  ): Promise<{ ok: true; status: 'completed' }> {
    const layer = makeBrainAuditRunnerLayer({
      authorize: (workspaceId) => this.requireWorkspaceAccess(workspaceId),
      resolveAgentId: () => this.resolveRuntimeAgentId(),
      acquire: (itemId) => this.subAgent(BrainAuditSubAgent, itemId),
      release: (itemId) => this.deleteSubAgent(BrainAuditSubAgent, itemId),
      onStarted: ({ agentId, itemId, workspaceId }) => {
        agentRuntimeLogger.info('agent_do.brain_audit.start_requested', {
          agentId,
          itemId,
          workspaceId,
        })
      },
      onCleanupFailure: ({ agentId, itemId, workspaceId, cause }) => {
        agentRuntimeLogger.warn('agent_do.brain_audit.cleanup_failed', {
          agentId,
          itemId,
          message: messageFromUnknown(cause),
          workspaceId,
        })
      },
    })
    return Effect.runPromise(
      Effect.flatMap(BrainAuditRunner, (runner) => runner.run(input)).pipe(
        Effect.tap(({ agentId }) =>
          Effect.sync(() => {
            agentRuntimeLogger.info('agent_do.brain_audit.completed', {
              agentId,
              itemId: input.itemId,
              workspaceId: input.workspaceId,
            })
          }),
        ),
        Effect.tapError((failure) =>
          Effect.sync(() => {
            agentRuntimeLogger.error('agent_do.brain_audit.failed', {
              agentId: failure.agentId,
              itemId: input.itemId,
              message: messageFromUnknown(failure.cause),
              operation: failure.operation,
              workspaceId: input.workspaceId,
            })
          }),
        ),
        Effect.map(({ status }) => ({ ok: true as const, status })),
        Effect.provide(layer),
      ),
    )
  }

  /** Re-reads provenance on the real origin facet before a separate memory turn. */
  async validateBrainWriteBackOrigin(
    input: Pick<
      BrainWriteBackRunInput,
      'runKind' | 'runId' | 'originObjectId' | 'originGeneration'
    >,
  ): Promise<void> {
    const validated = await Result.tryPromise({
      try: async () => {
        if (input.runKind === 'issue') {
          const origin = await this.subAgent(
            IssueRunSubAgent,
            issueRunFacetName(input.originObjectId, input.originGeneration),
          )
          await origin.validateBrainSummaryAccess(input.runId)
        } else {
          const origin = await this.subAgent(
            AutomationRunSubAgent,
            input.originObjectId,
          )
          await origin.validateBrainSummaryAccess(input.runId)
        }
      },
      catch: () =>
        new BrainRunAuthorityError({
          message: 'Brain origin authority is unavailable.',
        }),
    })
    if (validated.isErr()) throw validated.error
  }

  private brainWriteBackRunner() {
    return makeBrainWriteBackRunnerLayer({
      authorize: (workspaceId) => this.requireWorkspaceAccess(workspaceId),
      resolveAgentId: () => this.resolveRuntimeAgentId(),
      acquire: (facetName) => this.subAgent(BrainWriteBackSubAgent, facetName),
      release: (facetName) =>
        this.deleteSubAgent(BrainWriteBackSubAgent, facetName),
      onStarted: ({ agentId, runId, workspaceId }) => {
        agentRuntimeLogger.info('agent_do.brain_write_back.start_requested', {
          agentId,
          runId,
          workspaceId,
        })
      },
      onCleanupFailure: ({ runId, cause }) => {
        agentRuntimeLogger.warn('agent_do.brain_write_back.cleanup_failed', {
          runId,
          message: messageFromUnknown(cause),
        })
      },
    })
  }

  /**
   * Starts one write-back turn for a run's knowledge. `startBrainWriteBack`
   * is its own method so tests can hold the handoff between the origin
   * summary and the write-back facet.
   */
  async startBrainWriteBack(
    input: Omit<BrainWriteBackRunInput, 'agentId'>,
  ): Promise<{ submissionId: string; status: string }> {
    const { submissionId, status } = await Effect.runPromise(
      Effect.flatMap(BrainWriteBackRunner, (runner) =>
        runner.submit(input),
      ).pipe(Effect.provide(this.brainWriteBackRunner())),
    )
    return { submissionId, status }
  }

  /**
   * Workflow-facing RPC that submits one attempt of a finished run's Brain
   * write-back. The summary is read from the issue facet of the context
   * generation that finished the run, so a later reset cannot validate it
   * against another context.
   */
  async submitBrainWriteBack(input: {
    params: RunWorkflowParams
    originGeneration: number
    attempt: number
  }): Promise<BrainWriteBackSubmitResult> {
    const { params } = input
    await this.requireRunWorkflowAccess(params)
    const origin = await this.brainWriteBackOrigin(
      params,
      input.originGeneration,
    )
    const { source } = origin
    const summary = source.summary.trim()
    agentRuntimeLogger.info('agent_do.brain_write_back.check', {
      runId: params.runId,
      attempt: input.attempt,
      status: source.status,
      summaryLength: summary.length,
      hasWorkspace: source.workspaceId !== null,
    })
    if (source.workspaceId === null)
      return { kind: 'skipped', reason: 'no_workspace' }
    if (summary === '') return { kind: 'skipped', reason: 'empty_summary' }
    if (!origin.statuses.has(source.status))
      return { kind: 'skipped', reason: 'status' }
    const submitted = await this.startBrainWriteBack({
      runId: params.runId,
      workspaceId: source.workspaceId,
      runKind: params.kind,
      originObjectId: origin.originObjectId,
      originGeneration: input.originGeneration,
      ownerUserId: source.ownerUserId,
      summary: summary.slice(0, 8000),
      attempt: input.attempt,
    })
    return { kind: 'submitted', ...submitted }
  }

  /** Workflow-facing RPC: Think's status for one write-back attempt's turn. */
  async readBrainWriteBackStatus(input: {
    params: RunWorkflowParams
    submissionId: string
  }): Promise<{ status: string | null }> {
    const { params } = input
    await this.requireRunWorkflowAccess(params)
    const facet = await this.subAgent(
      BrainWriteBackSubAgent,
      `${params.kind}:${params.runId}`,
    )
    return await facet.readWriteBackStatus(input.submissionId)
  }

  /**
   * Workflow-facing RPC that reads how one write-back attempt's turn ended
   * and releases the run's write-back facet.
   */
  async finishBrainWriteBack(input: {
    params: RunWorkflowParams
    submissionId: string
  }): Promise<BrainWriteBackFinishResult> {
    const { params } = input
    await this.requireRunWorkflowAccess(params)
    const { status } = await Effect.runPromise(
      Effect.flatMap(BrainWriteBackRunner, (runner) =>
        runner.finish({
          runKind: params.kind,
          runId: params.runId,
          submissionId: input.submissionId,
        }),
      ).pipe(Effect.provide(this.brainWriteBackRunner())),
    )
    if (status === 'completed') {
      const outcome = await Effect.runPromise(
        Effect.flatMap(BrainWriteBackRunner, (runner) =>
          runner.readWriteBackOutcome({
            runKind: params.kind,
            runId: params.runId,
            submissionId: input.submissionId,
          }),
        ).pipe(Effect.provide(this.brainWriteBackRunner())),
      )
      agentRuntimeLogger.info('agent_do.brain_write_back.completed', {
        runId: params.runId,
        submissionId: input.submissionId,
        writeOk: outcome.ok,
      })
      return { status: 'completed', ok: outcome.ok }
    }
    agentRuntimeLogger.error('agent_do.brain_write_back.failed', {
      runId: params.runId,
      submissionId: input.submissionId,
      submissionStatus: status,
    })
    return {
      status:
        status !== null && isTerminalSubmissionStatus(status)
          ? 'failed'
          : 'unsettled',
      ok: false,
    }
  }

  /**
   * Workflow-facing RPC that records a failed Brain write-back on the run's
   * ledger row before the Workflow reports terminal completion. The run keeps
   * its status; `result_json.brainWriteBack` gains the attempt count and a
   * bounded reason, never raw model error text.
   */
  async recordBrainWriteBackFailure(input: {
    params: RunWorkflowParams
    attempts: number
    reason: BrainWriteBackFailureReason
  }): Promise<void> {
    const { params } = input
    await this.requireRunWorkflowAccess(params)
    const agentId = await this.resolveRuntimeAgentId()
    const record = {
      status: 'failed' as const,
      attempts: input.attempts,
      reason: input.reason,
    }
    const db = this.getDb()
    let updated: Array<{ id: string }>
    if (params.kind === 'issue') {
      ;[updated] = await db
        .update(schema.issueRun)
        .set({
          resultJson: sql`coalesce(${schema.issueRun.resultJson}, '{}'::jsonb) || ${JSON.stringify({ brainWriteBack: record })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.issueRun.id, params.runId),
            eq(schema.issueRun.issueId, params.issueId),
            eq(schema.issueRun.agentId, agentId),
          ),
        )
        .returning({ id: schema.issueRun.id })
    } else {
      ;[updated] = await db
        .update(schema.automationRun)
        .set({
          resultJson: sql`coalesce(${schema.automationRun.resultJson}, '{}'::jsonb) || ${JSON.stringify({ brainWriteBack: record })}::jsonb`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.automationRun.id, params.runId),
            eq(schema.automationRun.agentId, agentId),
          ),
        )
        .returning({ id: schema.automationRun.id })
    }
    if (updated.length === 0) {
      agentRuntimeLogger.warn(
        'agent_do.brain_write_back_failure.no_rows_matched',
        {
          runId: params.runId,
          kind: params.kind,
          ...(params.kind === 'issue' ? { issueId: params.issueId } : {}),
        },
      )
    }
  }

  private async requireRunWorkflowAccess(params: RunWorkflowParams) {
    if (params.kind === 'issue') await this.requireIssueAccess(params.issueId)
    else await this.requireAutomationRunAccess(params.runId)
  }

  async cancelIssueRun(input: {
    runId: string
    issueId: string
  }): Promise<void> {
    await this.requireIssueAccess(input.issueId)
    const issueAgent = await this.issueRunFacet(input.issueId)
    await issueAgent.facet.requestCancel(input)
    this.abortSubAgent(IssueRunSubAgent, issueAgent.name)
  }

  async cancelAutomationRun(input: { runId: string }): Promise<void> {
    await this.requireAutomationRunAccess(input.runId)
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    await automationAgent.requestCancel(input)
    this.abortSubAgent(AutomationRunSubAgent, input.runId)
  }

  /**
   * Internal Durable Object RPC used by chat tools and debug endpoints to read
   * the live plan stored in the issue-run facet's SQLite database.
   */
  async getRunPlan(input: { runId: string; issueId: string }): Promise<Array<{
    content: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm: string
  }> | null> {
    await this.requireIssueAccess(input.issueId)
    const issueAgent = await this.issueRunFacet(input.issueId)
    return issueAgent.facet.getRunPlan(input.runId)
  }

  /**
   * Workflow-facing RPC that delegates issue turn submission to the issue facet.
   * The facet returns the durable Think submission id instead of blocking the
   * Workflow step, so Workflow can wait on `turn-complete` durably.
   */
  async executeRunTurn(input: {
    runId: string
    issueId: string
    mode: 'start' | 'resume'
    turn: number
  }): Promise<RunWorkflowTurnStartResult> {
    await this.requireIssueAccess(input.issueId)
    const turn = {
      runId: input.runId,
      issueId: input.issueId,
      turn: input.turn,
    }
    const issueAgent = await this.issueRunFacet(input.issueId)
    if (input.mode === 'resume')
      return startedTurn(
        await issueAgent.facet.executeWorkflowTurn('resume', turn),
      )
    const started = await issueAgent.facet.executeWorkflowTurn(
      'start',
      turn,
      'report',
    )
    if (started.kind !== 'history_unverified') return started
    const reset = await resetIssueAgentContext(this.getDb(), {
      issueId: input.issueId,
      agentId: issueAgent.agentId,
      runId: input.runId,
      observedGeneration: issueAgent.generation,
    })
    if (reset.isErr()) throw reset.error
    agentRuntimeLogger.info('agent_do.issue_run.context_reset', {
      issueId: input.issueId,
      runId: input.runId,
      fromGeneration: issueAgent.generation,
      toGeneration: reset.value,
    })
    // One fresh context per run: a refusal on this facet fails the run.
    const fresh = await this.subAgent(
      IssueRunSubAgent,
      issueRunFacetName(input.issueId, reset.value),
    )
    return startedTurn(await fresh.executeWorkflowTurn('start', turn))
  }

  /**
   * Addresses the issue-run facet for this agent's current context generation
   * on the issue. Every issue-run facet RPC goes through here so a context
   * reset moves all of them together.
   */
  private async issueRunFacet(issueId: string) {
    const agentId = await this.resolveRuntimeAgentId()
    const generation = await readIssueAgentContextGeneration(this.getDb(), {
      issueId,
      agentId,
    })
    if (generation.isErr()) throw generation.error
    const name = issueRunFacetName(issueId, generation.value)
    return {
      facet: await this.subAgent(IssueRunSubAgent, name),
      name,
      agentId,
      generation: generation.value,
    }
  }

  /**
   * Workflow-facing RPC that resolves a terminal issue submission into the
   * Garden run ledger status after `Think.onSubmissionStatus` wakes Workflow.
   */
  async completeRunTurn(input: {
    runId: string
    issueId: string
    submissionId: string
  }): Promise<RunWorkflowTurnCompletion> {
    await this.requireIssueAccess(input.issueId)
    const issueAgent = await this.issueRunFacet(input.issueId)
    const result = await issueAgent.facet.completeWorkflowTurn({
      runId: input.runId,
      submissionId: input.submissionId,
    })
    return ISSUE_WRITE_BACK_STATUSES.has(result.status)
      ? {
          ...result,
          brainWriteBack: { originGeneration: issueAgent.generation },
        }
      : result
  }

  private async brainWriteBackOrigin(
    input: RunWorkflowParams,
    originGeneration: number,
  ) {
    if (input.kind === 'issue') {
      const facet = await this.subAgent(
        IssueRunSubAgent,
        issueRunFacetName(input.issueId, originGeneration),
      )
      return {
        source: await facet.readBrainWriteBackSource(input.runId),
        originObjectId: input.issueId,
        statuses: ISSUE_WRITE_BACK_STATUSES,
      }
    }
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    return {
      source: await automationAgent.readBrainWriteBackSource(input.runId),
      originObjectId: input.runId,
      statuses: AUTOMATION_WRITE_BACK_STATUSES,
    }
  }

  /**
   * Workflow-facing RPC that delegates automation turn submission to the run
   * facet and returns the durable Think submission id without blocking the DO.
   * `decideRunId` is set on the resume turn after a Decide pause, so the facet
   * hands the agent that analysis's outcome.
   */
  async executeAutomationRunTurn(input: {
    runId: string
    mode: 'start' | 'resume'
    turn: number
    decideRunId?: string
  }): Promise<RunWorkflowTurnStartResult> {
    await this.requireAutomationRunAccess(input.runId)
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    return startedTurn(
      await automationAgent.executeWorkflowTurn(input.mode, {
        runId: input.runId,
        turn: input.turn,
        ...(input.decideRunId === undefined
          ? {}
          : { decideRunId: input.decideRunId }),
      }),
    )
  }

  /**
   * Workflow-facing RPC that resolves a terminal automation submission into the
   * Garden automation-run ledger status after Workflow receives its event.
   */
  async completeAutomationRunTurn(input: {
    runId: string
    submissionId: string
  }): Promise<RunWorkflowTurnCompletion> {
    await this.requireAutomationRunAccess(input.runId)
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    const result = await automationAgent.completeWorkflowTurn(input)
    return AUTOMATION_WRITE_BACK_STATUSES.has(result.status)
      ? { ...result, brainWriteBack: { originGeneration: 0 } }
      : result
  }

  /**
   * Workflow-facing RPC that reports an issue turn's Think submission status
   * when its turn-complete event has not arrived.
   */
  async readRunTurnStatus(input: {
    runId: string
    issueId: string
    submissionId: string
  }): Promise<{ status: string | null }> {
    await this.requireIssueAccess(input.issueId)
    const issueAgent = await this.issueRunFacet(input.issueId)
    return await issueAgent.facet.readWorkflowTurnStatus(input)
  }

  /** Automation counterpart of `readRunTurnStatus`. */
  async readAutomationRunTurnStatus(input: {
    runId: string
    submissionId: string
  }): Promise<{ status: string | null }> {
    await this.requireAutomationRunAccess(input.runId)
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    return await automationAgent.readWorkflowTurnStatus(input)
  }

  /**
   * Workflow-facing RPC that fails an issue run whose turn never settled.
   */
  async failRunTurn(input: {
    runId: string
    issueId: string
    failure: RunFailure
  }): Promise<{ status: string }> {
    await this.requireIssueAccess(input.issueId)
    const issueAgent = await this.issueRunFacet(input.issueId)
    return await issueAgent.facet.failWorkflowTurn(input)
  }

  /** Automation counterpart of `failRunTurn`. */
  async failAutomationRunTurn(input: {
    runId: string
    failure: RunFailure
  }): Promise<{ status: string }> {
    await this.requireAutomationRunAccess(input.runId)
    const automationAgent = await this.subAgent(
      AutomationRunSubAgent,
      input.runId,
    )
    return await automationAgent.failWorkflowTurn(input)
  }

  override async onBeforeSubAgent(
    _request: Request,
    child: { className: string; name: string },
  ) {
    if (
      child.className !== ChatSubAgent.name &&
      child.className !== IssueRunSubAgent.name &&
      child.className !== AutomationRunSubAgent.name
    ) {
      return new Response('Not found', { status: 404 })
    }

    const access =
      child.className === ChatSubAgent.name
        ? await this.checkThreadAccess(child.name)
        : child.className === IssueRunSubAgent.name
          ? await this.checkIssueAccess(issueIdFromFacetName(child.name))
          : await this.checkAutomationRunAccess(child.name)
    if (!access) {
      return new Response('Not found', { status: 404 })
    }

    if (!this.hasSubAgent(child.className, child.name)) {
      if (child.className === ChatSubAgent.name) {
        await this.subAgent(ChatSubAgent, child.name)
      } else if (child.className === IssueRunSubAgent.name) {
        await this.subAgent(IssueRunSubAgent, child.name)
      } else {
        await this.subAgent(AutomationRunSubAgent, child.name)
      }
    }

    return undefined
  }

  /**
   * Resolves the AgentDO Drizzle client through Hyperdrive's pooled connection
   * string. Previously called `drizzle(this.env.DATABASE_URL)` from the
   * neon-serverless driver, opening a fresh direct-to-Neon WebSocket pool per
   * call that bypassed Hyperdrive, never closed, and defeated Neon autosuspend.
   * `getPooledDb` memoizes one node-postgres pool per connection string per
   * isolate so Hyperdrive owns origin pooling.
   */
  private getDb() {
    return getPooledDb(this.env.HYPERDRIVE.connectionString)
  }

  /** Uses the same exact id/alias resolver as originating Brain authorization. */
  private async resolveRuntimeAgentId() {
    if (this.runtimeAgentIdValue) return this.runtimeAgentIdValue
    const resolved = await resolveBrainRuntimeAgentId(
      this.env.HYPERDRIVE.connectionString,
      this.name,
    )
    if (resolved.isErr())
      throw new BrainRunAuthorityError({ message: resolved.error.message })
    this.runtimeAgentIdValue = resolved.value
    return resolved.value
  }

  private async syncAgentIdentityState() {
    const now = Date.now()
    if (now - this.identitySyncedAt < 30_000) return

    const [row] = await this.getDb()
      .select({
        id: schema.agent.id,
        workspaceId: schema.agent.workspaceId,
        ownerUserId: schema.agent.ownerUserId,
        name: schema.agent.name,
        roleTitle: schema.agent.roleTitle,
        instructions: schema.agent.instructions,
        runtimeConfig: schema.agent.runtimeConfig,
        permissions: schema.agent.permissions,
        status: schema.agent.status,
      })
      .from(schema.agent)
      .where(eq(schema.agent.id, await this.resolveRuntimeAgentId()))
      .limit(1)

    if (!row) return
    this.runtimeAgentIdValue = row.id

    const runtimeConfig =
      row.runtimeConfig &&
      typeof row.runtimeConfig === 'object' &&
      !Array.isArray(row.runtimeConfig)
        ? (row.runtimeConfig as Record<string, unknown>)
        : {}
    const permissions =
      row.permissions &&
      typeof row.permissions === 'object' &&
      !Array.isArray(row.permissions)
        ? (row.permissions as Record<string, unknown>)
        : {}

    this.ctx.storage.sql.exec(`
      create table if not exists agent_identity (
        singleton integer primary key check (singleton = 1),
        agent_id text not null,
        workspace_id text not null,
        owner_user_id text not null,
        name text not null,
        role text,
        description text,
        learned_patterns_json text not null,
        hire_history_json text not null,
        status text not null,
        updated_at text not null
      )
    `)
    this.ctx.storage.sql.exec(
      `
        insert into agent_identity (
          singleton,
          agent_id,
          workspace_id,
          owner_user_id,
          name,
          role,
          description,
          learned_patterns_json,
          hire_history_json,
          status,
          updated_at
        )
        values (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(singleton) do update set
          agent_id = excluded.agent_id,
          workspace_id = excluded.workspace_id,
          owner_user_id = excluded.owner_user_id,
          name = excluded.name,
          role = excluded.role,
          description = excluded.description,
          learned_patterns_json = excluded.learned_patterns_json,
          hire_history_json = excluded.hire_history_json,
          status = excluded.status,
          updated_at = excluded.updated_at
      `,
      row.id,
      row.workspaceId,
      row.ownerUserId,
      row.name,
      row.roleTitle,
      row.instructions ?? row.roleTitle ?? '',
      JSON.stringify(runtimeConfig.learned_patterns ?? []),
      JSON.stringify(
        permissions.hire_history ?? runtimeConfig.hire_history ?? [],
      ),
      row.status,
      new Date(now).toISOString(),
    )
    this.identitySyncedAt = now
  }

  private async checkThreadAccess(threadId: string) {
    if (this.authorizedThreadIds.has(threadId)) {
      return true
    }
    await this.syncAgentIdentityState()
    const agentId = await this.resolveRuntimeAgentId()

    const [row] = await this.getDb()
      .select({ id: schema.chatThread.id })
      .from(schema.chatThread)
      .where(
        and(
          eq(schema.chatThread.agentId, agentId),
          or(
            eq(schema.chatThread.id, threadId),
            eq(schema.chatThread.runtimeKey, threadId),
          ),
        ),
      )
      .limit(1)

    if (!row) return false

    this.authorizedThreadIds.add(row.id)
    this.authorizedThreadIds.add(threadId)
    return true
  }

  private async requireThreadAccess(threadId: string) {
    if (await this.checkThreadAccess(threadId)) return
    throw new Error('Chat thread not found')
  }

  private async checkIssueAccess(issueId: string) {
    if (this.authorizedIssueIds.has(issueId)) {
      return true
    }
    await this.syncAgentIdentityState()
    const agentId = await this.resolveRuntimeAgentId()

    const [row] = await this.getDb()
      .select({ id: schema.issueRun.id })
      .from(schema.issueRun)
      .where(
        and(
          eq(schema.issueRun.issueId, issueId),
          eq(schema.issueRun.agentId, agentId),
        ),
      )
      .limit(1)

    if (!row) return false

    this.authorizedIssueIds.add(issueId)
    return true
  }

  private async requireIssueAccess(issueId: string) {
    if (await this.checkIssueAccess(issueId)) return
    throw new Error('Issue run not found')
  }

  private async checkAutomationRunAccess(runId: string) {
    if (this.authorizedAutomationRunIds.has(runId)) {
      return true
    }
    await this.syncAgentIdentityState()
    const agentId = await this.resolveRuntimeAgentId()

    const [row] = await this.getDb()
      .select({ id: schema.automationRun.id })
      .from(schema.automationRun)
      .where(
        and(
          eq(schema.automationRun.id, runId),
          eq(schema.automationRun.agentId, agentId),
        ),
      )
      .limit(1)

    if (!row) return false

    this.authorizedAutomationRunIds.add(runId)
    return true
  }

  private async requireAutomationRunAccess(runId: string) {
    if (await this.checkAutomationRunAccess(runId)) return
    throw new Error('Automation run not found')
  }

  /**
   * Confirms the route-selected workspace belongs to this AgentDO identity.
   * Before brain-audit RPC accepted no workspace-scoped input; after this guard
   * a caller cannot bind the facet's Brain tools to another tenant simply by
   * supplying a different workspace id.
   */
  private async requireWorkspaceAccess(workspaceId: string) {
    await this.syncAgentIdentityState()
    const [row] = await this.getDb()
      .select({ workspaceId: schema.agent.workspaceId })
      .from(schema.agent)
      .where(eq(schema.agent.id, await this.resolveRuntimeAgentId()))
      .limit(1)

    if (row?.workspaceId === workspaceId) return
    throw new Error('Workspace agent not found')
  }
}

export class ChatToolDeniedError extends TaggedError('ChatToolDeniedError')<{
  message: string
}>() {}

export class ChatSubAgent extends Think<AgentRuntimeEnv> {
  /**
   * Handles chat websocket disconnects without promoting normal deploy/client
   * socket churn to error logs. Runtime errors without a connection still log at
   * error level so real chat failures remain visible.
   */
  override onError(connection: Connection, error: unknown): void
  override onError(error: unknown): void
  override onError(connectionOrError: Connection | unknown, error?: unknown) {
    logAgentSocketError({
      logger: agentRuntimeLogger,
      component: 'chat-sub-agent',
      connection:
        error === undefined ? null : (connectionOrError as Connection),
      error: error ?? connectionOrError,
    })
  }

  constructor(ctx: DurableObjectState, env: AgentRuntimeEnv) {
    super(ctx, env)
  }

  /**
   * Builds document services once per facet lifetime. Durable Object storage is
   * canonical; the Effect runtime retains only service resources and the
   * synchronization primitive that serializes overlapping artifact mutations.
   */
  private readonly documentArtifactRuntime = ManagedRuntime.make(
    Layer.merge(
      Layer.merge(
        documentArtifactEngineLayer.pipe(
          Layer.provide(
            makeDocumentArtifactDurableRepositoryLayer(this.ctx.storage),
          ),
        ),
        documentArtifactProjectionLayer.pipe(
          Layer.provide(documentMarkdownLayerForEnv(this.env)),
        ),
      ),
      documentArtifactEventsLayer,
    ),
  )

  override messageConcurrency: MessageConcurrency = 'merge'
  override contextOverflow = createGardenContextOverflow(
    // Field initializers run after super(), so this.env is populated: offline
    // local models need overflow bounds scaled to their context window, not
    // the 262k Workers AI default.
    resolveAgentModelProfile(this.env),
  )
  override classifyChatError = classifyGardenContextOverflow
  private readonly aiObservation = new AiObservation(this.ctx, this.env)
  private currentPermissions: AgentPermissions | null = null
  /** Team policies of the thread owner, reloaded every turn. */
  private currentTeamPolicy: EffectiveTeamAgentPolicy = NO_TEAM_AGENT_POLICY
  private currentIntegrationRoute: IntegrationRouteDecision | null = null
  private currentIntegrationFailure: ExecutorToolFailure | null = null
  private mcpController: RuntimeMcpController | null = null
  private chatExecutorCatalogCache: {
    key: string
    fetchedAtMs: number
    value: ExecutorCatalog | null
  } | null = null
  private readonly mcpConnectionPreparer = new RuntimeMcpConnectionPreparer({
    getController: () => this.getMcpController(),
    fullSyncIntervalMs: mcpRuntimeConfig.connectorFullSyncIntervalMs,
    waitForConnections: async (timeoutMs) =>
      await this.mcp.waitForConnections({ timeout: timeoutMs }),
    getServerStates: () =>
      this.getMcpServers().servers as RuntimeMcpServerStates,
    connectionWaitTimeoutMs: mcpRuntimeConfig.connectionWaitTimeoutMs,
    logger: agentRuntimeLogger,
    onSuccessfulRefresh: (controller) => {
      const captured = controller.captureObservedMcpToolChanges()
      if (captured.isErr()) {
        agentRuntimeLogger.warn('chat.mcp_tool_changes_capture_failed', {
          agentName: this.name,
          phase: 'warm',
          ...errorFields(captured.error),
        })
      }
    },
    onThreadNotFound: async (reason, controller) =>
      await this.pauseMcpRuntime(reason, controller),
  })

  // Each facet owns its filesystem. The shared FILES bucket also holds
  // documents from other facets and must never be mounted in its sandbox.
  override workspace = new Workspace({ storage: this.ctx.storage })
  protected readonly documentFiles = new ShellWorkspace({
    sql: this.ctx.storage.sql,
    r2: this.env.FILES,
    name: () => this.name,
  })
  getModel(): LanguageModel {
    return createAgentModel({
      ai: this.env.AI,
      env: this.env,
      gatewayId: this.env.AI_GATEWAY_ID,
    })
  }

  override async configureSession(session: Session) {
    const promptContexts = this.getPromptContextOptions()

    return configureThinkCompaction(
      session,
      this.getModel(),
      resolveAgentModelProfile(this.env),
    )
      .withContext('foundation', promptContexts.foundation)
      .withContext('agent', promptContexts.agent)
      .withContext('workspace', promptContexts.workspace)
      .withCachedPrompt()
  }

  override getSkills() {
    return loadRuntimeSkillSources(
      {
        bucket: this.env.FILES,
        databaseUrl: this.env.HYPERDRIVE.connectionString,
      },
      { kind: 'chat', id: this.name },
    )
  }

  /**
   * Loads the current Executor integration view for Chat inventory queries.
   * Before this callback, Chat only queried Garden's static connector registry,
   * so a connected Personal Executor integration such as Decide was reported
   * as unavailable. The internal route applies the same workspace and user
   * identity that the MCP session uses. References consulted: the local
   * Executor catalog route and the shared RuntimeMcpController identity flow.
   */
  private async loadChatExecutorCatalog(input: {
    workspaceId: string
    userId: string
  }): Promise<ExecutorCatalog | null> {
    const key = `${input.workspaceId}:${input.userId}`
    const cached = this.chatExecutorCatalogCache
    if (
      cached?.key === key &&
      Date.now() - cached.fetchedAtMs < CHAT_EXECUTOR_CATALOG_TTL_MS
    ) {
      return cached.value
    }

    const result = await Result.tryPromise<ExecutorCatalog, string>({
      try: async () => {
        const response = await fetch(
          new URL('/api/internal/executor/catalog', this.env.BETTER_AUTH_URL),
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-garden-internal-secret': this.env.BETTER_AUTH_SECRET,
            },
            body: JSON.stringify(input),
          },
        )
        if (!response.ok) {
          throw new Error(
            `Executor catalog request failed with ${response.status}`,
          )
        }
        return executorCatalogSchema.parse(await response.json())
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause.message
          : 'Executor catalog request failed',
    })

    const value = result.match({
      ok: (catalog) => catalog,
      err: (error) => {
        agentRuntimeLogger.warn('chat.executor_catalog_unavailable', {
          agentName: this.name,
          errorMessage: error,
          workspaceId: input.workspaceId,
          userId: input.userId,
        })
        return null
      },
    })
    this.chatExecutorCatalogCache = {
      key,
      fetchedAtMs: Date.now(),
      value,
    }
    return value
  }

  override getTools() {
    return createChatSubAgentTools({
      ctx: this.ctx,
      documentArtifacts: this.getDocumentArtifactToolAuthority(),
      documentFiles: this.documentFiles,
      ...(this.env.EXA_API_KEY ? { exaApiKey: this.env.EXA_API_KEY } : {}),
      databaseUrl: this.env.HYPERDRIVE.connectionString,
      threadId: this.name,
      workspace: this.workspace,
      loader: this.env.LOADER,
      loadExecutorCatalog: (input) => this.loadChatExecutorCatalog(input),
      getSandbox: () => this.getAgentSandbox(),
      issueRunEnv: this.env,
      brain: {
        ...(this.env.HELIX_URL === undefined
          ? {}
          : { helixUrl: this.env.HELIX_URL }),
        ...(this.env.HELIX_API_KEY === undefined
          ? {}
          : { helixApiKey: this.env.HELIX_API_KEY }),
        ai: this.env.AI,
        files: this.env.BRAIN_FILES,
      },
      cancelIssueRun: async (input) => {
        const instance = await this.env.RUN_WORKFLOW.get(input.runId)
        await instance.sendEvent({
          type: 'run-control',
          payload: { kind: 'cancel' },
        })
      },
    })
  }

  async uploadDocument(input: {
    base64: string
    filename: string
    mediaType?: string | null
  }) {
    const upload = await registerUploadedDocument({
      context: this.getDocumentToolContext(),
      filename: input.filename,
      mediaType: input.mediaType ?? null,
      bytes: Buffer.from(input.base64, 'base64'),
    })
    if (
      !upload.ok ||
      !upload.document_id ||
      !input.filename.toLowerCase().endsWith('.docx')
    ) {
      return upload
    }

    const canonical = await this.initializeDocxDocumentArtifact({
      bytes: Buffer.from(input.base64, 'base64'),
      documentId: upload.document_id,
      filename: input.filename,
    })
    return { ...upload, canonical }
  }

  /**
   * Imports DOCX bytes through the shared Workers AI projection and initializes
   * the facet-owned engine. Upload and generation previously diverged here,
   * leaving generated artifacts without canonical editable state.
   */
  private async initializeDocxDocumentArtifact(input: {
    bytes: Uint8Array
    documentId: string
    filename: string
  }) {
    return this.documentArtifactRuntime.runPromise(
      Effect.gen(function* () {
        const projection = yield* DocumentArtifactProjection
        const engine = yield* DocumentArtifactEngine
        const initial = yield* projection.importDocx(
          input.filename,
          input.bytes,
        )
        return yield* engine.initialize(input.documentId, initial)
      }).pipe(
        Effect.match({
          onFailure: (error) => {
            agentRuntimeLogger.error(
              'agent_do.document_artifact.initialization_failed',
              {
                documentId: input.documentId,
                filename: input.filename,
                errorTag: error._tag,
                message: messageFromUnknown(error),
                providerCause:
                  error._tag === 'DocumentArtifactImportError'
                    ? messageFromUnknown(error.cause)
                    : undefined,
              },
            )
            return {
              ok: false as const,
              error: toDocumentArtifactRpcError(error),
            }
          },
          onSuccess: (snapshot) => ({ ok: true as const, snapshot }),
        }),
      ),
    )
  }

  /** Reads canonical editable state from this thread facet's durable storage. */
  async readDocumentArtifact(documentId: string) {
    return this.documentArtifactRuntime.runPromise(
      Effect.gen(function* () {
        const engine = yield* DocumentArtifactEngine
        return yield* engine.get(documentId)
      }).pipe(
        Effect.match({
          onFailure: (error) => ({
            ok: false as const,
            error: toDocumentArtifactRpcError(error),
          }),
          onSuccess: (snapshot) => ({ ok: true as const, snapshot }),
        }),
      ),
    )
  }

  /** Applies one decoded, idempotent block command at the RPC boundary. */
  async applyDocumentArtifactOperation(documentId: string, operation: unknown) {
    return this.documentArtifactRuntime.runPromise(
      Effect.gen(function* () {
        const engine = yield* DocumentArtifactEngine
        const events = yield* DocumentArtifactEvents
        const command = yield* Schema.decodeUnknownEffect(DocumentOperation)(
          operation,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new DocumentArtifactValidationError({
                operation: 'apply operation',
                message: String(cause),
              }),
          ),
        )
        const outcome = yield* engine.apply(documentId, command)
        const event = documentArtifactOperationEvent({
          documentId,
          operation: command,
          outcome,
        })
        if (Option.isSome(event)) {
          yield* events.publish(event.value)
        }
        return outcome
      }).pipe(
        Effect.match({
          onFailure: (error) => ({
            ok: false as const,
            error: toDocumentArtifactRpcError(error),
          }),
          onSuccess: (outcome) => ({ ok: true as const, outcome }),
        }),
      ),
    )
  }

  /**
   * Streams an initial snapshot followed by compact accepted operations. The
   * Effect PubSub subscription is scoped to the returned Web stream, so native
   * RPC cancellation releases it without a manual subscriber map. Effect's
   * installed `Stream.toReadableStreamEffect` captures this runtime context and
   * interrupts its producer fiber from the Web Stream `cancel()` callback.
   */
  async subscribeDocumentArtifact(documentId: string) {
    return this.documentArtifactRuntime.runPromise(
      Effect.gen(function* () {
        const engine = yield* DocumentArtifactEngine
        const events = yield* DocumentArtifactEvents
        const stream: Stream.Stream<Uint8Array, unknown> = events
          .subscribe(documentId, engine.get(documentId))
          .pipe(Stream.mapEffect(encodeDocumentArtifactEvent))
        return yield* Stream.toReadableStreamEffect(stream)
      }),
    )
  }

  async readDocumentBytes(documentId: string) {
    const result = await getDocumentBytes({
      context: this.getDocumentToolContext(),
      documentId,
    })
    if (!result.ok) return result
    if (!result.bytes) {
      return { ok: false, error: 'Document bytes not found.' }
    }
    return {
      ok: true,
      filename: result.filename,
      file_type: result.file_type,
      media_type: result.media_type,
      base64: Buffer.from(result.bytes).toString('base64'),
    }
  }

  async readDocumentVersionBytes(input: {
    documentId: string
    preferPdf?: boolean
    versionId?: string | null
  }) {
    const result = await getDocumentVersionBytes({
      context: this.getDocumentToolContext(),
      documentId: input.documentId,
      preferPdf: input.preferPdf,
      versionId: input.versionId,
    })
    if (!result.ok) return result
    if (!result.bytes) {
      return { ok: false, error: 'Document bytes not found.' }
    }
    return {
      ok: true,
      created_at: result.created_at,
      display_name: result.display_name,
      filename: result.filename,
      file_type: result.file_type,
      media_type: result.media_type,
      source: result.source,
      version_id: result.version_id,
      version_number: result.version_number,
      base64: Buffer.from(result.bytes).toString('base64'),
    }
  }

  async listDocumentVersions(documentId: string) {
    return listDocumentVersions({
      context: this.getDocumentToolContext(),
      documentId,
    })
  }

  /** Exposes only canonical document commands to in-facet model tools. */
  private getDocumentArtifactToolAuthority(): DocumentArtifactToolAuthority {
    return {
      read: (documentId) => this.readDocumentArtifact(documentId),
      apply: (documentId, operation) =>
        this.applyDocumentArtifactOperation(documentId, operation),
      initializeDocx: (input) => this.initializeDocxDocumentArtifact(input),
    }
  }

  private getDocumentToolContext() {
    return {
      databaseUrl: this.env.HYPERDRIVE.connectionString,
      documentArtifacts: this.getDocumentArtifactToolAuthority(),
      workspace: this.documentFiles,
      threadId: this.name,
    }
  }

  /**
   * Resolves the ChatSubAgent Drizzle client through Hyperdrive's pooled
   * connection string. Previously called `drizzle(this.env.DATABASE_URL)` from
   * the neon-serverless driver, opening a fresh direct-to-Neon WebSocket pool
   * per call that bypassed Hyperdrive, never closed, and defeated Neon
   * autosuspend. `getPooledDb` memoizes one node-postgres pool per connection
   * string per isolate so Hyperdrive owns origin pooling.
   */
  private getDb() {
    return getPooledDb(this.env.HYPERDRIVE.connectionString)
  }

  async pauseRuntime(reason: string): Promise<RuntimeOkPayload> {
    await this.pauseMcpRuntime(reason)
    return { ok: true }
  }

  /**
   * Queues the Decide result hand-off as a durable Think submission keyed by
   * the message ID. A replayed Workflow step finds the existing submission
   * and starts no second turn, and the turn queue runs it after any active
   * turn so it never splices into one. `submitMessages` is used instead of
   * `saveMessages` because it persists the turn in the facet and returns at
   * once; `saveMessages` would hold the Workflow step's RPC open for the
   * whole model turn, and its `shouldApplyMessages` option is not part of
   * the published `SaveMessagesOptions` type (agents 0.17.3). Reference:
   * `Think.submitMessages` in @cloudflare/think 0.10.0.
   */
  async deliverDecideAnalysisResult(message: UIMessage) {
    const submission = await this.submitMessages([message], {
      submissionId: message.id,
      idempotencyKey: message.id,
    })
    return { accepted: submission.accepted, status: submission.status }
  }

  async continueAfterGardenApproval(input: {
    approved: boolean
    permissionRequestId: string
    pendingAgentId?: string | null
  }) {
    const result = await this.saveMessages([
      {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [
          {
            type: 'text',
            text: input.approved
              ? `The user approved the agent proposal ${input.permissionRequestId}. The pending agent${input.pendingAgentId ? ` (${input.pendingAgentId})` : ''} is now active. Continue from the approval and confirm the hire.`
              : `The user denied the agent proposal ${input.permissionRequestId}. Continue from the denial and adapt without hiring that agent.`,
          },
        ],
      },
    ])

    return { ok: true, status: result.status }
  }

  /**
   * Converts explicit `/slug` selections from the composer into activated skill
   * content for this turn. This mirrors Codex explicit skill invocation: the UI
   * token selects a skill, then the runtime injects the selected SKILL.md before
   * the model generates. Garden only resolves tokens to attached skill names;
   * the SDK `activate_skill` tool owns loading and formatting.
   */
  private async explicitSlashSkillContext(ctx: TurnContext) {
    const slugs = explicitSkillSlugsFromMessages(ctx.messages)
    if (slugs.length === 0) return ''

    const assignedRows = await loadRuntimeSkillAssignments(
      {
        bucket: this.env.FILES,
        databaseUrl: this.env.HYPERDRIVE.connectionString,
      },
      { kind: 'chat', id: this.name },
    )

    const assignedByToken = new Map<string, string>()
    for (const row of assignedRows) {
      assignedByToken.set(row.slug.toLowerCase(), row.name)
      assignedByToken.set(row.name.toLowerCase(), row.name)
    }

    const selectedNames = slugs.flatMap((slug) => {
      const name = assignedByToken.get(slug.toLowerCase())
      return name ? [name] : []
    })
    const uniqueNames = Array.from(new Set(selectedNames))
    if (uniqueNames.length === 0) return ''

    const activateSkill = ctx.tools.activate_skill as
      | { execute?: (input: { name: string }) => Promise<unknown> | unknown }
      | undefined
    if (!activateSkill?.execute) return ''

    const activated: string[] = []
    for (const name of uniqueNames) {
      const result = await activateSkill.execute({ name })
      if (typeof result === 'string' && result.trim()) {
        activated.push(`Explicitly activated /${name}:\n${result}`)
      }
    }

    return activated.join('\n\n')
  }

  private shouldAutoApproveRiskClass(riskClass: string) {
    const permissions = this.currentPermissions
    if (!permissions) return false
    if (riskClass !== 'send_external' && riskClass !== 'destructive') {
      return false
    }
    return permissions.approval_overrides[riskClass] === 'auto'
  }

  override async beforeTurn(ctx: TurnContext) {
    this.currentIntegrationFailure = null
    const [identity] = await this.getDb()
      .select({
        id: schema.chatThread.id,
        workspaceId: schema.chatThread.workspaceId,
        ownerUserId: schema.chatThread.ownerUserId,
        agentId: schema.chatThread.agentId,
        agentPermissions: schema.agent.permissions,
      })
      .from(schema.chatThread)
      .innerJoin(schema.agent, eq(schema.agent.id, schema.chatThread.agentId))
      .where(
        or(
          eq(schema.chatThread.id, this.name),
          eq(schema.chatThread.runtimeKey, this.name),
        ),
      )
      .limit(1)
    this.currentPermissions = identity
      ? derivePermissions({ agent: { permissions: identity.agentPermissions } })
      : null
    // The thread owner is the acting user; their Teams cap this turn's tools.
    this.currentTeamPolicy = identity
      ? await loadTeamAgentPolicyForUser(this.getDb(), {
          workspaceId: identity.workspaceId,
          userId: identity.ownerUserId,
        })
      : NO_TEAM_AGENT_POLICY
    if (identity) {
      this.aiObservation.startTurn(
        {
          runtimeKind: 'chat',
          distinctId: identity.ownerUserId,
          workspaceId: identity.workspaceId,
          agentId: identity.agentId,
          threadId: identity.id,
          sessionId: `chat:${identity.id}`,
        },
        ctx,
      )
    }

    const documentContext =
      ctx.body &&
      typeof ctx.body.document_context === 'string' &&
      ctx.body.document_context.trim()
        ? ctx.body.document_context.trim()
        : null
    const userAttachments = latestUserAttachments(ctx.messages)
    const userText = latestUserText(ctx.messages)
    // `ctx.messages` are model messages without UI metadata, so the hand-off
    // marker is read from the persisted UI history.
    const isDecideDelivery = isDecideAnalysisDeliveryTurn(this.messages)

    const executorCatalog =
      identity && !isDecideDelivery
        ? await this.loadChatExecutorCatalog({
            workspaceId: identity.workspaceId,
            userId: identity.ownerUserId,
          })
        : null
    // A delivery turn presents a finished result, so the hand-off text must
    // not route the turn back to Decide.
    const routeDecision: IntegrationRouteDecision = isDecideDelivery
      ? {
          status: 'none',
          skill: null,
          routes: [],
          reason: 'Presenting a finished Decide analysis.',
        }
      : selectIntegrationRoute({
          userText,
          documentContext,
          attachments: userAttachments,
          catalog: executorCatalog,
        })
    this.currentIntegrationRoute = routeDecision
    const needsConnectedTools = requestNeedsConnectedTools(routeDecision)
    const integrationDirective = isDecideDelivery
      ? DECIDE_ANALYSIS_DELIVERY_INSTRUCTIONS
      : renderIntegrationRouteDirective(routeDecision)
    const mcpControllerResult = await Result.tryPromise({
      try: async () =>
        await this.mcpConnectionPreparer.ensureForTurn('chat-turn', {
          waitForReadiness: needsConnectedTools,
        }),
      catch: (cause) =>
        cause instanceof Error ? cause.message : 'Chat MCP refresh failed',
    })
    const activeMcpController = mcpControllerResult.match({
      ok: (controller) => controller,
      err: (error) => {
        agentRuntimeLogger.warn('chat.mcp_refresh_failed', {
          agentName: this.name,
          errorMessage: error,
        })
        return this.getMcpController()
      },
    })
    const captured = activeMcpController.captureObservedMcpToolChanges()
    if (captured.isErr()) {
      agentRuntimeLogger.warn('chat.mcp_tool_changes_capture_failed', {
        agentName: this.name,
        phase: 'turn',
        ...errorFields(captured.error),
      })
    }

    const explicitSkillContext = (
      await Result.tryPromise({
        try: async () => await this.explicitSlashSkillContext(ctx),
        catch: (cause) => messageFromUnknown(cause),
      })
    ).match({
      ok: (context) => context,
      err: (error) => {
        agentRuntimeLogger.warn('chat.slash_skills_activation_failed', {
          agentName: this.name,
          errorMessage: error,
        })
        return ''
      },
    })

    const systemAdditions = [
      integrationDirective,
      documentContext,
      explicitSkillContext,
    ]
      .filter((part): part is string => Boolean(part?.trim()))
      .join('\n\n')

    const stableMcpTools = activeMcpController.wrapGetAITools(
      this.mcp.getAITools.bind(this.mcp),
      undefined,
      {
        shouldAutoApprove: ({ riskClass }) =>
          this.shouldAutoApproveRiskClass(riskClass),
      },
    )
    const activeTools = activeMcpController.activeToolKeysWithoutRawMcp({
      assembledTools: ctx.tools,
      stableMcpTools,
    })
    const isToolVisible = (key: string) =>
      key.startsWith(EXECUTOR_TOOL_KEY_PREFIX)
        ? isTeamToolAllowed(this.currentTeamPolicy, key)
        : isChatToolAllowed(
            this.currentPermissions,
            this.currentTeamPolicy,
            key,
          )
    const visibleTools = Object.fromEntries(
      Object.entries(stableMcpTools).filter(([key]) => isToolVisible(key)),
    ) as ToolSet
    const visibleActiveTools = chatTurnActiveTools(activeTools, {
      isDecideDelivery,
      isVisible: isToolVisible,
    })
    const stopWhen = visibleActiveTools.includes(DECIDE_ANALYZE_TOOL_KEY)
      ? [stopAfterDecideAnalysisStarts]
      : []

    const profile = resolveAgentModelProfile(this.env)
    const tracing = this.aiObservation.modelTracing()
    return {
      model: createAgentModel({
        ai: this.env.AI,
        env: this.env,
        gatewayId: this.env.AI_GATEWAY_ID,
        profile,
        tracing,
      }),
      // Think preserves this reserved metadata when clients send their transcript.
      messageMetadata: ({ part }) =>
        part.type === 'finish'
          ? {
              turnMetadata: {
                modelId: profile.id,
                traceId: tracing?.traceId ?? null,
              },
            }
          : undefined,
      experimental_telemetry: thinkTurnTelemetry({
        functionId: THINK_TURN_TELEMETRY_FUNCTION_ID,
        metadata: {
          agentClass: 'ChatSubAgent',
          hasDocumentContext: Boolean(documentContext),
          hasIntegrationRoute: routeDecision.status === 'selected',
          selectedIntegration: routeDecision.routes[0]?.slug ?? '',
        },
      }),
      maxRetries: THINK_TURN_MAX_RETRIES,
      sendReasoning: true,
      messages: redactSavedExecutorFailures({
        modelMessages: ctx.messages,
        uiMessages: this.messages,
      }),
      ...(systemAdditions
        ? { system: `${ctx.system}\n\n${systemAdditions}` }
        : {}),
      ...(stopWhen.length > 0 ? { stopWhen } : {}),
      tools: visibleTools,
      activeTools: visibleActiveTools,
    } satisfies TurnConfig
  }

  /**
   * True when the selected integration failed in a way the model cannot fix, so
   * the turn must not keep calling tools or substitute a local analysis. A
   * rejected request or a retryable failure is the model's to correct, and it
   * keeps its tools for that.
   */
  private integrationFailureStopsToolUse() {
    const failure = this.currentIntegrationFailure
    if (!failure || !this.currentIntegrationRoute?.routes[0]) return false
    return !failure.actionable && !failure.retryable
  }

  /**
   * Only Decide loses every tool for the step after a failure it cannot fix: a
   * second call there would start another paid run. Other routes keep their
   * tools and `beforeToolCall` answers a retry with the reason. The AI SDK type
   * is used here because Think's `StepConfig` cannot express `activeTools`.
   */
  override async beforeStep(
    _ctx: PrepareStepContext,
  ): Promise<PrepareStepResult<ToolSet> | void> {
    if (!this.integrationFailureStopsToolUse()) return undefined
    if (this.currentIntegrationRoute?.routes[0]?.slug !== 'decide') {
      return undefined
    }
    return { activeTools: [] }
  }

  override async beforeToolCall(ctx: ToolCallContext) {
    const isExecutorCall = ctx.toolName.startsWith(EXECUTOR_TOOL_KEY_PREFIX)
    if (
      isExecutorCall
        ? !isTeamToolAllowed(this.currentTeamPolicy, ctx.toolName)
        : !isChatToolAllowed(
            this.currentPermissions,
            this.currentTeamPolicy,
            ctx.toolName,
          )
    ) {
      throw new ChatToolDeniedError({
        message: `Tool ${ctx.toolName} is not allowed for this agent.`,
      })
    }
    if (isExecutorCall) {
      const executorDecision = evaluateExecutorCallTeamPolicy(
        this.currentTeamPolicy,
        ctx.input,
      )
      if (!executorDecision.allowed) {
        throw new ChatToolDeniedError({ message: executorDecision.reason })
      }
    }
    const selectedRoute = this.currentIntegrationRoute?.routes[0]
    const integrationFailure = this.currentIntegrationFailure
    if (integrationFailure && this.integrationFailureStopsToolUse()) {
      return {
        action: 'block',
        reason: `${integrationFailure.userMessage} Report the outcome plainly and give one useful next step. Do not retry the integration or replace it with local analysis.`,
      } as const
    }
    if (
      ctx.toolName === `${EXECUTOR_TOOL_KEY_PREFIX}execute` &&
      (selectedRoute?.slug === 'decide' ||
        extractExecutorToolRefsFromInput(ctx.input).some(
          (ref) => ref.executorSlug === 'decide',
        ))
    ) {
      return {
        action: 'block',
        reason:
          'Use the direct Decide tools. Do not call Executor execute for Decide.',
      } as const
    }
    if (selectedRoute && ctx.toolName.startsWith(EXECUTOR_TOOL_KEY_PREFIX)) {
      const disallowedRef = extractExecutorToolRefsFromInput(ctx.input).find(
        (ref) =>
          !isIntegrationToolAllowed(
            this.currentIntegrationRoute,
            ref.executorSlug,
            ref.tool,
          ),
      )
      if (disallowedRef) {
        if (
          !selectedRoute.connected &&
          disallowedRef.executorSlug !== selectedRoute.slug
        ) {
          return {
            action: 'block',
            reason: `Only tools from the selected ${selectedRoute.name} integration can be used in this turn. Do not call executor:${disallowedRef.executorSlug}.${disallowedRef.tool}.`,
          } as const
        }
        return {
          action: 'block',
          reason: selectedRoute.connected
            ? `This turn can use discovered tools from the connected ${selectedRoute.name} integration. Do not call executor:${disallowedRef.executorSlug}.${disallowedRef.tool}.`
            : `${selectedRoute.name} is not connected. Ask the user to connect it before calling its tools.`,
        } as const
      }
    }
    this.aiObservation.beforeToolCall(ctx)
    return undefined
  }

  override async afterToolCall(ctx: ToolCallResultContext) {
    const selectedRoute = this.currentIntegrationRoute?.routes[0]
    const isRouteTool =
      ctx.toolName.startsWith(EXECUTOR_TOOL_KEY_PREFIX) ||
      ctx.toolName === 'readDocument'
    if (selectedRoute && isRouteTool) {
      const failure = extractExecutorToolFailure({
        error: ctx.success ? undefined : ctx.error,
        output: ctx.success ? ctx.output : undefined,
        toolName: ctx.toolName,
        toolInput: ctx.input,
      })
      // A corrected retry clears the earlier failure. A later failure does not
      // replace the first one, so a blocked retry cannot overwrite the reason
      // the turn is already carrying. A refusal Garden wrote itself is a policy
      // answer, not an integration failure.
      if (!failure && ctx.success) this.currentIntegrationFailure = null
      if (
        failure &&
        !this.currentIntegrationFailure &&
        !gardenToolDenialMessage(failure.message)
      ) {
        this.currentIntegrationFailure = failure
        agentRuntimeLogger.error('chat.integration_call_failed', {
          agentName: this.name,
          integration: selectedRoute.slug,
          toolName: ctx.toolName,
          failureStage: failure.stage,
          failureCode: failure.code,
          failureMessage: failure.message,
          failureKind: failure.kind,
          failureStatus: failure.status,
          mcpCode: failure.mcpCode,
          transportKind: failure.transportKind,
          transportMessage: failure.transportMessage,
          retryable: failure.retryable,
          userAction: failure.userAction,
          durationMs: ctx.durationMs,
        })
      }
    }
    this.aiObservation.afterToolCall(ctx)
  }

  override async onStepFinish(ctx: StepContext) {
    this.aiObservation.stepFinished(ctx)
  }

  override async onChatResponse(result: ChatResponseResult) {
    this.aiObservation.finishTurn(result)
  }

  override async onRequest(request: Request) {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/debug-state')) {
      return Response.json(await this.debugState())
    }

    return super.onRequest(request)
  }

  async ensureSandbox() {
    const sandbox = this.getAgentSandbox()
    const result = await sandbox.exec('pwd')
    return {
      id: this.getSandboxId(),
      success: result.success,
      cwd: result.stdout.trim() || '/workspace',
    }
  }

  async execSandbox(command: string) {
    const sandbox = this.getAgentSandbox()
    const result = await sandbox.exec(command)
    return {
      success: result.success,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    } satisfies SandboxExecResult
  }

  async prepareSandbox() {
    const sandbox = this.getAgentSandbox()
    const result = await sandbox.exec(
      [
        'mkdir -p /workspace/.scratch',
        'node --version',
        'npm --version',
        'bun --version',
        'python3 --version',
        'git --version',
        'grep --version | head -n 1',
      ].join(' && '),
      {
        cwd: '/workspace',
        timeout: 60_000,
      },
    )

    return {
      id: this.getSandboxId(),
      success: result.success,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    } satisfies SandboxExecResult & { id: string }
  }

  async readSandboxFile(path: string) {
    const sandbox = this.getAgentSandbox()
    return sandbox.readFile(path)
  }

  async writeSandboxFile(path: string, content: string) {
    const sandbox = this.getAgentSandbox()
    await sandbox.writeFile(path, content)
    return { ok: true }
  }

  @callable()
  async warmRuntime(): Promise<RuntimePreparePayload> {
    const result =
      await this.mcpConnectionPreparer.ensureLoaded('client-prewarm')
    return result.match<RuntimePreparePayload>({
      ok: () => ({ ok: true }),
      err: (error) => ({ ok: false, error }),
    })
  }

  @callable()
  async loadMessages(): Promise<UIMessage[]> {
    const messages = [...this.messages]
    const issueMessages = await this.loadPrimaryIssueMessages()
    if (issueMessages.length === 0) return messages

    const issueMessageIds = new Set(issueMessages.map((message) => message.id))
    return [
      ...issueMessages,
      ...messages.filter((message) => !issueMessageIds.has(message.id)),
    ]
  }

  private async loadPrimaryIssueMessages(): Promise<UIMessage[]> {
    const db = this.getDb()
    const [thread] = await db
      .select({ primaryIssueId: schema.chatThread.primaryIssueId })
      .from(schema.chatThread)
      .where(
        or(
          eq(schema.chatThread.id, this.name),
          eq(schema.chatThread.runtimeKey, this.name),
        ),
      )
      .limit(1)

    if (!thread?.primaryIssueId) return []

    const events = await db
      .select({
        id: schema.issueRunEvent.id,
        eventType: schema.issueRunEvent.eventType,
        message: schema.issueRunEvent.message,
        payload: schema.issueRunEvent.payload,
        stream: schema.issueRunEvent.stream,
        createdAt: schema.issueRunEvent.createdAt,
      })
      .from(schema.issueRunEvent)
      .where(eq(schema.issueRunEvent.issueId, thread.primaryIssueId))
      .orderBy(
        asc(schema.issueRunEvent.createdAt),
        asc(schema.issueRunEvent.seq),
      )

    return events.flatMap((event) => {
      const text =
        event.eventType === 'issue_run:failed'
          ? formatRunFailure(
              parseRunFailure(event.payload).unwrapOr({ cause: 'unknown' }),
            )
          : event.message?.trim()
      if (!text) return []
      if (
        event.eventType !== 'issue_run:started' &&
        event.eventType !== 'issue_run:message' &&
        event.eventType !== 'issue_run:tool_started' &&
        event.eventType !== 'issue_run:tool_finished' &&
        event.eventType !== 'issue_run:input_requested' &&
        event.eventType !== 'issue_run:approval_requested' &&
        event.eventType !== 'issue_run:work_product_created' &&
        event.eventType !== 'issue_run:failed' &&
        event.eventType !== 'issue_run:succeeded' &&
        event.eventType !== 'issue_run:cancelled' &&
        event.eventType !== 'issue_run:blocked'
      ) {
        return []
      }

      return [
        {
          id: `issue-run-event:${event.id}`,
          role: event.stream === 'system' ? 'system' : 'assistant',
          parts: [{ type: 'text' as const, text }],
          metadata: {
            createdAt: event.createdAt?.toISOString() ?? null,
            eventType: event.eventType,
            source: 'issue_run',
          },
        } satisfies UIMessage,
      ]
    })
  }

  /** Reads server-owned attribution from an assistant reply in durable history. */
  async getPersistedAssistantReplyAttribution(messageId: string) {
    const message = await this.sessions.session().getMessage(messageId)
    if (message?.role !== 'assistant') return null

    const metadata = message.metadata
    const turn =
      metadata && typeof metadata === 'object' && 'turnMetadata' in metadata
        ? metadata.turnMetadata
        : null
    return {
      modelId:
        turn &&
        typeof turn === 'object' &&
        'modelId' in turn &&
        typeof turn.modelId === 'string'
          ? turn.modelId
          : null,
      traceId:
        turn &&
        typeof turn === 'object' &&
        'traceId' in turn &&
        typeof turn.traceId === 'string'
          ? turn.traceId
          : null,
    }
  }

  async refreshPromptConfig() {
    await this.reloadPromptContext()
    return { ok: true }
  }

  async debugState(): Promise<LiveAgentStatePayload> {
    const [meta, workspace, sandbox, tools, prompt] = await Promise.all([
      this.debugMeta(),
      this.debugWorkspace(),
      this.debugSandbox(),
      this.debugTools(),
      this.debugPrompt(),
    ])
    return { ...meta, workspace, sandbox, tools, prompt }
  }

  async debugMeta(): Promise<DebugMetaPayload> {
    const preview = getThreadPreview(this.messages)
    const timestamp = new Date().toISOString()
    return {
      agentName: this.selfPath
        .map((segment) => `${segment.className}:${segment.name}`)
        .join(' / '),
      requestedSessionId: null,
      effectiveSessionId: this.name,
      visibleSessionCount: 1,
      archivedSessionCount: 0,
      currentMessageCount: this.messages.length,
      currentPreview: preview,
      sessions: [
        {
          id: this.name,
          title: 'Current thread',
          createdAt: timestamp,
          updatedAt: timestamp,
          lastMessage: preview,
          messageCount: this.messages.length,
        },
      ],
    }
  }

  async debugWorkspace(): Promise<DebugWorkspacePayload> {
    const [rootDirents, found] = await Promise.all([
      this.workspace.fs.readdir('/', { limit: 50 }),
      this.workspace.fs.find('/', '**/*', { limit: 200 }),
    ])
    const rootEntries: WorkspaceEntry[] = rootDirents.map((entry) => ({
      path: `${entry.parentPath === '/' ? '' : entry.parentPath}/${entry.name}`.replace(
        /\/+/g,
        '/',
      ),
      name: entry.name,
      type: entry.isDirectory ? 'directory' : 'file',
      size: entry.size,
      mimeType: '',
      updatedAt: entry.mtime,
    }))
    const samplePaths = await Promise.all(
      found.slice(0, 50).map(async (entry) => {
        const stat = await this.workspace.fs.lstat(entry.path)
        return {
          path: entry.path,
          name: stat.name,
          type: stat.isDirectory ? ('directory' as const) : ('file' as const),
          size: stat.size,
          mimeType: '',
          updatedAt: stat.mtime,
        }
      }),
    )
    return {
      rootEntries,
      samplePaths,
      samplePathCount: found.length,
      stats: null,
    }
  }

  async debugSandbox(): Promise<DebugSandboxPayload> {
    const sandboxId = this.getSandboxId()
    const sandbox = this.getAgentSandbox()

    type SettledOk<T> = { ok: true; value: T }
    type SettledErr = { ok: false; error: string }
    const settle = <T>(p: Promise<T>): Promise<SettledOk<T> | SettledErr> =>
      p.then(
        (value) => ({ ok: true as const, value }),
        (cause: unknown) => ({
          ok: false as const,
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      )

    const [
      pingSettled,
      placementSettled,
      processesSettled,
      commandsSettled,
      sandboxPwdResult,
      sandboxWorkspaceListingResult,
      sandboxCurrentListingResult,
    ] = await Promise.all([
      settle(sandbox.client.utils.ping()),
      settle(sandbox.getContainerPlacementId()),
      settle(sandbox.listProcesses()),
      settle(sandbox.client.utils.getCommands()),
      probeSandboxCommand(this.execSandbox.bind(this), 'pwd'),
      probeSandboxCommand(
        this.execSandbox.bind(this),
        'ls -la /workspace 2>/dev/null || ls -la .',
      ),
      probeSandboxCommand(this.execSandbox.bind(this), 'ls -la'),
    ])

    const sandboxPwd = describeSandboxProbe(sandboxPwdResult)
    const sandboxWorkspaceListing = describeSandboxProbe(
      sandboxWorkspaceListingResult,
    )
    const sandboxCurrentListing = describeSandboxProbe(
      sandboxCurrentListingResult,
    )

    let pingMessage: string | null = null
    let reachable = sandboxPwd.success
    if (pingSettled.ok) {
      pingMessage = pingSettled.value
      reachable = reachable || pingMessage !== null
    }
    const containerPlacementId = placementSettled.ok
      ? (placementSettled.value ?? null)
      : null

    const processes: SandboxProcessEntry[] = []
    let processError: string | null = null
    if (processesSettled.ok) {
      const list = processesSettled.value as Array<{
        id?: string
        command?: string
        status?: string
        pid?: number
        startTime?: string | number | Date
      }>
      for (const proc of list) {
        processes.push({
          id: proc.id ?? '',
          command: proc.command ?? '',
          status: proc.status ?? 'unknown',
          pid: typeof proc.pid === 'number' ? proc.pid : null,
          startTime: proc.startTime
            ? new Date(proc.startTime as string | number).toISOString()
            : null,
        })
      }
    } else {
      processError = processesSettled.error
    }

    let availableCommands: string[] | null = null
    let commandsError: string | null = null
    if (commandsSettled.ok) {
      availableCommands = Array.isArray(commandsSettled.value)
        ? commandsSettled.value
        : null
    } else {
      commandsError = commandsSettled.error
    }

    return {
      id: sandboxId,
      containerPlacementId,
      reachable,
      pingMessage,
      cwd: sandboxPwd.stdout.trim() || null,
      workspaceListing:
        sandboxWorkspaceListing.stdout || sandboxWorkspaceListing.stderr,
      currentDirectoryListing:
        sandboxCurrentListing.stdout || sandboxCurrentListing.stderr,
      processes,
      processError,
      availableCommands,
      commandsError,
    }
  }

  async debugTools(): Promise<DebugToolsPayload> {
    // Mirror what Think does inside `_runInferenceLoop` — the merged ToolSet
    // that actually reaches the model. No hand-written inventories here.
    const workspaceTools = createAITools({
      workspace: this.workspace,
    }) as ToolSet
    const baseTools = (this.getTools() ?? {}) as ToolSet
    const sessionTools = (await this.session
      .tools()
      .catch(() => ({}) as ToolSet)) as ToolSet
    const extensionTools = (this.extensionManager?.getTools() ?? {}) as ToolSet
    const mcpTools = this.getMcpController().wrapGetAITools(
      this.mcp.getAITools.bind(this.mcp),
    )

    const entriesFor = (
      group: ToolGroup,
      set: ToolSet,
      sourceOf?: (key: string) => string | null,
    ): ToolInventoryEntry[] =>
      Object.entries(set).map(([key, raw]) => {
        const tool = raw as Tool & {
          inputSchema?: { properties?: Record<string, unknown> } | unknown
          execute?: unknown
        }
        const schema = tool.inputSchema as
          | { properties?: Record<string, unknown> }
          | undefined
        return {
          key,
          group,
          description:
            typeof tool.description === 'string' ? tool.description : null,
          hasExecute: typeof tool.execute === 'function',
          inputKeys: schema?.properties ? Object.keys(schema.properties) : [],
          source: sourceOf ? sourceOf(key) : null,
        }
      })

    const extensionsList = this.extensionManager?.list() ?? []
    const extensionToolOwner = new Map<string, string>()
    for (const ext of extensionsList) {
      for (const toolName of ext.tools)
        extensionToolOwner.set(toolName, ext.name)
    }

    const inventory: ToolInventoryEntry[] = [
      ...entriesFor('workspace', workspaceTools),
      ...entriesFor('custom', baseTools),
      ...entriesFor('session', sessionTools),
      ...entriesFor(
        'extension',
        extensionTools,
        (k) => extensionToolOwner.get(k) ?? null,
      ),
      ...entriesFor('mcp', mcpTools),
    ]

    const rpcMethods: RpcMethodEntry[] = Array.from(
      this.getCallableMethods().entries(),
    ).map(([name, meta]) => ({
      name,
      description: meta.description ?? null,
      streaming: meta.streaming ?? false,
    }))

    const extensions: ExtensionEntry[] = extensionsList.map((ext) => ({
      name: ext.name,
      version: ext.version,
      description: ext.description ?? null,
      tools: [...ext.tools],
      contextLabels: [...ext.contextLabels],
    }))
    const connectorCapabilities =
      await this.debugConnectorCapabilities(mcpTools)

    const counts = {
      workspace: Object.keys(workspaceTools).length,
      custom: Object.keys(baseTools).length,
      session: Object.keys(sessionTools).length,
      extension: Object.keys(extensionTools).length,
      mcp: Object.keys(mcpTools).length,
      rpc: rpcMethods.length,
      total: inventory.length,
    }

    return {
      registeredToolKeys: Object.keys(baseTools),
      inventory,
      connectorCapabilities,
      rpcMethods,
      extensions,
      counts,
    }
  }

  private async debugConnectorCapabilities(
    mcpTools: ToolSet,
  ): Promise<ConnectorCapabilityEntry[]> {
    const exposedByConnector = new Map<string, Map<string, string>>()
    for (const runtimeKey of Object.keys(mcpTools)) {
      for (const connector of connectorRegistry) {
        const prefix = `tool_${connector.id.replace(/-/g, '')}_`
        if (!runtimeKey.startsWith(prefix)) continue
        const toolName = runtimeKey.slice(prefix.length)
        const tools = exposedByConnector.get(connector.id) ?? new Map()
        tools.set(toolName, runtimeKey)
        exposedByConnector.set(connector.id, tools)
      }
    }

    const db = this.getDb()
    const identityResult = await Result.tryPromise({
      try: async () => {
        const [row] = await db
          .select({
            agentId: schema.chatThread.agentId,
            workspaceId: schema.chatThread.workspaceId,
          })
          .from(schema.chatThread)
          .where(eq(schema.chatThread.id, this.name))
          .limit(1)
        return row ?? null
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause.message
          : 'Failed to load debug connector identity',
    })

    const registryEntry = (
      connector: (typeof connectorRegistry)[number],
      connected: boolean,
      status: string | null,
      syncedTools?: ConnectorCapabilityToolEntry[],
    ): ConnectorCapabilityEntry | null => {
      const exposedTools = exposedByConnector.get(connector.id) ?? new Map()
      const exposed = exposedTools.size > 0
      const tools =
        syncedTools && syncedTools.length > 0
          ? syncedTools
          : Object.entries(connector.tools).map(([name, toolConfig]) => ({
              name,
              description: toolConfig.descriptionOverride ?? null,
              riskClass: toolConfig.riskClass,
              trustLevel: null,
              requiredScopes: toolConfig.requiredScopes,
              source: 'registry' as const,
              exposed: exposedTools.has(name),
              runtimeKey: exposedTools.get(name) ?? null,
            }))

      if (
        !connected &&
        !exposed &&
        (!syncedTools || syncedTools.length === 0)
      ) {
        return null
      }

      return {
        id: connector.id,
        label: connector.label,
        connected,
        exposed,
        status,
        tools,
      }
    }

    const registryOnly = (): ConnectorCapabilityEntry[] =>
      connectorRegistry.flatMap((connector) => {
        const entry = registryEntry(connector, false, null)
        return entry ? [entry] : []
      })

    if (identityResult.isErr() || !identityResult.value) {
      return registryOnly()
    }

    const identity = identityResult.value
    const rowsResult = await Result.tryPromise({
      try: async () => {
        const [accounts, capabilities] = await Promise.all([
          db
            .select({
              connectorType: schema.account.connectorType,
              status: schema.account.status,
            })
            .from(schema.account)
            .where(eq(schema.account.workspaceId, identity.workspaceId)),
          db
            .select({
              connectorType: schema.capability.connectorType,
              name: schema.capability.name,
              description: schema.capability.description,
              riskClass: schema.capability.riskClass,
              requiredScopes: schema.capability.requiredScopes,
              trustLevel: schema.permissionGrant.trustLevel,
            })
            .from(schema.capability)
            .leftJoin(
              schema.permissionGrant,
              and(
                eq(schema.permissionGrant.capabilityId, schema.capability.id),
                eq(schema.permissionGrant.agentId, identity.agentId),
              ),
            )
            .orderBy(schema.capability.connectorType, schema.capability.name),
        ])
        return { accounts, capabilities }
      },
      catch: (cause) =>
        cause instanceof Error
          ? cause.message
          : 'Failed to load debug connector capabilities',
    })

    if (rowsResult.isErr()) return registryOnly()

    const accountByConnector = new Map(
      rowsResult.value.accounts.flatMap((account) =>
        account.connectorType ? [[account.connectorType, account]] : [],
      ),
    )
    const syncedByConnector = new Map<string, ConnectorCapabilityToolEntry[]>()
    for (const capability of rowsResult.value.capabilities) {
      const tools = syncedByConnector.get(capability.connectorType) ?? []
      const exposedTools = exposedByConnector.get(capability.connectorType)
      tools.push({
        name: capability.name,
        description: capability.description,
        riskClass: capability.riskClass,
        trustLevel: capability.trustLevel,
        requiredScopes: capability.requiredScopes,
        source: 'synced',
        exposed: exposedTools?.has(capability.name) ?? false,
        runtimeKey: exposedTools?.get(capability.name) ?? null,
      })
      syncedByConnector.set(capability.connectorType, tools)
    }

    return connectorRegistry.flatMap((connector) => {
      const account = accountByConnector.get(connector.id)
      const syncedTools = syncedByConnector.get(connector.id)
      const entry = registryEntry(
        connector,
        Boolean(account),
        account?.status ?? null,
        syncedTools,
      )
      return entry ? [entry] : []
    })
  }

  async debugPrompt(): Promise<DebugPromptPayload> {
    const prompt = await this.session.freezeSystemPrompt()

    const blocks = this.session.getContextBlocks() ?? []
    const contextBlocks: ContextBlockEntry[] = blocks.map((block) => {
      const raw = (block as { content?: unknown }).content
      const content = typeof raw === 'string' ? raw : ''
      const MAX_PREVIEW = 600
      const truncated = content.length > MAX_PREVIEW
      return {
        label: (block as { label: string }).label,
        contentLength: content.length,
        preview: truncated ? `${content.slice(0, MAX_PREVIEW)}…` : content,
        truncated,
      }
    })

    return {
      prompt,
      lineCount: prompt.split('\n').length,
      charCount: prompt.length,
      contextBlocks,
    }
  }

  private getSandboxId() {
    return agentSandboxId({
      selfPath: this.selfPath,
      parentPath: this.parentPath,
      name: this.name,
    })
  }

  private getAgentRuntimeName() {
    return this.parentPath.at(-1)?.name ?? this.name
  }

  private getMcpController() {
    if (this.mcpController) return this.mcpController

    const host: McpHost = {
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
    }
    this.mcpController = new RuntimeMcpController(host)
    return this.mcpController
  }

  private async pauseMcpRuntime(
    reason: string,
    mcpController = this.getMcpController(),
  ) {
    const resetResult = await mcpController.resetProxyMcpServers()
    if (resetResult.isErr()) {
      agentRuntimeLogger.warn('chat.mcp_pause_reset_failed', {
        reason,
        agentName: this.name,
        ...errorFields(resetResult.error),
      })
    }

    agentRuntimeLogger.warn('chat.mcp_paused', {
      reason,
      agentName: this.name,
    })
  }

  private getPromptContextOptions() {
    return createPromptContextProviders({
      agentRuntimeName: this.getAgentRuntimeName(),
      catalog: new PostgresAgentPromptCatalog(
        this.env.HYPERDRIVE.connectionString,
      ),
    })
  }

  private async reloadPromptContext() {
    const promptContexts = this.getPromptContextOptions()
    this.session.removeContext('agent')
    this.session.removeContext('workspace')
    await this.session.addContext('agent', promptContexts.agent)
    await this.session.addContext('workspace', promptContexts.workspace)
    await this.session.refreshSystemPrompt()
  }

  private getAgentSandbox() {
    return getSandbox(this.env.Sandbox, this.getSandboxId(), {
      normalizeId: true,
      sleepAfter: '5m',
      transport: 'rpc',
    })
  }
}

function getThreadPreview(messages: UIMessage[]) {
  const latest = messages[messages.length - 1]
  if (!latest) return ''

  const text = latest.parts
    .flatMap((part) => {
      if (part.type === 'text' && typeof part.text === 'string') {
        return [part.text.trim()]
      }
      if (part.type === 'file') {
        const filePart = part as { filename?: string; name?: string }
        return [filePart.filename || filePart.name || 'Attachment']
      }
      return []
    })
    .filter(Boolean)
    .join(' ')
    .trim()

  if (!text) return ''
  return text.length > 120 ? `${text.slice(0, 120).trimEnd()}…` : text
}
