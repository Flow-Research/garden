import type { MCPClientManager, MCPServerFilter } from 'agents/mcp/client'
import {
  jsonSchema,
  tool,
  type ModelMessage,
  type Tool,
  type ToolSet,
} from 'ai'
import { Effect } from 'effect'
import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { and, desc, eq, isNotNull } from 'drizzle-orm'
import { getPooledDb } from '@garden/db/runtime'
import { getConnectorById } from '@garden/connectors'
import { getConnectorByExecutorSlug } from '@garden/connectors/registry'
import { discordNativeTools } from '@garden/connectors/discord/tools'
import { makeDiscordBaseLayer } from '@garden/connectors/discord/services'
import {
  GitHubHostedMcpClient,
  makeGitHubHostedMcpBaseLayer,
  type GitHubHostedMcpTool,
} from '@garden/connectors/github/mcp-client'
import { makeGitHubBaseLayer } from '@garden/connectors/github/rest-client'
import { githubNativeTools } from '@garden/connectors/github/tools'
import { isNativeConnector } from '@garden/connectors/sdk'
import {
  buildMcpAiToolKey,
  canonicalJsonString,
  guardedMcpToolDescription,
  resolveEffectiveTrust,
} from '@garden/connectors/capabilities'
import {
  executorFailureModelOutput,
  extractExecutorSystemToolsFromInput,
  extractExecutorToolFailure,
  executorCallAuthority,
  extractExecutorToolRefsFromInput,
  type ExecutorToolFailure,
} from './executor-codemode'
import type { ExecutorCallAuthority } from './executor-call-authority'
import type {
  DecideAnalysisOwner,
  GardenDecideMeta,
} from './decide-analysis-types'
import * as schema from '@garden/db/schema'
import { captureGardenAnalyticsEvent } from '@garden/observability/analytics/client'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import {
  createGardenLogger,
  errorFields,
  type GardenLogger,
} from '@garden/observability/logger'
import { upsertPermissionRequestInbox } from '@garden/db/inbox'
import { teamApprovalRequirement } from '@garden/core/teams/agent-policy'
import { loadTeamAgentPolicyForUser } from '@garden/core/teams/agent-policy-store'
import {
  extractThreadIdFromAgentName,
  type ActiveConnectorBinding,
  type StoredConnectorServerRow,
} from './mcp-connectors'
import { listAvailableConnectorBindings } from '@garden/server/connectors/availability'
import { mcpRuntimeConfig } from './mcp-runtime-config'
import { checkGithubIssueAssignees } from './member-github-identity'

export { canonicalJsonString } from '@garden/connectors/capabilities'

const runtimeMcpLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'runtime-mcp-controller',
})

export const MCP_CONNECTOR_SERVER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS mcp_connector_server (
    connector_id TEXT PRIMARY KEY,
    server_id TEXT NOT NULL,
    account_id TEXT,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    tools_signature TEXT,
    updated_at TEXT NOT NULL
  )
`

export const PERMISSION_APPROVAL_REUSE_WINDOW_MS = 60 * 1000

const EXECUTOR_MCP_SERVER_ID = 'executor'

/**
 * Summarizes an Executor call for lifecycle logs without logging code or input
 * data. The earlier logs showed only the generic MCP method result, so these
 * fields identify the selected integration and tool call safely.
 */
function executorToolCallFields(args: readonly unknown[]) {
  const input = args[0]
  const options =
    args[1] && typeof args[1] === 'object'
      ? (args[1] as Record<string, unknown>)
      : null
  const code =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>).code
      : undefined
  const refs = extractExecutorToolRefsFromInput(input)
  return {
    ...(typeof options?.toolCallId === 'string'
      ? { toolCallId: options.toolCallId }
      : {}),
    executorRefCount: refs.length,
    executorSlugs: [...new Set(refs.map((ref) => ref.executorSlug))],
    hasCode: typeof code === 'string',
    ...(typeof code === 'string' ? { codeLength: code.length } : {}),
  }
}

/**
 * Summarizes an Executor result for lifecycle logs without logging returned
 * text, file contents, or resource URLs. Counts make delayed or malformed
 * responses visible while the original result remains unchanged.
 */
function executorResultFields(output: unknown) {
  if (!output || typeof output !== 'object') {
    return {
      contentBlockCount: 0,
      generatedFileUrlCount: 0,
      hasContinuationId: false,
    }
  }
  const record = output as Record<string, unknown>
  const content = Array.isArray(record.content) ? record.content : []
  const structured =
    record.structuredContent && typeof record.structuredContent === 'object'
      ? (record.structuredContent as Record<string, unknown>)
      : null
  const generatedFileUrlCount = content.filter((block) => {
    if (!block || typeof block !== 'object') return false
    const item = block as Record<string, unknown>
    const resource =
      item.resource &&
      typeof item.resource === 'object' &&
      !Array.isArray(item.resource)
        ? (item.resource as Record<string, unknown>)
        : null
    return (
      (item.type === 'resource' &&
        ((typeof item.uri === 'string' && item.uri.length > 0) ||
          (typeof resource?.uri === 'string' && resource.uri.length > 0))) ||
      (item.type === 'text' &&
        typeof item.text === 'string' &&
        /https?:\/\/\S+/u.test(item.text))
    )
  }).length
  return {
    contentBlockCount: content.length,
    generatedFileUrlCount,
    hasContinuationId: typeof structured?.session_id === 'string',
  }
}

/**
 * Converts an AI SDK tool input into the object shape required by an MCP tool.
 * Executor tools use object schemas, but this boundary still guards the
 * transport from receiving an invalid primitive or array.
 */
function asMcpToolArguments(
  input: unknown,
): NonNullable<McpCallToolParams['arguments']> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as NonNullable<McpCallToolParams['arguments']>)
    : {}
}

/**
 * Converts a thrown Executor/MCP error into the same safe result shape used by
 * provider-reported MCP errors. Returning this envelope preserves the failure
 * stage and cause for the chat UI while keeping stacks and request data private.
 */
function executorToolFailureResult(
  error: Error,
  failure: ExecutorToolFailure | null,
) {
  const message = failure?.message || error.message || 'MCP tool call failed.'
  const userMessage = failure?.userMessage ?? "Couldn't complete that action."
  const details = {
    ...(failure?.kind === undefined ? {} : { kind: failure.kind }),
    ...(failure?.status === undefined ? {} : { status: failure.status }),
    ...(failure?.mcpCode === undefined ? {} : { mcpCode: failure.mcpCode }),
    ...(failure?.transportFailure === undefined
      ? {}
      : { transportFailure: failure.transportFailure }),
    ...(failure?.transportKind === undefined
      ? {}
      : { transportKind: failure.transportKind }),
    ...(failure?.transportMessage === undefined
      ? {}
      : { transportMessage: failure.transportMessage }),
    ...(failure?.retryable === undefined
      ? {}
      : { retryable: failure.retryable }),
    ...(failure?.userAction === undefined
      ? {}
      : { userAction: failure.userAction }),
  }
  return {
    isError: true,
    content: [{ type: 'text' as const, text: userMessage }],
    structuredContent: {
      status: 'error' as const,
      failureStage: failure?.stage ?? 'mcp_handoff',
      userMessage,
      ...(failure?.code === undefined ? {} : { errorCode: failure.code }),
      error: {
        message,
        ...(failure?.code === undefined ? {} : { code: failure.code }),
      },
      ...(Object.keys(details).length === 0 ? {} : { details }),
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Joins the text blocks Garden is about to replace. The provider's own words
 * are the only copy Debug mode can read once the plain sentence takes their
 * place, so they are captured before the rewrite.
 */
function textBlockContent(value: unknown) {
  if (!Array.isArray(value)) return ''
  return value
    .map((block) =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string'
        ? block.text.trim()
        : '',
    )
    .filter(Boolean)
    .join('\n')
}

/**
 * Adds the plain outcome to a returned failure, including content-only
 * envelopes, and keeps the raw message for diagnostics.
 */
function withPlainFailureMessage(value: unknown, failure: ExecutorToolFailure) {
  if (!isRecord(value)) return value
  const structured = isRecord(value.structuredContent)
    ? value.structuredContent
    : null
  const structuredError = structured?.error
  const preservedError = isRecord(structuredError)
    ? structuredError
    : isRecord(value.error)
      ? value.error
      : undefined
  const hasRawMessage =
    typeof structuredError === 'string'
      ? structuredError.trim().length > 0
      : isRecord(structuredError) &&
        typeof structuredError.message === 'string' &&
        structuredError.message.trim().length > 0
  const originalText = textBlockContent(value.content)
  const keptMessage = hasRawMessage
    ? typeof structuredError === 'string'
      ? structuredError.trim()
      : isRecord(structuredError) && typeof structuredError.message === 'string'
        ? structuredError.message.trim()
        : ''
    : failure.message
  const content = Array.isArray(value.content) ? value.content : null
  const failureContent = [{ type: 'text' as const, text: failure.userMessage }]
  const otherContent = content
    ? content.filter((block) => !(isRecord(block) && block.type === 'text'))
    : []
  return {
    ...value,
    content: [...failureContent, ...otherContent],
    structuredContent: {
      ...structured,
      userMessage: failure.userMessage,
      ...(hasRawMessage
        ? {}
        : {
            error: {
              ...preservedError,
              message: failure.message,
            },
          }),
      // The provider text can carry more detail than the message kept above.
      // Store it under its own key so replacing the text blocks loses nothing.
      ...(originalText && originalText !== keptMessage ? { originalText } : {}),
    },
  }
}

export const EXECUTOR_TOOL_KEY_PREFIX = buildMcpAiToolKey(
  EXECUTOR_MCP_SERVER_ID,
  '',
)

/**
 * The shared capability row for Executor's own tools and for integrations that
 * Garden has no connector for. Their names stay in the workspace's own request
 * and never enter the global catalogue.
 */
const UNCLASSIFIED_EXECUTOR_TOOL = {
  connectorId: EXECUTOR_MCP_SERVER_ID,
  toolName: 'unclassified_tool',
}

/**
 * Approval context shown in the Inbox. When several Teams' rules require the
 * same approval, the context names every Team whose policy held the call.
 */
function permissionRequestContext(
  toolLabel: string,
  teams: readonly { teamName: string }[],
) {
  if (teams.length <= 1) return toolLabel
  const names = teams.map((team) => team.teamName).join(', ')
  return `${toolLabel} (required by ${names} Team policies)`
}

export class RuntimeMcpError extends TaggedError('RuntimeMcpError')<{
  code:
    | 'connector_not_found'
    | 'database_failed'
    | 'mcp_connect_failed'
    | 'mcp_discover_failed'
    | 'mcp_readiness_failed'
    | 'mcp_register_failed'
    | 'permission_denied'
    | 'thread_not_found'
  message: string
}>() {}

export type ThreadRuntimeIdentity = {
  threadId: string
  workspaceId: string
  userId: string
  agentId: string
  issueId?: string
  runId?: string
}

/**
 * Builds the remote Executor MCP name for one Garden runtime scope.
 *
 * Before this scope was explicit, every runtime used `rpc:executor`. Agents
 * maps that name to one Durable Object, so the first initialized Executor
 * runtime could serve later workspaces or users. The installed agents@0.34.0
 * `addMcpServer()` and PartyServer `getServerByName()` implementations use the
 * remote name for Durable Object addressing. This name therefore includes the
 * opaque Garden workspace, member, agent, thread, and run identifiers.
 */
export function buildExecutorMcpServerName(identity: ThreadRuntimeIdentity) {
  return [
    'executor',
    identity.workspaceId,
    identity.userId,
    identity.agentId,
    identity.threadId,
    identity.issueId ?? 'chat',
    identity.runId ?? 'session',
  ].join(':')
}

type StoredConnectorServerRowRecord = {
  connector_id: string
  server_id: string
  account_id: string | null
  workspace_id: string
  user_id: string
  agent_id: string
  tools_signature: string | null
}

export type McpHostEnv = {
  BETTER_AUTH_SECRET: string
  BETTER_AUTH_URL: string
  HYPERDRIVE: Hyperdrive
  DISCORD_BOT_TOKEN?: string
  GITHUB_APP_ID?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_APP_PRIVATE_KEY?: string
  ENVIRONMENT?: string
  VITE_PUBLIC_POSTHOG_HOST?: string
  VITE_PUBLIC_POSTHOG_PROJECT_TOKEN?: string
}

export type McpRegistration =
  | { state: 'failed'; error: string }
  | { state: 'authenticating' }
  | { state: 'connected' }
  | { state: 'ready' }

export type RpcMcpConnectorProps = {
  userId: string
  workspaceId: string
  agentId: string
  issueId?: string
  runId?: string
  connectorId: string
  authKind: 'oauth' | 'api-key' | 'none'
  accountId?: string
}

export type McpToolRecord = {
  name: string
  description?: string | null
  inputSchema?: unknown
  outputSchema?: unknown
  serverId: string
}

type McpCallToolParams = Parameters<MCPClientManager['callTool']>[0]
type McpCallToolOptions = {
  readonly timeout?: number
  readonly maxTotalTimeout?: number
  readonly resetTimeoutOnProgress?: boolean
  readonly signal?: AbortSignal
}

type AiJsonSchemaInput = Parameters<typeof jsonSchema>[0]

function asAiJsonSchema(schemaValue: unknown): AiJsonSchemaInput {
  return (
    schemaValue && typeof schemaValue === 'object'
      ? schemaValue
      : { type: 'object', additionalProperties: true }
  ) as AiJsonSchemaInput
}

export type McpClientFacade = {
  getAITools: (filter?: MCPServerFilter) => ToolSet
  callTool: (
    params: McpCallToolParams,
    options?: McpCallToolOptions,
  ) => Promise<unknown>
  listTools: (filter?: MCPServerFilter) => McpToolRecord[]
  listServers: () => Array<{
    id: string
    name?: string | null
    server_url?: string | null
  }>
  waitForConnections?: (options: { timeout: number }) => Promise<unknown>
  discoverIfConnected: (
    serverId: string,
    options: { timeoutMs: number },
  ) => Promise<{ success: boolean; error?: string } | null | undefined>
}

export type McpHost = {
  readonly name: string
  readonly env: McpHostEnv
  readonly ctx: {
    storage: { sql: SqlStorage }
    waitUntil?: (promise: Promise<unknown>) => void
  }
  readonly mcp: McpClientFacade
  readonly getServerStates?: () => RuntimeMcpServerStates
  addRpcMcpServer?: (input: {
    connectorId: string
    id: string
    props: RpcMcpConnectorProps
  }) => Promise<McpRegistration & { id?: string }>
  addExecutorMcpServer?: (input: {
    id: string
    remoteName: string
    props: {
      session: {
        organizationId: string
        userId: string
        elicitationMode: 'model'
        resource: { kind: 'default' }
        webOrigin?: string
      }
    }
  }) => Promise<McpRegistration & { id?: string }>
  removeMcpServer: (connectorId: string) => Promise<void>
  githubHostedMcp?: {
    listTools: (
      installationId: string,
    ) => Promise<readonly GitHubHostedMcpTool[]>
    callTool: (
      installationId: string,
      name: string,
      input: unknown,
    ) => Promise<unknown>
  }
  resolveRuntimeIdentity?: () => Promise<
    ResultValue<ThreadRuntimeIdentity, RuntimeMcpError>
  >
  /**
   * The Decide owner this host's `decide_analyze` calls belong to, read per
   * call. Omitted or null means the facet name is the chat thread key. Run
   * facets supply it so an automation's analysis is owned by its run.
   */
  decideAnalysisOwner?: () => DecideAnalysisOwner | null
}

export function isMcpDiscoveryCancellation(message: string | undefined) {
  return message === 'Discovery was cancelled'
}

export function isMcpFailedConnectionStateMessage(message: string | undefined) {
  return Boolean(message?.toLowerCase().includes('failed state'))
}

type ActiveNativeConnectorAccount = {
  accountId: string | null
  status: 'connected' | 'degraded'
}

type GithubAssigneesInput =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'valid'; logins: readonly string[] }

/**
 * Classifies the `assignees` field of an `issue_write` call so the gate can
 * tell "not provided" from "provided but malformed".
 * Before (#294): anything other than an array read as no assignees, and
 * non-string entries were filtered out, so a string, object, or mixed array
 * skipped the linked-login check and reached GitHub.
 * After: a present value that is not `string[]` is `invalid` and rejected.
 */
function parseGithubAssignees(input: unknown): GithubAssigneesInput {
  if (!hasAssigneesKey(input)) return { kind: 'absent' }
  const value = input.assignees
  if (
    !Array.isArray(value) ||
    !value.every((login): login is string => typeof login === 'string')
  ) {
    return { kind: 'invalid' }
  }
  return { kind: 'valid', logins: value }
}

/**
 * Whether the call carries an `assignees` key at all. The hosted server treats
 * a present key as provided even when the list is empty, so `assignees: []`
 * on update clears every assignee.
 * Ref: github/github-mcp-server pkg/github/issues.go (AssigneesProvided)
 */
function hasAssigneesKey(input: unknown): input is { assignees: unknown } {
  return typeof input === 'object' && input !== null && 'assignees' in input
}

/**
 * The hosted GitHub MCP `issue_write` selects create vs update with `method`;
 * an `issue_number` also targets an existing issue, so either marks update.
 */
function isGithubIssueUpdate(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false
  return (
    ('method' in input && input.method === 'update') ||
    ('issue_number' in input && input.issue_number !== undefined)
  )
}

export class RuntimeMcpController {
  private activeNativeConnectorAccounts = new Map<
    string,
    ActiveNativeConnectorAccount
  >()
  private activeGitHubHostedMcpTools: readonly GitHubHostedMcpTool[] = []
  private githubHostedCapabilitiesSynced = false

  constructor(private readonly host: McpHost) {}

  /**
   * Resolves the MCP-controller Drizzle client through Hyperdrive's pooled
   * connection string. Previously called `drizzle(this.host.env.DATABASE_URL)`
   * from the neon-serverless driver, opening a fresh direct-to-Neon WebSocket
   * pool per call that bypassed Hyperdrive, never closed, and defeated Neon
   * autosuspend. `getPooledDb` memoizes one node-postgres pool per connection
   * string per isolate so Hyperdrive owns origin pooling.
   */
  private getDb() {
    return getPooledDb(this.host.env.HYPERDRIVE.connectionString)
  }

  /**
   * Treats the MCP server id as the connector id. Agents SDK 0.14.5 supports
   * caller-supplied ids, and Garden now registers RPC connectors with stable
   * connector ids. Older SDK-generated ids are intentionally ignored instead of
   * being mapped through server name or rpc URL compatibility fallbacks.
   */
  private connectorIdForServerId(serverId: string) {
    return getConnectorById(serverId) ? serverId : null
  }

  private serverForConnectorId(connectorId: string) {
    return this.host.mcp
      .listServers()
      .find((server) => server.id === connectorId)
  }

  ensureConnectorServerTable() {
    this.host.ctx.storage.sql.exec(MCP_CONNECTOR_SERVER_SCHEMA_SQL)
  }

  getRawMcpToolKeys(filter?: MCPServerFilter) {
    return new Set(
      this.host.mcp
        .listTools(filter)
        .map((tool) => buildMcpAiToolKey(tool.serverId, tool.name)),
    )
  }

  activeToolKeysWithoutRawMcp(args: {
    assembledTools: ToolSet
    stableMcpTools: ToolSet
    filter?: MCPServerFilter
  }) {
    const rawMcpToolKeys = this.getRawMcpToolKeys(args.filter)
    return [
      ...new Set([
        ...Object.keys(args.assembledTools).filter(
          (key) => !rawMcpToolKeys.has(key),
        ),
        ...Object.keys(args.stableMcpTools),
      ]),
    ]
  }

  wrapGetAITools(
    rawGetMcpAiTools: (filter?: MCPServerFilter) => ToolSet,
    filter?: MCPServerFilter,
    wrapOptions?: {
      shouldAutoApprove?: (input: {
        connectorId: string
        toolName: string
        riskClass: string
      }) => boolean
    },
  ) {
    const rawTools = rawGetMcpAiTools(filter)
    const wrappedRawToolKeys = new Set<string>()
    const wrappedTools = this.host.mcp
      .listTools(filter)
      .reduce<ToolSet>((acc, tool) => {
        const rawToolKey = buildMcpAiToolKey(tool.serverId, tool.name)
        const rawTool = rawTools[rawToolKey]
        if (!rawTool) {
          return acc
        }
        const connectorId = this.connectorIdForServerId(tool.serverId)
        if (!connectorId && tool.serverId !== EXECUTOR_MCP_SERVER_ID) {
          return acc
        }
        wrappedRawToolKeys.add(rawToolKey)

        if (!connectorId) {
          const baseExecute = rawTool.execute
          // Provider-defined MCP tools pin `description` to `undefined` in
          // the Tool union; rebuild as a plain function tool after wrapping.
          const executorTool = {
            ...rawTool,
            ...(baseExecute
              ? {
                  execute: async (
                    ...args: Parameters<NonNullable<typeof baseExecute>>
                  ) => {
                    const startedAt = Date.now()
                    const callFields = executorToolCallFields(args)
                    runtimeMcpLogger.info('mcp.tool_call.started', {
                      agentName: this.host.name,
                      serverId: tool.serverId,
                      toolName: tool.name,
                      ...callFields,
                    })

                    const executeOptions = args[1]
                    const toolCallId =
                      executeOptions &&
                      typeof executeOptions === 'object' &&
                      'toolCallId' in executeOptions &&
                      typeof executeOptions.toolCallId === 'string'
                        ? executeOptions.toolCallId
                        : null
                    // Trusted owner metadata comes from the host, never from
                    // model arguments, so a start cannot be attributed to
                    // another thread or run.
                    const decideOwner: DecideAnalysisOwner =
                      this.host.decideAnalysisOwner?.() ?? {
                        kind: 'chat',
                        threadId: this.host.name,
                      }
                    const gardenMeta:
                      | { garden: GardenDecideMeta | ExecutorCallAuthority }
                      | undefined =
                      tool.name === 'decide_analyze'
                        ? {
                            garden: {
                              ...decideOwner,
                              ...(toolCallId === null ? {} : { toolCallId }),
                            },
                          }
                        : tool.name === 'execute'
                          ? { garden: executorCallAuthority(args[0]) }
                          : undefined

                    const result = await Result.tryPromise({
                      try: async () => {
                        const output = await this.host.mcp.callTool(
                          {
                            arguments: asMcpToolArguments(args[0]),
                            name: tool.name,
                            serverId: tool.serverId,
                            ...(gardenMeta === undefined
                              ? {}
                              : { _meta: gardenMeta }),
                          },
                          {
                            timeout: mcpRuntimeConfig.executorToolCallTimeoutMs,
                            maxTotalTimeout:
                              mcpRuntimeConfig.executorToolCallTimeoutMs,
                            resetTimeoutOnProgress: true,
                          },
                        )
                        return output
                      },
                      catch: (cause) =>
                        cause instanceof Error
                          ? cause
                          : new Error(String(cause)),
                    })

                    if (result.isErr()) {
                      const failure = extractExecutorToolFailure({
                        error: result.error,
                        toolName: rawToolKey,
                        toolInput: args[0],
                      })
                      runtimeMcpLogger.error('mcp.tool_call.failed', {
                        agentName: this.host.name,
                        serverId: tool.serverId,
                        toolName: tool.name,
                        durationMs: Date.now() - startedAt,
                        failureStage: failure?.stage ?? 'mcp_handoff',
                        ...callFields,
                        ...errorFields(result.error),
                      })
                      return executorToolFailureResult(result.error, failure)
                    }

                    const failure = extractExecutorToolFailure({
                      output: result.value,
                      toolName: rawToolKey,
                      toolInput: args[0],
                    })
                    if (failure) {
                      runtimeMcpLogger.error('mcp.tool_call.failed', {
                        agentName: this.host.name,
                        serverId: tool.serverId,
                        toolName: tool.name,
                        durationMs: Date.now() - startedAt,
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
                        ...callFields,
                        ...executorResultFields(result.value),
                      })
                      return withPlainFailureMessage(result.value, failure)
                    }

                    runtimeMcpLogger.info('mcp.tool_call.completed', {
                      agentName: this.host.name,
                      serverId: tool.serverId,
                      toolName: tool.name,
                      durationMs: Date.now() - startedAt,
                      ...callFields,
                      ...executorResultFields(result.value),
                    })
                    return result.value
                  },
                }
              : {}),
            toModelOutput: ({ input, output }) => {
              const failure = extractExecutorToolFailure({
                output,
                toolName: rawToolKey,
                toolInput: input,
              })
              if (failure) {
                return {
                  type: 'text' as const,
                  value: executorFailureModelOutput(failure),
                }
              }
              return typeof output === 'string'
                ? { type: 'text' as const, value: output }
                : { type: 'json' as const, value: (output ?? null) as never }
            },
            needsApproval: async (
              input: unknown,
              options: {
                toolCallId: string
                messages: ModelMessage[]
                context: unknown
              },
            ) =>
              this.ensureExecutorToolNeedsApproval({
                toolCallId: options.toolCallId,
                toolArgs: input,
                shouldAutoApprove: wrapOptions?.shouldAutoApprove,
              }),
          } as Tool
          acc[rawToolKey] = executorTool
          return acc
        }

        const toolKey = buildMcpAiToolKey(connectorId, tool.name)

        const baseNeedsApproval = rawTool.needsApproval
        const baseExecute = rawTool.execute
        // Provider-defined MCP tools pin `description` to `undefined` in
        // the Tool union; rebuild as a plain function tool after wrapping.
        const wrappedTool = {
          ...rawTool,
          ...(baseExecute
            ? {
                execute: async (
                  ...args: Parameters<NonNullable<typeof baseExecute>>
                ) => {
                  const result = await Result.tryPromise({
                    try: async () => await baseExecute(...args),
                    catch: (cause) =>
                      cause instanceof Error ? cause : new Error(String(cause)),
                  })

                  if (result.isOk()) return result.value

                  runtimeMcpLogger.warn('mcp.tool_call.failed', {
                    agentName: this.host.name,
                    connectorId,
                    toolName: tool.name,
                    ...errorFields(result.error),
                  })

                  return {
                    error: true,
                    message: `${connectorId}.${tool.name} failed: ${result.error.message}`,
                  }
                },
              }
            : {}),
          description: guardedMcpToolDescription({
            connectorId,
            toolName: tool.name,
            description:
              typeof rawTool.description === 'string'
                ? rawTool.description
                : tool.description,
          }),
          needsApproval: async (
            input: unknown,
            options: {
              toolCallId: string
              messages: ModelMessage[]
              context: unknown
            },
          ) => {
            const baseApproval =
              typeof baseNeedsApproval === 'function'
                ? await baseNeedsApproval(input, options)
                : (baseNeedsApproval ?? false)

            if (baseApproval) {
              return true
            }

            const approvalResult = await this.ensureConnectorToolNeedsApproval({
              connectorId,
              toolName: tool.name,
              toolCallId: options.toolCallId,
              toolArgs: input,
              shouldAutoApprove: wrapOptions?.shouldAutoApprove,
            })
            if (approvalResult.isErr()) {
              throw approvalResult.error
            }

            return approvalResult.value
          },
        } as Tool
        acc[toolKey] = wrappedTool
        return acc
      }, {})

    return {
      ...Object.fromEntries(
        Object.entries(rawTools).filter(
          ([key]) => !wrappedRawToolKeys.has(key),
        ),
      ),
      ...wrappedTools,
      ...this.buildNativeAITools(wrapOptions),
    }
  }

  private githubAppConfig(account: ActiveNativeConnectorAccount) {
    return {
      appId: this.host.env.GITHUB_APP_ID,
      clientId: this.host.env.GITHUB_CLIENT_ID,
      privateKey: this.host.env.GITHUB_APP_PRIVATE_KEY,
      installationId: account.accountId ?? '',
      installationStatus: account.status,
    }
  }

  private async refreshGitHubHostedMcpTools() {
    const githubAccount = this.activeNativeConnectorAccounts.get('github')
    const installationId = githubAccount?.accountId
    if (!githubAccount || !installationId) {
      this.activeGitHubHostedMcpTools = []
      this.githubHostedCapabilitiesSynced = false
      return
    }

    const result = await Result.tryPromise({
      try: async () =>
        this.host.githubHostedMcp
          ? await this.host.githubHostedMcp.listTools(installationId)
          : await Effect.runPromise(
              Effect.gen(function* () {
                const client = yield* GitHubHostedMcpClient
                return yield* client.listTools()
              }).pipe(
                Effect.provide(
                  makeGitHubHostedMcpBaseLayer(
                    this.githubAppConfig(githubAccount),
                  ),
                ),
              ),
            ),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    })
    if (result.isErr()) {
      this.activeGitHubHostedMcpTools = []
      runtimeMcpLogger.warn('mcp.github_hosted.discovery_failed', {
        agentName: this.host.name,
        ...errorFields(result.error),
      })
      return
    }

    const githubConnector = getConnectorById('github')
    const classifiedToolNames = new Set(
      Object.keys(githubConnector?.tools ?? {}),
    )
    this.activeGitHubHostedMcpTools = result.value.filter((hostedTool) =>
      classifiedToolNames.has(hostedTool.name),
    )
    if (
      this.activeGitHubHostedMcpTools.length > 0 &&
      !this.githubHostedCapabilitiesSynced
    ) {
      const syncResult = await this.requestCapabilitySyncForConnectors([
        'github',
      ])
      if (syncResult.isErr()) {
        this.activeGitHubHostedMcpTools = []
        runtimeMcpLogger.warn('mcp.github_hosted.capability_sync_failed', {
          agentName: this.host.name,
          ...errorFields(syncResult.error),
        })
        return
      }
      this.githubHostedCapabilitiesSynced = true
    }
  }

  /**
   * The one assignee gate for GitHub `issue_write`, called by both tool
   * surfaces that can write an issue: the native `github` tool and the hosted
   * GitHub MCP tool (`github-mcp`), which is exposed alongside it when the
   * hosted server lists the same name. Before: only the native surface was
   * gated, so the hosted tool could assign any login and its update replaced
   * the issue's assignees wholesale.
   *
   * Hosted update with `assignees` is rejected outright. The hosted server's
   * update sends `assignees` as the full replacement list, and making it
   * additive would mean reading current assignees and merging them into the
   * payload: a read-then-write race against other editors, plus a second
   * GitHub client on this path. The native tool already adds through
   * POST /issues/{n}/assignees, which only appends, so the agent is steered
   * there. Hosted create has no prior assignees to lose, so it gets the same
   * linked-login check as native.
   * Ref: https://docs.github.com/en/rest/issues/assignees#add-assignees-to-an-issue
   * Ref: https://github.com/github/github-mcp-server (issue_write method=update)
   *
   * A present `assignees` that is not `string[]` is rejected on both
   * surfaces (#294); before, it skipped the login check and reached GitHub.
   *
   * Returns the rejection message, or null to proceed.
   */
  private async rejectGithubIssueWrite(
    surface: 'native' | 'hosted',
    toolName: string,
    input: unknown,
  ): Promise<string | null> {
    if (toolName !== 'issue_write') return null
    if (
      surface === 'hosted' &&
      isGithubIssueUpdate(input) &&
      hasAssigneesKey(input)
    ) {
      return 'github-mcp.issue_write cannot set assignees on update: it replaces existing assignees. Use github.issue_write, which adds assignees without removing current ones.'
    }
    const assignees = parseGithubAssignees(input)
    if (assignees.kind === 'absent') return null
    if (assignees.kind === 'invalid') {
      return `${toolName} rejected: assignees must be an array of GitHub login strings (string[]).`
    }
    if (assignees.logins.length === 0) return null
    return this.rejectUnlinkedGithubAssignees(assignees.logins)
  }

  /**
   * Checks each requested login against linked members of the runtime's
   * workspace. Before: any string reached GitHub, so an agent could assign a
   * handle no member linked.
   */
  private async rejectUnlinkedGithubAssignees(
    requested: readonly string[],
  ): Promise<string | null> {
    const linked = await Result.gen(async function* (
      this: RuntimeMcpController,
    ) {
      const identity = yield* Result.await(this.resolveRuntimeIdentity())
      const rows = yield* Result.await(
        Result.tryPromise({
          try: () =>
            this.getDb()
              .select({ login: schema.member.githubLogin })
              .from(schema.member)
              .where(
                and(
                  eq(schema.member.organizationId, identity.workspaceId),
                  isNotNull(schema.member.githubUserId),
                  isNotNull(schema.member.githubLogin),
                ),
              ),
          catch: () =>
            new RuntimeMcpError({
              code: 'database_failed',
              message: 'Failed to load linked GitHub identities',
            }),
        }),
      )
      return Result.ok(rows)
    }, this)

    return linked.match({
      ok: (rows) => {
        const check = checkGithubIssueAssignees({
          requested,
          linkedLogins: rows.flatMap((row) => (row.login ? [row.login] : [])),
        })
        return check.status === 'allowed' ? null : check.message
      },
      err: (error) => error.message,
    })
  }

  private callGitHubHostedMcpTool(
    account: ActiveNativeConnectorAccount,
    name: string,
    input: unknown,
  ) {
    const installationId = account.accountId ?? ''
    return Result.tryPromise({
      try: async () =>
        this.host.githubHostedMcp
          ? await this.host.githubHostedMcp.callTool(
              installationId,
              name,
              input,
            )
          : await Effect.runPromise(
              Effect.gen(function* () {
                const client = yield* GitHubHostedMcpClient
                return yield* client.callTool(name, input)
              }).pipe(
                Effect.provide(
                  makeGitHubHostedMcpBaseLayer(this.githubAppConfig(account)),
                ),
              ),
            ),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    })
  }

  /**
   * Adapts active provider-native connector tools into AI SDK tools. Native
   * connectors are activated by the same availability pass as MCP connectors,
   * but they execute through Effect services instead of proxy MCP sessions.
   */
  private buildNativeAITools(wrapOptions?: {
    shouldAutoApprove?: (input: {
      connectorId: string
      toolName: string
      riskClass: string
    }) => boolean
  }) {
    const discordAccount = this.activeNativeConnectorAccounts.get('discord')
    const discordGuildId = discordAccount?.accountId
    const discordTools = discordGuildId
      ? Object.fromEntries(
          discordNativeTools.map((nativeTool) => {
            const toolKey = buildMcpAiToolKey('discord', nativeTool.name)
            return [
              toolKey,
              tool({
                description: guardedMcpToolDescription({
                  connectorId: 'discord',
                  toolName: nativeTool.name,
                  description: nativeTool.description,
                }),
                inputSchema: jsonSchema(asAiJsonSchema(nativeTool.inputSchema)),
                execute: async (input) => {
                  const outcome = await Effect.runPromise(
                    Effect.match(
                      nativeTool.execute(input).pipe(
                        Effect.provide(
                          makeDiscordBaseLayer({
                            botToken: this.host.env.DISCORD_BOT_TOKEN ?? '',
                            guildId: discordGuildId,
                          }),
                        ),
                      ),
                      {
                        onFailure: (error) => ({
                          kind: 'failure' as const,
                          message: error.message,
                        }),
                        onSuccess: (value) => ({
                          kind: 'success' as const,
                          value,
                        }),
                      },
                    ),
                  )

                  if (outcome.kind === 'success') return outcome.value

                  runtimeMcpLogger.warn('mcp.native_tool_call.failed', {
                    agentName: this.host.name,
                    connectorId: 'discord',
                    toolName: nativeTool.name,
                    errorMessage: outcome.message,
                  })

                  return {
                    error: true,
                    message: `discord.${nativeTool.name} failed: ${outcome.message}`,
                  }
                },
                needsApproval: async (
                  input: unknown,
                  options: {
                    toolCallId: string
                    messages: ModelMessage[]
                    experimental_context?: unknown
                  },
                ) => {
                  const approvalResult =
                    await this.ensureConnectorToolNeedsApproval({
                      connectorId: 'discord',
                      toolName: nativeTool.name,
                      toolCallId: options.toolCallId,
                      toolArgs: input,
                      shouldAutoApprove: wrapOptions?.shouldAutoApprove,
                    })
                  if (approvalResult.isErr()) {
                    throw approvalResult.error
                  }

                  return approvalResult.value
                },
              }),
            ]
          }),
        )
      : {}

    const githubAccount = this.activeNativeConnectorAccounts.get('github')
    const githubTools = githubAccount?.accountId
      ? Object.fromEntries(
          githubNativeTools.map((nativeTool) => {
            const toolKey = buildMcpAiToolKey('github', nativeTool.name)
            return [
              toolKey,
              tool({
                description: guardedMcpToolDescription({
                  connectorId: 'github',
                  toolName: nativeTool.name,
                  description: nativeTool.description,
                }),
                inputSchema: jsonSchema(asAiJsonSchema(nativeTool.inputSchema)),
                execute: async (input) => {
                  const rejection = await this.rejectGithubIssueWrite(
                    'native',
                    nativeTool.name,
                    input,
                  )
                  if (rejection !== null) {
                    return { error: true, message: rejection }
                  }
                  const outcome = await Effect.runPromise(
                    Effect.match(
                      nativeTool
                        .execute(input)
                        .pipe(
                          Effect.provide(
                            makeGitHubBaseLayer(
                              this.githubAppConfig(githubAccount),
                            ),
                          ),
                        ),
                      {
                        onFailure: (error) => ({
                          kind: 'failure' as const,
                          message: error.message,
                        }),
                        onSuccess: (value) => ({
                          kind: 'success' as const,
                          value,
                        }),
                      },
                    ),
                  )

                  if (outcome.kind === 'success') return outcome.value

                  runtimeMcpLogger.warn('mcp.native_tool_call.failed', {
                    agentName: this.host.name,
                    connectorId: 'github',
                    toolName: nativeTool.name,
                    errorMessage: outcome.message,
                  })

                  return {
                    error: true,
                    message: `github.${nativeTool.name} failed: ${outcome.message}`,
                  }
                },
                needsApproval: async (
                  input: unknown,
                  options: {
                    toolCallId: string
                    messages: ModelMessage[]
                    experimental_context?: unknown
                  },
                ) => {
                  const approvalResult =
                    await this.ensureConnectorToolNeedsApproval({
                      connectorId: 'github',
                      toolName: nativeTool.name,
                      toolCallId: options.toolCallId,
                      toolArgs: input,
                      shouldAutoApprove: wrapOptions?.shouldAutoApprove,
                    })
                  if (approvalResult.isErr()) {
                    throw approvalResult.error
                  }

                  return approvalResult.value
                },
              }),
            ]
          }),
        )
      : {}

    const githubHostedMcpTools = githubAccount?.accountId
      ? Object.fromEntries(
          this.activeGitHubHostedMcpTools.map((hostedTool) => {
            const toolKey = buildMcpAiToolKey('github-mcp', hostedTool.name)
            return [
              toolKey,
              tool({
                description: guardedMcpToolDescription({
                  connectorId: 'github-mcp',
                  toolName: hostedTool.name,
                  description: hostedTool.description,
                }),
                inputSchema: jsonSchema(asAiJsonSchema(hostedTool.inputSchema)),
                execute: async (input) => {
                  const rejection = await this.rejectGithubIssueWrite(
                    'hosted',
                    hostedTool.name,
                    input,
                  )
                  if (rejection !== null) {
                    return { error: true, message: rejection }
                  }
                  const outcome = await this.callGitHubHostedMcpTool(
                    githubAccount,
                    hostedTool.name,
                    input,
                  )
                  if (outcome.isOk()) return outcome.value

                  runtimeMcpLogger.warn('mcp.github_hosted.tool_call_failed', {
                    agentName: this.host.name,
                    toolName: hostedTool.name,
                    ...errorFields(outcome.error),
                  })
                  return {
                    error: true,
                    message: `github-mcp.${hostedTool.name} failed: ${outcome.error.message}`,
                  }
                },
                needsApproval: async (
                  input: unknown,
                  options: {
                    toolCallId: string
                    messages: ModelMessage[]
                    experimental_context?: unknown
                  },
                ) => {
                  const approvalResult =
                    await this.ensureConnectorToolNeedsApproval({
                      connectorId: 'github',
                      toolName: hostedTool.name,
                      toolCallId: options.toolCallId,
                      toolArgs: input,
                      shouldAutoApprove: wrapOptions?.shouldAutoApprove,
                    })
                  if (approvalResult.isErr()) {
                    throw approvalResult.error
                  }
                  return approvalResult.value
                },
              }),
            ]
          }),
        )
      : {}

    return {
      ...discordTools,
      ...githubTools,
      ...githubHostedMcpTools,
    } satisfies ToolSet
  }

  /**
   * Keeps the chat-side approval preflight aligned with Executor MCP defaults.
   * Every tool that isn't registered in a Garden connector or classified by a
   * capability row requires approval, and so do Executor's own tools. Code that
   * hides which tool it calls gets no card: a person could not see what they
   * approve, and Executor refuses the tool because the call's authority does
   * not name it.
   */
  private async ensureExecutorToolNeedsApproval(args: {
    toolCallId: string
    toolArgs: unknown
    shouldAutoApprove?: (input: {
      connectorId: string
      toolName: string
      riskClass: string
    }) => boolean
  }) {
    const unclassifiedTools = new Set(
      extractExecutorSystemToolsFromInput(args.toolArgs),
    )
    const connectorTools: Array<{ connectorId: string; toolName: string }> = []
    for (const ref of extractExecutorToolRefsFromInput(args.toolArgs)) {
      const connector = getConnectorByExecutorSlug(ref.executorSlug)
      if (connector) {
        connectorTools.push({ connectorId: connector.id, toolName: ref.tool })
      } else {
        unclassifiedTools.add(`${ref.executorSlug}.${ref.tool}`)
      }
    }

    let needsApproval = false
    if (unclassifiedTools.size > 0) {
      // These tools share one capability row, and a call is decided per
      // capability. One request therefore has to name every one of them, or a
      // person would approve tools the card does not show.
      const approvalResult = await this.ensureConnectorToolNeedsApproval({
        ...UNCLASSIFIED_EXECUTOR_TOOL,
        toolLabel: [...unclassifiedTools].join(', '),
        toolCallId: args.toolCallId,
        toolArgs: args.toolArgs,
      })
      if (approvalResult.isErr()) {
        throw approvalResult.error
      }
      if (approvalResult.value) {
        needsApproval = true
      }
    }
    for (const connectorTool of connectorTools) {
      const approvalResult = await this.ensureConnectorToolNeedsApproval({
        ...connectorTool,
        toolCallId: args.toolCallId,
        toolArgs: args.toolArgs,
        shouldAutoApprove: args.shouldAutoApprove,
      })
      if (approvalResult.isErr()) {
        throw approvalResult.error
      }
      if (approvalResult.value) {
        needsApproval = true
      }
    }
    return needsApproval
  }

  private async ensureConnectorToolNeedsApproval(args: {
    connectorId: string
    toolName: string
    /** What the approver reads, when the decision covers more than this tool. */
    toolLabel?: string
    toolCallId: string
    toolArgs: unknown
    shouldAutoApprove?: (input: {
      connectorId: string
      toolName: string
      riskClass: string
    }) => boolean
  }) {
    const identityResult = await this.resolveRuntimeIdentity()
    if (identityResult.isErr()) return identityResult

    const toolLabel = args.toolLabel ?? `${args.connectorId}.${args.toolName}`
    const db = this.getDb()
    const capabilityResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            id: schema.capability.id,
            riskClass: schema.capability.riskClass,
          })
          .from(schema.capability)
          .where(
            and(
              eq(schema.capability.connectorType, args.connectorId),
              eq(schema.capability.name, args.toolName),
            ),
          )
          .limit(1),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load capability for ${args.connectorId}.${args.toolName}`,
        }),
    })
    if (capabilityResult.isErr()) return capabilityResult

    let capability = capabilityResult.value[0]
    const connector = getConnectorById(args.connectorId)
    const registeredRiskClass = connector?.tools[args.toolName]?.riskClass
    if (!capability) {
      // Sync has not recorded this tool yet. Garden's registry already vouches
      // for a listed read. Anything else is recorded as destructive, so it asks
      // until sync classifies it.
      runtimeMcpLogger.warn('mcp.executor_tool_call.missing_capability', {
        agentName: this.host.name,
        connectorId: args.connectorId,
        toolName: args.toolName,
        toolCallId: args.toolCallId,
      })
      const createdResult = await Result.tryPromise({
        try: async () => {
          await db
            .insert(schema.capability)
            .values({
              id: crypto.randomUUID(),
              connectorType: args.connectorId,
              name: args.toolName,
              riskClass:
                registeredRiskClass === 'read' ? 'read' : 'destructive',
              schemaHash: '',
              requiredScopes: [],
            })
            .onConflictDoNothing()
          const rows = await db
            .select({
              id: schema.capability.id,
              riskClass: schema.capability.riskClass,
            })
            .from(schema.capability)
            .where(
              and(
                eq(schema.capability.connectorType, args.connectorId),
                eq(schema.capability.name, args.toolName),
              ),
            )
            .limit(1)
          return rows[0] ?? null
        },
        catch: (cause) =>
          new RuntimeMcpError({
            code: 'database_failed',
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to record capability for ${args.connectorId}.${args.toolName}`,
          }),
      })
      if (createdResult.isErr()) return createdResult
      capability = createdResult.value ?? undefined
    }
    if (!capability) {
      return Result.err(
        new RuntimeMcpError({
          code: 'database_failed',
          message: `Failed to record capability for ${args.connectorId}.${args.toolName}`,
        }),
      )
    }

    // Team policy can only add approvals, so it is read before any rule that
    // skips one. Loaded per decision so a saved policy applies immediately.
    const teamPolicyResult = await Result.tryPromise({
      try: () =>
        loadTeamAgentPolicyForUser(db, {
          workspaceId: identityResult.value.workspaceId,
          userId: identityResult.value.userId,
        }),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : 'Failed to load Team agent policy',
        }),
    })
    if (teamPolicyResult.isErr()) return teamPolicyResult
    const teamApproval = teamApprovalRequirement(
      teamPolicyResult.value,
      capability.riskClass,
    )
    // Capability sync raises a registry `read` to `write` when Executor flags
    // the tool. Any other difference is a row sync has not classified yet.
    const hasSyncedRisk =
      registeredRiskClass !== undefined &&
      (capability.riskClass === registeredRiskClass ||
        (registeredRiskClass === 'read' && capability.riskClass === 'write'))

    if (
      hasSyncedRisk &&
      !teamApproval &&
      args.shouldAutoApprove?.({
        connectorId: args.connectorId,
        toolName: args.toolName,
        riskClass: capability.riskClass,
      })
    ) {
      return Result.ok(false)
    }

    const toolArgsSignature = canonicalJsonString(args.toolArgs)
    const existingRequestResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            argsJson: schema.permissionRequest.argsJson,
            expiresAt: schema.permissionRequest.expiresAt,
            status: schema.permissionRequest.status,
          })
          .from(schema.permissionRequest)
          .where(
            and(
              eq(
                schema.permissionRequest.agentId,
                identityResult.value.agentId,
              ),
              eq(schema.permissionRequest.capabilityId, capability.id),
              eq(schema.permissionRequest.toolCallId, args.toolCallId),
            ),
          )
          .orderBy(desc(schema.permissionRequest.requestedAt))
          .limit(10),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load permission request for ${args.toolCallId}`,
        }),
    })
    if (existingRequestResult.isErr()) return existingRequestResult

    const existingRequest = existingRequestResult.value.find(
      (request) => canonicalJsonString(request.argsJson) === toolArgsSignature,
    )
    if (existingRequest?.status === 'pending') {
      return Result.ok(true)
    }

    // Capability sync expires approvals when a tool's risk rises, including
    // the approval for this exact tool call, so a retried call asks again.
    if (
      existingRequest?.status === 'approved' &&
      (!existingRequest.expiresAt ||
        existingRequest.expiresAt.getTime() > Date.now())
    ) {
      return Result.ok(false)
    }

    if (existingRequest?.status === 'denied') {
      return Result.err(
        new RuntimeMcpError({
          code: 'permission_denied',
          message: `Permission denied for ${toolLabel} (tool call ${args.toolCallId}). The user denied this call; do not retry it.`,
        }),
      )
    }

    const grantResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            trustLevel: schema.permissionGrant.trustLevel,
          })
          .from(schema.permissionGrant)
          .where(
            and(
              eq(schema.permissionGrant.agentId, identityResult.value.agentId),
              eq(schema.permissionGrant.capabilityId, capability.id),
            ),
          )
          .limit(1),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load permission grant for ${args.connectorId}.${args.toolName}`,
        }),
    })
    if (grantResult.isErr()) return grantResult

    const connectionGrantResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            trustLevel: schema.connectionGrant.trustLevel,
          })
          .from(schema.connectionGrant)
          .where(
            and(
              eq(schema.connectionGrant.agentId, identityResult.value.agentId),
              eq(schema.connectionGrant.connectorId, args.connectorId),
            ),
          )
          .limit(1),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load connection grant for ${args.connectorId}`,
        }),
    })
    if (connectionGrantResult.isErr()) return connectionGrantResult

    const toolTrust = grantResult.value[0]?.trustLevel
    const { trust: trustLevel } = resolveEffectiveTrust({
      toolTrust,
      connectionTrust: connectionGrantResult.value[0]?.trustLevel,
      riskClass: capability.riskClass,
    })
    // A connector tool the registry does not list is stored as destructive,
    // whose default grant is `ask`, and a risk rise resets looser grants. A
    // looser tool grant on such a row is therefore a person's own choice.
    const isTrustedByPerson =
      connector !== undefined &&
      registeredRiskClass === undefined &&
      capability.riskClass === 'destructive' &&
      toolTrust !== undefined
    if (
      (hasSyncedRisk || isTrustedByPerson) &&
      trustLevel !== 'ask' &&
      !teamApproval
    ) {
      return Result.ok(false)
    }

    const matchingApprovalResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            argsJson: schema.permissionRequest.argsJson,
            resolvedAt: schema.permissionRequest.resolvedAt,
            expiresAt: schema.permissionRequest.expiresAt,
            status: schema.permissionRequest.status,
            teamId: schema.permissionRequest.teamId,
            context: schema.permissionRequest.context,
          })
          .from(schema.permissionRequest)
          .where(
            and(
              eq(
                schema.permissionRequest.agentId,
                identityResult.value.agentId,
              ),
              eq(schema.permissionRequest.capabilityId, capability.id),
            ),
          )
          .orderBy(desc(schema.permissionRequest.requestedAt))
          .limit(20),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load recent permission approvals for ${args.connectorId}.${args.toolName}`,
        }),
    })
    if (matchingApprovalResult.isErr()) return matchingApprovalResult

    const hasReusableApproval = matchingApprovalResult.value.some((request) => {
      if (request.status !== 'approved' || !request.resolvedAt) {
        return false
      }
      // Capability sync expires approvals when a tool's risk rises (#600).
      if (request.expiresAt && request.expiresAt.getTime() <= Date.now()) {
        return false
      }

      return (
        request.teamId ===
          (teamApproval?.otherTeams.length
            ? null
            : (teamApproval?.team.teamId ?? null)) &&
        request.context ===
          permissionRequestContext(
            toolLabel,
            teamApproval ? [teamApproval.team, ...teamApproval.otherTeams] : [],
          ) &&
        Date.now() - request.resolvedAt.getTime() <=
          PERMISSION_APPROVAL_REUSE_WINDOW_MS &&
        canonicalJsonString(request.argsJson) === toolArgsSignature
      )
    })
    if (hasReusableApproval) {
      return Result.ok(false)
    }

    // Verify the runId references an existing issue_run before inserting;
    // automations use a different run table and would hit a FK violation.
    const safeRunId = identityResult.value.runId
      ? await (async () => {
          const runRow = await db
            .select({ id: schema.issueRun.id })
            .from(schema.issueRun)
            .where(eq(schema.issueRun.id, identityResult.value.runId!))
            .limit(1)
          return runRow.length > 0 ? identityResult.value.runId : null
        })()
      : null

    const insertResult = await Result.tryPromise({
      try: async () => {
        const requestId = crypto.randomUUID()
        await db.insert(schema.permissionRequest).values({
          id: requestId,
          agentId: identityResult.value.agentId,
          capabilityId: capability.id,
          runId: safeRunId,
          context: permissionRequestContext(
            toolLabel,
            teamApproval ? [teamApproval.team, ...teamApproval.otherTeams] : [],
          ),
          teamId: teamApproval?.otherTeams.length
            ? null
            : (teamApproval?.team.teamId ?? null),
          issueId: identityResult.value.issueId ?? null,
          argsJson: args.toolArgs as object,
          toolCallId: args.toolCallId,
          status: 'pending',
        })
        await upsertPermissionRequestInbox({
          db,
          workspaceId: identityResult.value.workspaceId,
          requestId,
        })
        return requestId
      },
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to persist permission request for ${args.toolCallId}`,
        }),
    })
    if (insertResult.isErr()) return insertResult

    const analyticsTask = Result.tryPromise({
      try: async () =>
        await captureGardenAnalyticsEvent(this.host.env, {
          distinctId: identityResult.value.userId,
          event: GARDEN_ANALYTICS_EVENTS.approvalRequested,
          workspaceId: identityResult.value.workspaceId,
          properties: {
            approval_id: insertResult.value,
            approval_kind: 'connector_write',
            connector_id: args.connectorId,
            tool_name: args.toolName,
            tool_call_id: args.toolCallId,
            capability_id: capability.id,
            risk_class: capability.riskClass,
            issue_id: identityResult.value.issueId,
            run_id: identityResult.value.runId,
            agent_id: identityResult.value.agentId,
            tool_args: args.toolArgs,
          },
        }),
      catch: (cause) => cause,
    }).then((result) => {
      if (result.isErr()) {
        runtimeMcpLogger.warn('mcp.approval_request.capture_failed', {
          agentName: this.host.name,
          approvalId: insertResult.value,
          ...errorFields(result.error),
        })
      }
    })
    if (this.host.ctx.waitUntil) {
      this.host.ctx.waitUntil(analyticsTask)
    } else {
      void analyticsTask
    }

    return Result.ok(true)
  }

  private readConnectorServerRows() {
    return Result.try({
      try: () => {
        const rows = Array.from(
          this.host.ctx.storage.sql.exec(
            `
              SELECT
                connector_id,
                server_id,
                account_id,
                workspace_id,
                user_id,
                agent_id,
                tools_signature
              FROM mcp_connector_server
            `,
          ),
        ) as StoredConnectorServerRowRecord[]

        return rows.map(
          (row) =>
            ({
              connectorId: row.connector_id,
              serverId: row.server_id,
              accountId: row.account_id,
              toolsSignature: row.tools_signature,
            }) satisfies StoredConnectorServerRow,
        )
      },
      catch: () =>
        new RuntimeMcpError({
          code: 'database_failed',
          message: 'Failed to read MCP connector server rows',
        }),
    })
  }

  private async resolveThreadRuntimeIdentity(): Promise<
    ResultValue<ThreadRuntimeIdentity, RuntimeMcpError>
  > {
    const threadId = extractThreadIdFromAgentName(this.host.name)
    if (!threadId) {
      return Result.err(
        new RuntimeMcpError({
          code: 'thread_not_found',
          message: `Unable to resolve chat thread from agent "${this.host.name}"`,
        }),
      )
    }

    const db = this.getDb()
    const threadResult = await Result.tryPromise({
      try: async () =>
        db
          .select({
            workspaceId: schema.chatThread.workspaceId,
            userId: schema.chatThread.ownerUserId,
            agentId: schema.chatThread.agentId,
          })
          .from(schema.chatThread)
          .where(eq(schema.chatThread.id, threadId))
          .limit(1),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to load chat thread ${threadId}`,
        }),
    })
    if (threadResult.isErr()) return Result.err(threadResult.error)

    const thread = threadResult.value[0]
    if (!thread) {
      return Result.err(
        new RuntimeMcpError({
          code: 'thread_not_found',
          message: `Chat thread ${threadId} was not found`,
        }),
      )
    }

    return Result.ok({
      threadId,
      workspaceId: thread.workspaceId,
      userId: thread.userId,
      agentId: thread.agentId,
    } satisfies ThreadRuntimeIdentity)
  }

  private async resolveRuntimeIdentity(): Promise<
    ResultValue<ThreadRuntimeIdentity, RuntimeMcpError>
  > {
    return this.host.resolveRuntimeIdentity
      ? await this.host.resolveRuntimeIdentity()
      : await this.resolveThreadRuntimeIdentity()
  }

  private async listActiveConnectorBindings(identity: ThreadRuntimeIdentity) {
    const result = await Result.tryPromise({
      try: async () =>
        await listAvailableConnectorBindings({
          db: this.getDb(),
          getEnvVar: (name) => {
            const value = (this.host.env as Record<string, unknown>)[name]
            return typeof value === 'string' ? value : undefined
          },
          userId: identity.userId,
          workspaceId: identity.workspaceId,
        }),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'database_failed',
          message:
            cause instanceof Error
              ? cause.message
              : 'Failed to load available connector bindings for chat runtime',
        }),
    })

    return result
  }

  private buildConnectorToolsSignature(connectorId: string) {
    const server = this.serverForConnectorId(connectorId)
    return canonicalJsonString(
      this.host.mcp
        .listTools(server ? { serverId: server.id } : { serverId: connectorId })
        .map((tool) => ({
          name: tool.name,
          description: tool.description ?? null,
          inputSchema: tool.inputSchema ?? null,
          outputSchema: tool.outputSchema ?? null,
        }))
        .sort((firstTool, secondTool) =>
          firstTool.name.localeCompare(secondTool.name),
        ),
    )
  }

  captureObservedMcpToolChanges() {
    this.ensureConnectorServerTable()
    const storedRowsResult = this.readConnectorServerRows()
    if (storedRowsResult.isErr()) return storedRowsResult

    const connectorIdsToSync: string[] = []
    for (const row of storedRowsResult.value) {
      const nextSignature = this.buildConnectorToolsSignature(row.connectorId)
      if (nextSignature === row.toolsSignature) {
        continue
      }

      const updateResult = Result.try({
        try: () =>
          this.host.ctx.storage.sql.exec(
            `
              UPDATE mcp_connector_server
              SET tools_signature = ?, updated_at = ?
              WHERE connector_id = ?
            `,
            nextSignature,
            new Date().toISOString(),
            row.connectorId,
          ),
        catch: () =>
          new RuntimeMcpError({
            code: 'database_failed',
            message: `Failed to update observed tool signature for ${row.connectorId}`,
          }),
      })
      if (updateResult.isErr()) {
        return updateResult
      }

      connectorIdsToSync.push(row.connectorId)
    }

    if (connectorIdsToSync.length > 0) {
      void this.requestCapabilitySyncForConnectors(connectorIdsToSync)
    }

    return Result.ok(connectorIdsToSync)
  }

  /**
   * Ensures the current runtime has one correctly scoped Executor MCP server.
   *
   * Previously this method registered every runtime as `executor`, which
   * addressed the shared `rpc:executor` Durable Object. The remote name now
   * includes the resolved runtime identity while the local server id remains
   * `executor` for stable Garden tool keys. An old global registration is
   * removed before the scoped registration is created.
   */
  async ensureProxyMcpConnections(_options?: {
    allowReplacingRegisteredServers?: boolean
  }) {
    this.ensureConnectorServerTable()

    const identityResult = await this.resolveRuntimeIdentity()
    if (identityResult.isErr()) return identityResult

    const bindingsResult = await this.listActiveConnectorBindings(
      identityResult.value,
    )
    if (bindingsResult.isErr()) return bindingsResult
    const addExecutorMcpServer = this.host.addExecutorMcpServer
    if (!addExecutorMcpServer) {
      return Result.err(
        new RuntimeMcpError({
          code: 'mcp_register_failed',
          message: 'Executor MCP session binding is unavailable',
        }),
      )
    }

    this.activateNativeConnectorBindings(bindingsResult.value)
    await this.refreshGitHubHostedMcpTools()
    const executorServerId = EXECUTOR_MCP_SERVER_ID
    const executorRemoteName = buildExecutorMcpServerName(identityResult.value)
    let executorServer = this.host.mcp
      .listServers()
      .find((server) => server.id === executorServerId)
    if (executorServer && executorServer.name !== executorRemoteName) {
      await this.host.removeMcpServer(executorServerId)
      executorServer = undefined
    }
    for (const server of this.host.mcp.listServers()) {
      if (server.id !== executorServerId && getConnectorById(server.id)) {
        await this.host.removeMcpServer(server.id)
      }
    }
    if (!executorServer) {
      const registration = await addExecutorMcpServer({
        id: executorServerId,
        remoteName: executorRemoteName,
        props: {
          session: {
            organizationId: identityResult.value.workspaceId,
            userId: identityResult.value.userId,
            elicitationMode: 'model',
            resource: { kind: 'default' },
            ...(this.host.env.BETTER_AUTH_URL
              ? { webOrigin: this.host.env.BETTER_AUTH_URL }
              : {}),
          },
        },
      })
      if (registration.state === 'failed') {
        return Result.err(
          new RuntimeMcpError({
            code: 'mcp_connect_failed',
            message: registration.error,
          }),
        )
      }
    }
    return Result.ok(undefined)
  }

  /**
   * Splits native connectors out of the MCP refresh plan while keeping their
   * active ids in memory for the current turn's AI tool assembly.
   */
  private activateNativeConnectorBindings(bindings: ActiveConnectorBinding[]) {
    const mcpBindings: ActiveConnectorBinding[] = []
    const nativeConnectorAccounts = new Map<
      string,
      ActiveNativeConnectorAccount
    >()

    for (const binding of bindings) {
      const connector = getConnectorById(binding.connectorId)
      if (connector && isNativeConnector(connector)) {
        nativeConnectorAccounts.set(connector.id, {
          accountId: binding.accountId,
          status: binding.status === 'degraded' ? 'degraded' : 'connected',
        })
        continue
      }

      mcpBindings.push(binding)
    }

    this.activeNativeConnectorAccounts = nativeConnectorAccounts
    return mcpBindings
  }

  hasWarmProxyMcpConnections(
    _now = Date.now(),
  ): ResultValue<boolean, RuntimeMcpError> {
    return Result.ok(
      this.host.mcp.listServers().some((server) => server.id === 'executor'),
    )
  }

  async resetProxyMcpServers(_serverIds?: string[]) {
    const executorServer = this.host.mcp
      .listServers()
      .find((server) => server.id === 'executor')
    if (!executorServer) return Result.ok(undefined)

    return Result.tryPromise({
      try: async () => this.host.removeMcpServer(executorServer.id),
      catch: (cause) =>
        new RuntimeMcpError({
          code: 'mcp_register_failed',
          message:
            cause instanceof Error
              ? cause.message
              : 'Failed to reset Executor MCP session',
        }),
    })
  }

  private async requestCapabilitySyncForConnectors(connectorIds: string[]) {
    const uniqueConnectorIds = [...new Set(connectorIds)]
    if (uniqueConnectorIds.length === 0) {
      return Result.ok(undefined)
    }

    const identityResult = await this.resolveRuntimeIdentity()
    if (identityResult.isErr()) return identityResult

    const endpoint = new URL(
      '/api/internal/capability-sync',
      this.host.env.BETTER_AUTH_URL,
    ).toString()

    // Each connector syncs independently, so request them all at once.
    const syncResults = await Promise.all(
      uniqueConnectorIds.map((connectorId) =>
        Result.tryPromise({
          try: async () => {
            const response = await fetch(endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-garden-internal-secret': this.host.env.BETTER_AUTH_SECRET,
              },
              body: JSON.stringify({
                connectorId,
                userId: identityResult.value.userId,
                workspaceId: identityResult.value.workspaceId,
              }),
            })

            if (!response.ok) {
              throw new Error(
                `Capability sync failed for ${connectorId} with ${response.status}`,
              )
            }
          },
          catch: (cause) =>
            new RuntimeMcpError({
              code: 'database_failed',
              message:
                cause instanceof Error
                  ? cause.message
                  : `Failed to request capability sync for ${connectorId}`,
            }),
        }),
      ),
    )
    const failed = syncResults.find((syncResult) => syncResult.isErr())
    if (failed) return failed

    return Result.ok(undefined)
  }
}

export type RuntimeMcpPrepareResult = ResultValue<void, string>

type RuntimeMcpReadinessError = { message: string; serverIds: string[] }
type RuntimeMcpReadinessResult = ResultValue<void, RuntimeMcpReadinessError>

export type RuntimeMcpServerStates = Record<
  string,
  {
    state: string
    error?: string | null
    name?: string | null
    server_url?: string | null
  }
>

type RuntimeMcpConnectionPreparerOptions = {
  getController: () => RuntimeMcpController
  fullSyncIntervalMs: number
  waitForConnections?: (timeoutMs: number) => Promise<unknown>
  getServerStates?: () => RuntimeMcpServerStates
  connectionWaitTimeoutMs?: number
  /** The owning runtime's logger, so MCP events carry its component. */
  logger: GardenLogger
  readinessPolicy?: 'opportunistic' | 'required'
  onSuccessfulRefresh?: (controller: RuntimeMcpController) => void
  onThreadNotFound?: (
    reason: string,
    controller: RuntimeMcpController,
  ) => Promise<void>
}

export class RuntimeMcpConnectionPreparer {
  private lastFullSyncAt = 0
  private refreshInFlight: Promise<RuntimeMcpPrepareResult> | null = null

  constructor(private readonly options: RuntimeMcpConnectionPreparerOptions) {}

  async ensureForTurn(
    reason: string,
    options?: { waitForReadiness?: boolean },
  ) {
    const controller = this.options.getController()
    const now = Date.now()
    const warmResult = controller.hasWarmProxyMcpConnections(now)
    const waitForReadiness = options?.waitForReadiness ?? true

    if (
      warmResult.isOk() &&
      warmResult.value &&
      now - this.lastFullSyncAt < this.options.fullSyncIntervalMs
    ) {
      if (!this.shouldWaitForReadiness(waitForReadiness)) return controller

      const readinessResult = await this.waitForConnectionsReady(reason)
      if (readinessResult.isOk()) return controller

      this.options.logger.warn('mcp.connectors.stale', {
        reason,
        errorMessage: readinessResult.error.message,
        serverIds: readinessResult.error.serverIds,
      })

      const resetResult = await controller.resetProxyMcpServers(
        readinessResult.error.serverIds.length > 0
          ? readinessResult.error.serverIds
          : undefined,
      )
      if (resetResult.isErr()) {
        this.options.logger.warn('mcp.connectors.reset_failed', {
          reason,
          ...errorFields(resetResult.error),
        })
      }
    }

    if (warmResult.isErr()) {
      this.options.logger.warn('mcp.connectors.inspect_failed', {
        reason,
        ...errorFields(warmResult.error),
      })
    }

    const readyResult = await this.ensureLoaded(reason, { waitForReadiness })
    if (readyResult.isErr()) {
      this.options.logger.warn('mcp.connectors.not_ready', {
        reason,
        readinessPolicy: this.options.readinessPolicy ?? 'opportunistic',
        errorMessage: readyResult.error,
      })
      if (this.options.readinessPolicy === 'required') {
        throw new RuntimeMcpError({
          code: 'mcp_readiness_failed',
          message: readyResult.error,
        })
      }
    }

    return controller
  }

  ensureLoaded(
    reason: string,
    options?: {
      allowReplacingRegisteredServers?: boolean
      waitForReadiness?: boolean
    },
  ): Promise<RuntimeMcpPrepareResult> {
    if (this.refreshInFlight) return this.refreshInFlight

    this.refreshInFlight = this.refreshWithRetries(reason, options).then(
      (result) => {
        this.refreshInFlight = null
        return result
      },
      (cause: unknown) => {
        const message = cause instanceof Error ? cause.message : String(cause)
        this.options.logger.warn('mcp.connectors.background_refresh_failed', {
          reason,
          errorMessage: message,
        })
        this.refreshInFlight = null
        return Result.err(message)
      },
    )

    return this.refreshInFlight
  }

  private async refreshWithRetries(
    reason: string,
    options?: {
      allowReplacingRegisteredServers?: boolean
      waitForReadiness?: boolean
    },
  ): Promise<RuntimeMcpPrepareResult> {
    const controller = this.options.getController()
    const connectionResult = await controller.ensureProxyMcpConnections(options)
    if (connectionResult.isErr()) {
      if (connectionResult.error.code === 'thread_not_found') {
        await this.options.onThreadNotFound?.(reason, controller)
        return Result.ok(undefined)
      }
      this.options.logger.warn('mcp.connectors.refresh_failed', {
        reason,
        ...errorFields(connectionResult.error),
      })
      return Result.err(connectionResult.error.message)
    }

    if (options?.waitForReadiness !== false && this.shouldWaitForReadiness()) {
      const readinessResult = await this.waitForConnectionsReady(reason)
      if (readinessResult.isErr()) {
        this.options.logger.warn('mcp.connectors.readiness_failed', {
          reason,
          errorMessage: readinessResult.error.message,
          serverIds: readinessResult.error.serverIds,
        })

        const resetResult = await controller.resetProxyMcpServers(
          readinessResult.error.serverIds.length > 0
            ? readinessResult.error.serverIds
            : undefined,
        )
        if (resetResult.isErr()) {
          this.options.logger.warn('mcp.connectors.reset_failed', {
            reason,
            ...errorFields(resetResult.error),
          })
        }
        return Result.err(readinessResult.error.message)
      }
    }

    this.lastFullSyncAt = Date.now()
    this.options.onSuccessfulRefresh?.(controller)
    return Result.ok(undefined)
  }

  private shouldWaitForReadiness(enabled = true) {
    return (
      enabled &&
      Boolean(this.options.waitForConnections && this.options.getServerStates)
    )
  }

  private async waitForConnectionsReady(
    reason: string,
  ): Promise<RuntimeMcpReadinessResult> {
    if (!this.options.waitForConnections || !this.options.getServerStates) {
      return Result.ok(undefined)
    }

    const waitResult = await Result.tryPromise({
      try: async () =>
        await this.options.waitForConnections!(
          this.options.connectionWaitTimeoutMs ??
            mcpRuntimeConfig.connectionWaitTimeoutMs,
        ),
      catch: (cause) =>
        cause instanceof Error
          ? cause.message
          : 'Failed waiting for MCP connections',
    })
    if (waitResult.isErr()) {
      return Result.err({
        message: waitResult.error,
        serverIds: [],
      })
    }

    const notReadyServers = Object.entries(
      this.options.getServerStates(),
    ).flatMap(([serverId, server]) => {
      if (server.state === 'ready') return []
      return [
        {
          id: serverId,
          state: server.state,
          error: server.error,
        },
      ]
    })

    if (notReadyServers.length === 0) return Result.ok(undefined)

    return Result.err({
      message: `MCP servers are not ready after ${reason}: ${notReadyServers
        .map((server) =>
          server.error
            ? `${server.id}:${server.state} (${server.error})`
            : `${server.id}:${server.state}`,
        )
        .join(', ')}`,
      serverIds: notReadyServers.map((server) => server.id),
    })
  }
}
