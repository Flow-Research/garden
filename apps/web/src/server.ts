import { getChatFacetTarget, isAgentDoPath } from '@/lib/server/agent-do-path'
import handler from '@tanstack/react-start/server-entry'
import { routeAgentRequest } from 'agents'
import {
  AgentDO,
  AutomationRunSubAgent,
  AutomationTriggerDO,
  BrainAuditSubAgent,
  BrainWriteBackSubAgent,
  ChatSubAgent,
  IssueRunSubAgent,
  RunWorkflow,
  WorkspaceRealtimeDO,
} from '@garden/agent-runtime'
import { CalendarSyncWorkflow } from './calendar-sync-workflow'
import { ConnectorSyncWorkflow } from './connector-sync-workflow'
import {
  CALENDAR_SYNC_CRON,
  scheduleCalendarSyncs,
  scheduleMeetingAccessExpiry,
} from '@/lib/server/meeting-source/schedule'
import {
  CONNECTOR_SYNC_CRON,
  scheduleConnectorSyncs,
} from '@/lib/server/connector-sync/schedule'
import { DecideAnalysisWorkflow } from './decide-analysis-workflow'
import { GitHubRepoImportWorkflow } from './github-repo-import-workflow'
import { proxyToSandbox, Sandbox } from '@cloudflare/sandbox'
import { Result } from 'better-result'
import { createSessionAuth } from '@/lib/auth'
import type { AppEnv } from '@/lib/server/env'
import { bindAppEnv } from '@/lib/server/env'
import {
  requireAgentAccess,
  requireChatFacetAccess,
} from '@/lib/server/agent-do-router'
import { isAgentRuntimeName } from '@garden/server/runtime-bindings'
import {
  ISSUE_RUN_RECONCILE_CRON,
  reconcile,
} from '@/lib/server/issue-run-reconciler'
import {
  MODEL_HEALTH_CHECK_CRON,
  runModelHealthCheck,
} from '@/lib/server/model-health-check'
import {
  logBrainSyncDrainFailure,
  runBrainSyncDrain,
} from '@/lib/server/brain-sync/run'
import { runBrainPublishDrain } from '@/lib/server/brain-publish/run'
import {
  BrainSyncTicker,
  ensureBrainSyncTicker,
  logBrainSyncTickerFailure,
} from '@/lib/server/brain-sync/ticker'
import { brainSyncCrons } from '../../../deploy-targets.mjs'
import {
  createGardenLogger,
  errorFields,
  requestFields,
  responseFields,
  withRequestIdHeader,
  type GardenLogger,
  type GardenLogFields,
} from '@garden/observability/logger'
import {
  createAppRequestContext,
  getLoggedAuthSession,
} from '@/lib/server/context'
import { handleRealtimeConnect } from '@/lib/server/realtime'
import { capturePostHogException } from '@/lib/posthog-server'
import {
  ExecutorMcpExecutionOwnerDirectory,
  ExecutorMcpSession,
} from '@/lib/server/executor-engine/mcp'
import {
  isPostHogProxyRequest,
  proxyPostHogRequest,
} from '@/lib/server/posthog-proxy'

export { AgentDO }
export { AutomationRunSubAgent }
export { AutomationTriggerDO }
export { BrainAuditSubAgent }
export { BrainSyncTicker }
export { BrainWriteBackSubAgent }
export { ChatSubAgent }
export { IssueRunSubAgent }
export { RunWorkflow }
export { Sandbox }
export { WorkspaceRealtimeDO }
export { CalendarSyncWorkflow }
export { ConnectorSyncWorkflow }
export { DecideAnalysisWorkflow }
export { GitHubRepoImportWorkflow }
export { ExecutorMcpExecutionOwnerDirectory, ExecutorMcpSession }

type ServerEnv = AppEnv

const AGENT_DO_AUTH_CACHE_TTL_MS = 60_000
const AGENT_ROUTING_RETRY = { maxAttempts: 3 }
type AgentDoAuthCacheEntry = {
  expiresAt: number
  agentId: string
  workspaceId: string
}
const agentDoAuthCache = new Map<string, AgentDoAuthCacheEntry>()
const webLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'worker-entry',
})

/**
 * Sends worker-boundary exceptions to PostHog without delaying the response.
 * PostHog's Cloudflare Workers docs recommend `ctx.waitUntil()` with immediate
 * capture because isolates can end before queued flushes. Before this hook,
 * `Result.tryPromise` logged thrown request errors but did not create PostHog
 * Error Tracking events; after it, response behavior stays unchanged while the
 * edge-safe SDK records the exception. References: PostHog Cloudflare Workers
 * and Node error-tracking installation docs.
 */
function captureWorkerException(args: {
  ctx?: ExecutionContext
  error: unknown
  logger: GardenLogger
  distinctId?: string
  properties: Record<string | number, unknown>
}) {
  args.ctx?.waitUntil(
    Result.tryPromise({
      try: async () =>
        await capturePostHogException({
          error: args.error,
          distinctId: args.distinctId,
          properties: args.properties,
        }),
      catch: (cause) => cause,
    }).then((result) => {
      if (result.isErr()) {
        args.logger.warn('posthog.exception_capture.failed', {
          ...errorFields(result.error),
        })
      }
    }),
  )
}

function responseFromCaughtError(args: {
  event: string
  status: number
  fallback: string
  cause: unknown
  logger: GardenLogger
}) {
  const message =
    args.cause instanceof Error ? args.cause.message : args.fallback
  args.logger.error(args.event, {
    message,
    ...errorFields(args.cause),
  })

  return Response.json(
    {
      error: args.fallback,
    },
    {
      status: args.status >= 200 && args.status <= 599 ? args.status : 500,
    },
  )
}

function getAgentRuntimeNameFromRequest(request: Request) {
  const url = new URL(request.url)
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts[0] !== 'agents' || parts[1] !== 'agent-d-o') return null

  const agentRuntimeName = decodeURIComponent(parts[2] ?? '')
  if (!agentRuntimeName || !isAgentRuntimeName(agentRuntimeName)) {
    return null
  }

  return agentRuntimeName
}

/**
 * Route authenticated agent HTTP/WebSocket traffic through the SDK router.
 *
 * Before this used `getAgentByName(...).fetch(...)`, which performs an extra
 * RPC `setName()` handshake meant for RPC method calls. WebSocket connects then
 * logged Cloudflare's "RPC result was not disposed properly" warning before the
 * 101 handoff. The SDK router mirrors PartyServer routing: parse URL, set
 * routing headers, and call `namespace.get(id).fetch(...)` directly with retry.
 * Reference checked: installed `agents` / `partyserver` routeAgentRequest path.
 */
async function routeAgentDoRequest(request: Request, env: ServerEnv) {
  const agentRuntimeName = getAgentRuntimeNameFromRequest(request)
  if (!agentRuntimeName) return new Response('Not found', { status: 404 })

  // The SDK trusts these headers for internal routing and facet restoration.
  // Public clients select a target only through the authorized URL; the SDK
  // generates its own metadata after this boundary.
  const headers = new Headers(request.headers)
  for (const name of [
    'x-cf-agents-subagent-url',
    'x-partykit-props',
    'x-partykit-room',
    'x-partykit-namespace',
    'x-partykit-jurisdiction',
  ]) {
    headers.delete(name)
  }
  const response = await routeAgentRequest(
    new Request(request, { headers }),
    env,
    {
      routingRetry: AGENT_ROUTING_RETRY,
    },
  )
  return response ?? new Response('Not found', { status: 404 })
}

/**
 * Captures attribution fields before an agent request enters the Durable Object.
 * A 101 handoff can fail after auth but before completion logging, leaving
 * high-volume traffic unattributed. These fields log
 * only routing/shape metadata, never websocket keys or query values, so future
 * reconnect storms can be traced to the authenticated user/workspace that opened
 * the channel.
 */
function agentRequestAuditFields(request: Request) {
  const url = new URL(request.url)
  const upgrade = request.headers.get('upgrade')?.toLowerCase() ?? null

  return {
    route: 'agent',
    upgrade,
    isWebSocket: upgrade === 'websocket',
    hasPartyKitKey: url.searchParams.has('_pk'),
    userAgent: request.headers.get('user-agent'),
    country: request.headers.get('cf-ipcountry'),
  }
}

async function authorizeAgentRequest(
  request: Request,
  env: ServerEnv,
  logger: GardenLogger,
) {
  const agentRuntimeName = getAgentRuntimeNameFromRequest(request)
  if (!agentRuntimeName) {
    return {
      request,
      response: new Response('Not found', { status: 404 }),
      userId: null,
    }
  }

  const auth = await createSessionAuth(env, request)
  const session = await getLoggedAuthSession({
    auth,
    request,
    source: 'agent-router',
    fields: { route: 'agent', agentRuntimeName },
  })
  if (!session?.user) {
    logger.warn('agent.request.unauthorized')
    return {
      request,
      response: new Response('Unauthorized', { status: 401 }),
      userId: null,
    }
  }

  const userLogger = logger.child({ userId: session.user.id })
  const chatTarget = getChatFacetTarget(request.url)
  if (chatTarget.kind === 'invalid') {
    return {
      request,
      response: new Response('Not found', { status: 404 }),
      userId: session.user.id,
    }
  }

  const cacheKey = `${session.user.id}:${agentRuntimeName}`
  const now = Date.now()
  let access = agentDoAuthCache.get(cacheKey) ?? null
  if (chatTarget.kind === 'chat' || !access || access.expiresAt <= now) {
    const accessResult = await requireAgentAccess(
      env,
      agentRuntimeName,
      session,
      'connect',
    )
    if (accessResult.isErr()) {
      userLogger.warn('agent.request.access_denied', {
        agentRuntimeName,
        message: accessResult.error.message,
      })
      return {
        request,
        response: new Response('Not found', { status: 404 }),
        userId: session.user.id,
      }
    }

    access = {
      ...accessResult.value,
      expiresAt: now + AGENT_DO_AUTH_CACHE_TTL_MS,
    }
    agentDoAuthCache.set(cacheKey, access)
  }

  if (chatTarget.kind === 'chat') {
    const chatAccess = await requireChatFacetAccess(
      env,
      access,
      chatTarget.threadName,
      session,
    )
    if (chatAccess.isErr()) {
      userLogger.warn('agent.request.chat_access_denied', {
        agentRuntimeName,
        message: chatAccess.error.message,
      })
      return {
        request,
        response: new Response('Not found', { status: 404 }),
        userId: session.user.id,
      }
    }
  }

  userLogger.info('agent.request.connecting', {
    ...agentRequestAuditFields(request),
    agentRuntimeName,
    agentId: access.agentId,
    workspaceId: access.workspaceId,
  })

  return { request, response: null, userId: session.user.id }
}

function requestCompletionFields(
  response: Response,
  startedAt: number,
  extra?: GardenLogFields,
) {
  return {
    ...responseFields(response, startedAt),
    ...extra,
  }
}

/**
 * Logs framework-returned 5xx responses before they leave the Worker. The
 * TanStack app handler can convert a thrown route error into a generic HTTP 500
 * response, which means the top-level `Result.tryPromise` sees success and old
 * logs only said `web.request.completed`. This logging-only boundary keeps the
 * original response unchanged but records status, route, duration, and a small
 * redacted body preview so opaque `HTTPError` responses are searchable.
 */
async function logReturnedErrorResponse(input: {
  event: string
  response: Response
  startedAt: number
  logger: GardenLogger
  fields?: GardenLogFields
}) {
  if (input.response.status < 500 || input.response.status > 599) return

  // The response body is deliberately not logged: 5xx bodies can carry
  // provider payloads or secrets (same policy as api-logging.ts). Routes log
  // their own failure details where they have them.
  input.logger.error(
    input.event,
    requestCompletionFields(input.response, input.startedAt, input.fields),
  )
}

/**
 * One job per Cron Trigger pattern. Cloudflare dispatches a separate
 * `scheduled` event for each pattern in `triggers.crons`, so jobs fail
 * independently. The shared keys equal the crons in `wrangler.jsonc` and
 * `alchemy.run.ts`; the Brain sync job arms the ticker and drains under every
 * target's `brainSyncCron`. `server.test.ts` checks both.
 */
const scheduledJobs: Record<
  string,
  (env: ServerEnv, scheduledTime: number) => Promise<void>
> = {
  [ISSUE_RUN_RECONCILE_CRON]: async (env) => {
    const result = await reconcile(env)
    if (result.isErr()) {
      webLogger.error('issue_run.reconcile.failed', {
        message: result.error.message,
      })
    }
  },
  [CALENDAR_SYNC_CRON]: async (env, scheduledTime) => {
    const calendar = await Result.tryPromise({
      try: () => scheduleCalendarSyncs(env, scheduledTime),
      catch: (cause) => cause,
    })
    if (calendar.isErr()) {
      webLogger.error('calendar_sync.schedule_failed', {
        ...errorFields(calendar.error),
      })
      throw calendar.error
    }
  },
  [CONNECTOR_SYNC_CRON]: async (env, scheduledTime) => {
    const expiry = await Result.tryPromise({
      try: () => scheduleMeetingAccessExpiry(env),
      catch: (cause) => cause,
    })
    const connector = await Result.tryPromise({
      try: () => scheduleConnectorSyncs(env, scheduledTime),
      catch: (cause) => cause,
    })
    if (expiry.isErr()) {
      webLogger.error('meeting_access.expiry_failed', {
        ...errorFields(expiry.error),
      })
    }
    if (connector.isErr()) {
      webLogger.error('connector_sync.schedule_failed', {
        ...errorFields(connector.error),
      })
    }
    if (expiry.isErr()) throw expiry.error
    if (connector.isErr()) throw connector.error
  },
  [MODEL_HEALTH_CHECK_CRON]: async (env) => {
    await runModelHealthCheck(env)
  },
  ...Object.fromEntries(
    brainSyncCrons.map((cron) => [
      cron,
      async (env: ServerEnv) => {
        // Arm first, so a slow drain never delays restoring the ticker.
        const armed = await ensureBrainSyncTicker(env)
        if (armed.isErr()) logBrainSyncTickerFailure(armed.error)
        const result = await runBrainSyncDrain(env)
        if (result.isErr()) {
          logBrainSyncDrainFailure(result.error)
        }
        const publishResult = await runBrainPublishDrain(env)
        if (publishResult.isErr()) {
          webLogger.error('brain_publish.drain_failed', {
            message: publishResult.error.message,
          })
        }
      },
    ]),
  ),
}

export default {
  async scheduled(
    controller: ScheduledController,
    env: ServerEnv,
    ctx: ExecutionContext,
  ) {
    bindAppEnv(env)

    const job = scheduledJobs[controller.cron]
    if (!job) {
      webLogger.error('scheduled.unknown_cron', { cron: controller.cron })
      return
    }
    ctx.waitUntil(
      Result.tryPromise({
        try: async () => await job(env, controller.scheduledTime),
        catch: (cause) => cause,
      }).then((result) => {
        if (result.isErr()) {
          webLogger.error('scheduled.job_failed', {
            cron: controller.cron,
            ...errorFields(result.error),
          })
        }
      }),
    )
  },

  async fetch(request: Request, env: ServerEnv, ctx?: ExecutionContext) {
    bindAppEnv(env)

    if (isPostHogProxyRequest(request)) {
      return proxyPostHogRequest(request, env)
    }

    const startedAt = performance.now()
    const baseRequestFields = requestFields(request)
    const logger = webLogger.child(baseRequestFields)

    const sandboxResponse = await proxyToSandbox(request, env)
    if (sandboxResponse) {
      const response = withRequestIdHeader(
        sandboxResponse,
        baseRequestFields.requestId,
      )
      await logReturnedErrorResponse({
        event: 'web.request.response_error',
        response,
        startedAt,
        logger,
        fields: { route: 'sandbox' },
      })
      return response
    }

    const url = new URL(request.url)

    if (url.pathname === '/api/realtime') {
      const realtimeResult = await Result.tryPromise({
        try: async () => await handleRealtimeConnect(request, env),
        catch: (cause) => cause,
      })
      if (realtimeResult.isErr()) {
        return responseFromCaughtError({
          event: 'realtime.connect.failed',
          status: 500,
          fallback: 'Realtime connection failed',
          cause: realtimeResult.error,
          logger: webLogger,
        })
      }
      return withRequestIdHeader(
        realtimeResult.value,
        baseRequestFields.requestId,
      )
    }

    if (isAgentDoPath(url.pathname)) {
      const agentAuth = await authorizeAgentRequest(request, env, logger)
      if (agentAuth.response) {
        const response = withRequestIdHeader(
          agentAuth.response,
          baseRequestFields.requestId,
        )
        await logReturnedErrorResponse({
          event: 'web.request.response_error',
          response,
          startedAt,
          logger,
          fields: {
            route: 'agent-auth',
            ...(agentAuth.userId ? { userId: agentAuth.userId } : {}),
          },
        })
        return response
      }

      const agentLogger = agentAuth.userId
        ? logger.child({ userId: agentAuth.userId })
        : logger
      const agentResponse = await Result.tryPromise({
        try: async () => await routeAgentDoRequest(agentAuth.request, env),
        catch: (cause) => cause,
      })
      if (agentResponse.isErr()) {
        captureWorkerException({
          ctx,
          error: agentResponse.error,
          logger: agentLogger,
          distinctId: agentAuth.userId ?? undefined,
          properties: {
            event: 'agent.request.failed',
            route: 'agent',
            ...baseRequestFields,
          },
        })
        return responseFromCaughtError({
          event: 'agent.request.failed',
          status: 502,
          fallback: 'Agent request failed',
          cause: agentResponse.error,
          logger: agentLogger,
        })
      }

      if (agentResponse.value) {
        const response = withRequestIdHeader(
          agentResponse.value,
          baseRequestFields.requestId,
        )
        await logReturnedErrorResponse({
          event: 'web.request.response_error',
          response,
          startedAt,
          logger: agentLogger,
          fields: { route: 'agent' },
        })
        return response
      }
    }

    const appContext = createAppRequestContext(env, request, (promise) =>
      ctx?.waitUntil(promise),
    )
    const appResponse = await Result.tryPromise({
      try: async () => handler.fetch(request, { context: appContext }),
      catch: (cause) => cause,
    })

    const cachedSession = appContext.auth.getCachedSession()
    const sessionResult = cachedSession
      ? await Result.tryPromise({
          try: async () => await cachedSession,
          catch: (cause) => cause,
        })
      : null
    if (sessionResult?.isErr()) {
      logger.warn(
        'auth.session.log_context_failed',
        errorFields(sessionResult.error),
      )
    }
    const session = sessionResult?.isOk() ? sessionResult.value : null
    const appLogger = session?.user?.id
      ? logger.child({ userId: session.user.id })
      : logger

    const closeResult = await Result.tryPromise({
      try: async () => await appContext.close(),
      catch: (cause) => cause,
    })
    if (closeResult.isErr()) {
      appLogger.warn(
        'web.request.db_close_failed',
        errorFields(closeResult.error),
      )
    }

    if (appResponse.isOk()) {
      const response = withRequestIdHeader(
        appResponse.value,
        baseRequestFields.requestId,
      )
      await logReturnedErrorResponse({
        event: 'web.request.response_error',
        response,
        startedAt,
        logger: appLogger,
        fields: { route: 'tanstack-start' },
      })
      if (response.status >= 500) {
        captureWorkerException({
          ctx,
          error: new Error(
            `${request.method} ${new URL(request.url).pathname} returned ${response.status}`,
          ),
          logger: appLogger,
          distinctId: session?.user?.id,
          properties: {
            event: 'web.request.response_error',
            route: 'tanstack-start',
            status: response.status,
            workspace_id: session?.session.activeOrganizationId ?? null,
            ...baseRequestFields,
          },
        })
      }
      return response
    }

    captureWorkerException({
      ctx,
      error: appResponse.error,
      logger: appLogger,
      distinctId: session?.user?.id,
      properties: {
        event: 'web.request.failed',
        route: 'tanstack-start',
        ...baseRequestFields,
      },
    })

    return responseFromCaughtError({
      event: 'web.request.failed',
      status: 500,
      fallback: 'Application request failed',
      cause: appResponse.error,
      logger: appLogger,
    })
  },
} satisfies ExportedHandler<ServerEnv>
