import { Effect } from 'effect'
import {
  collectTables,
  Subject,
  Tenant,
  createExecutor,
  type BlobStore,
  type Executor,
  type ExecutorDb,
} from '@executor-js/sdk/core'
import { createExecutionEngine } from '@executor-js/execution/core'
import type { ResumeResponse } from '@executor-js/execution/core'
import {
  makeHostedFetch,
  makeHostedHttpClientLayer,
} from '@executor-js/sdk/host-internal'
import {
  PAUSED_APPROVAL_TIMEOUT_MS,
  createExecutorMcpServer,
} from '@executor-js/host-mcp/tool-server'
import {
  McpAgentSessionDOBase,
  type BuiltMcpServer,
  type McpApprovalOwner,
  type McpSessionInit,
  type McpSessionModelResumeResult,
  type SessionMeta,
} from '@executor-js/cloudflare/mcp/agent-durable-object'
import {
  McpExecutionOwnerDirectoryDO,
  mcpExecutionOwnerDirectoryFromNamespace,
  type McpExecutionOwnerDirectory,
  type McpExecutionOwnerRoute,
} from '@executor-js/cloudflare/mcp/execution-owner-directory'
import { makeDynamicWorkerExecutor } from '@executor-js/runtime-dynamic-worker'
import type { DecideAnalysisWorkflowBinding } from '@garden/agent-runtime'

import { createD1ExecutorDb } from './d1'
import { registerDirectDecideTools } from './direct-decide-mcp'
import { makeDecideAnalysisStarter } from './decide-analysis-starter'
import { makeR2BlobStore } from './r2'
import { makeExecutorPlugins, type GardenExecutorPlugins } from './plugins'
import { boundExecutionEngine } from './output-bound'
import { guardExecutorDispatch, provideCallAuthority } from './call-authority'
import { EXECUTOR_MCP_RPC_TIMEOUT_MS } from './mcp-timeout-config'

type ExecutorMcpEnv = Env & {
  readonly BETTER_AUTH_URL?: string
  readonly EXECUTOR_MCP_EXECUTION_OWNER: DurableObjectNamespace
  readonly EXECUTOR_MCP_SESSION: DurableObjectNamespace
  readonly EXECUTOR_SECRET_KEY: string
  readonly EXECUTOR_BLOBS: R2Bucket
  readonly EXECUTOR_DB: D1Database
  readonly LOADER: WorkerLoader
  readonly DECIDE_ANALYSIS_WORKFLOW: DecideAnalysisWorkflowBinding
}

type GardenExecutor = Executor<GardenExecutorPlugins>

interface GardenSessionDb {
  readonly db: ExecutorDb['db']
  readonly workstreamOAuthStorage: NonNullable<
    ExecutorDb['workstreamOAuthStorage']
  >
  readonly blobs: BlobStore
  readonly attachExecutor: (executor: GardenExecutor) => void
  readonly end: () => Promise<void>
}

/**
 * Opens one D1 handle for the hibernatable session and makes the SDK handle
 * part of the same disposal boundary. The upstream DO calls `end` on idle
 * disposal and cold restart, so both resources are released together.
 */
const openGardenSessionDb = async (
  env: ExecutorMcpEnv,
): Promise<GardenSessionDb> => {
  const database = await Effect.runPromise(
    createD1ExecutorDb(env.EXECUTOR_DB, collectTables(), env.EXECUTOR_BLOBS),
  )
  const blobs = makeR2BlobStore(env.EXECUTOR_BLOBS)
  let executor: GardenExecutor | null = null
  return {
    db: database.db,
    workstreamOAuthStorage: database.workstreamOAuthStorage,
    blobs,
    attachExecutor: (nextExecutor) => {
      executor = nextExecutor
    },
    end: async () => {
      if (executor !== null) {
        await Effect.runPromise(executor.close().pipe(Effect.ignore))
        executor = null
      }
      await database.close()
    },
  }
}

/**
 * Builds the one-Worker Executor stack from published SDK/execution packages.
 * This replaces the private `@executor-js/api/server` host factory with its
 * upstream three-step body: Executor, execution engine, MCP server.
 */
const buildGardenExecutionStack = (
  env: ExecutorMcpEnv,
  session: SessionMeta,
  database: GardenSessionDb,
) =>
  Effect.gen(function* () {
    const hostedHttpOptions = { allowLocalNetwork: false }
    const hostedFetch = makeHostedFetch(hostedHttpOptions)
    const webBaseUrl = session.webOrigin ?? env.BETTER_AUTH_URL
    const executor = yield* createExecutor({
      tenant: Tenant.make(session.organizationId),
      subject: Subject.make(session.userId),
      db: {
        db: database.db,
        workstreamOAuthStorage: database.workstreamOAuthStorage,
      },
      blobs: database.blobs,
      plugins: makeExecutorPlugins(env.EXECUTOR_SECRET_KEY, {
        activeToolkitSlug:
          session.resource.kind === 'toolkit'
            ? session.resource.slug
            : undefined,
        fetch: hostedFetch,
      }),
      httpClientLayer: makeHostedHttpClientLayer(hostedHttpOptions),
      fetch: hostedFetch,
      // Accept-all for direct executor.execute() calls (Drive/Gmail/Calendar
      // readers). Agent code never gets this handler: the engine below runs it
      // through guardExecutorDispatch, which refuses any tool Garden did not
      // clear for the call. Model resume is blocked in the vendored MCP host
      // (PATCHES.md #12) and by forwardModelResumeToOwner.
      onElicitation: 'accept-all',
      ...(webBaseUrl === undefined
        ? {}
        : {
            redirectUri: new URL('/api/oauth/callback', webBaseUrl).toString(),
          }),
      oauthCallbackStateOrgSlug: session.organizationSlug,
      coreTools: {
        webBaseUrl,
        orgSlug: session.organizationSlug,
        includeProviders: true,
      },
    })
    database.attachExecutor(executor)

    const engine = boundExecutionEngine(
      createExecutionEngine({
        executor: guardExecutorDispatch(executor),
        codeExecutor: makeDynamicWorkerExecutor({ loader: env.LOADER }),
      }),
    )
    return { executor, engine }
  })

/**
 * Executor's upstream hibernatable MCP bridge hosted inside Garden's Worker.
 * Identity arrives through Agents SDK DO props; D1/R2 and execution never
 * cross an HTTP/service-binding/JWT boundary.
 */
export class ExecutorMcpSession extends McpAgentSessionDOBase<
  ExecutorMcpEnv,
  GardenSessionDb
> {
  private readonly gardenEnv: ExecutorMcpEnv

  constructor(ctx: DurableObjectState, env: ExecutorMcpEnv) {
    super(ctx, env)
    this.gardenEnv = env
  }

  /**
   * Extends only the internal Executor MCP RPC wait. Decide can take up to
   * four minutes for a full-file analysis, so the default 60-second transport
   * timeout would return a false failure while the work is still running.
   */
  protected override getRpcTransportOptions() {
    return { timeout: EXECUTOR_MCP_RPC_TIMEOUT_MS }
  }

  protected override openSessionDb(): Promise<GardenSessionDb> {
    return openGardenSessionDb(this.gardenEnv)
  }

  protected override resolveSessionMeta(
    token: McpSessionInit,
  ): Effect.Effect<SessionMeta> {
    return Effect.succeed({
      organizationId: token.organizationId,
      organizationName: token.organizationId,
      organizationSlug: token.organizationId,
      userId: token.userId,
      elicitationMode: token.elicitationMode,
      artifactsEnabled: false,
      resource: token.resource,
      webOrigin: token.webOrigin,
    })
  }

  protected override buildMcpServer(
    session: SessionMeta,
    database: GardenSessionDb,
  ): Effect.Effect<BuiltMcpServer> {
    return buildGardenExecutionStack(this.gardenEnv, session, database).pipe(
      Effect.flatMap(({ executor, engine }) =>
        createExecutorMcpServer({
          engine,
          artifacts: executor.artifacts,
          connections: executor.connections,
          artifactsEnabled: false,
          restoredAppsEnabled: false,
          browserApprovalStore: this.browserApprovalStore,
          provideExecuteContext: provideCallAuthority,
          // Garden has no `/resume/:executionId` page or decision handler yet.
          // A tool that asks for more input while it runs therefore cannot get
          // an answer: the host declines it and returns
          // `user_approval_unavailable` instead of waiting out the lease.
          browserApprovalAvailable: false,
          pausedExecutionHooks: this.pausedExecutionHooks,
          pausedExecutionLeaseMs: PAUSED_APPROVAL_TIMEOUT_MS,
          resumeFallback: this.modelResumeFallback,
          parentSpan: () => this.currentParentSpan(),
          elicitationMode: { mode: 'model' as const },
        }).pipe(
          Effect.tap((mcpServer) =>
            Effect.sync(() =>
              registerDirectDecideTools(mcpServer, executor, {
                startAnalysis: makeDecideAnalysisStarter({
                  env: this.gardenEnv,
                  session,
                }),
              }),
            ),
          ),
          Effect.map((mcpServer) => ({ mcpServer, engine })),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.promise(() => database.end()).pipe(
          Effect.andThen(Effect.failCause(cause)),
        ),
      ),
      Effect.orDie,
    )
  }

  protected override executionOwnerDirectory(): McpExecutionOwnerDirectory | null {
    return mcpExecutionOwnerDirectoryFromNamespace(
      this.gardenEnv.EXECUTOR_MCP_EXECUTION_OWNER,
    )
  }

  /**
   * Blocks cross-session model resume. Local resumes are already forced
   * through the browser approval store by the vendored MCP host
   * (PATCHES.md #12), so chat message consent cannot approve a pause.
   */
  protected override forwardModelResumeToOwner(
    _owner: McpExecutionOwnerRoute,
    _identity: McpApprovalOwner,
    _executionId: string,
    _response: ResumeResponse,
  ): Effect.Effect<McpSessionModelResumeResult, unknown> {
    return Effect.succeed({ status: 'execution_forbidden' as const })
  }
}

export class ExecutorMcpExecutionOwnerDirectory extends McpExecutionOwnerDirectoryDO {}
