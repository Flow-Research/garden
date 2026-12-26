import { and, eq, inArray, sql } from 'drizzle-orm'
import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { getPooledDb } from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import type { RunFailure } from '@garden/core/runs/failure'
import {
  RUN_WORKFLOW_CONTROL_EVENT_TYPE,
  isAgentRuntimeName,
  type AgentDONamespace,
  type HyperdriveConnection,
  type RunWorkflowBinding,
  type RunWorkflowControlEvent,
} from '../runtime-bindings'

const LIVE_AUTOMATION_RUN_STATUSES = ['queued', 'running'] as const

export type AutomationRunEnv = {
  HYPERDRIVE: HyperdriveConnection
  RUN_WORKFLOW?: RunWorkflowBinding
  AgentDO?: AgentDONamespace<{
    startAutomationRunWorkflow: (input: { runId: string }) => Promise<void>
    cancelAutomationRun: (input: { runId: string }) => Promise<void>
  }>
}

export type StartAutomationRunInput = {
  workspaceId: string
  automationId: string
  triggerId?: string | null
  source: 'schedule' | 'manual' | 'webhook' | 'api'
  runId?: string
  agentId: string
  trigger?: {
    correlationId?: string
  }
  actor: { type: 'member' | 'agent' | 'system'; id: string }
  payload?: unknown
  contextSnapshot?: Record<string, unknown>
}

export type CancelAutomationRunInput = {
  workspaceId: string
  runId: string
  actor: { type: 'member' | 'agent' | 'system'; id: string }
  reason: string
}

export type StartAutomationRunOutcome = {
  kind: 'started'
  runId: string
}

export class AutomationRunServiceError extends TaggedError(
  'AutomationRunServiceError',
)<{
  code:
    | 'agent_not_found'
    | 'automation_not_found'
    | 'run_not_found'
    | 'runtime_error'
    | 'db_error'
  message: string
  cause?: unknown
}>() {}

// The driver's message stays on `cause` for logs; `message` reaches API clients
// and must not carry raw Postgres error text.
function serviceDbError(operation: string, cause: unknown) {
  return new AutomationRunServiceError({
    code: 'db_error',
    message: `${operation} failed`,
    cause,
  })
}

function runtimeError(operation: string, cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause)
  return new AutomationRunServiceError({
    code: 'runtime_error',
    message: `${operation} failed: ${message}`,
    cause,
  })
}

/**
 * Resolves the automation-run-service Drizzle client through Hyperdrive's
 * pooled connection string. Previously called `drizzle(env.DATABASE_URL)` from
 * the neon-serverless driver, opening a fresh direct-to-Neon WebSocket pool per
 * call that bypassed Hyperdrive, never closed, and defeated Neon autosuspend.
 * `getPooledDb` memoizes one node-postgres pool per connection string per
 * isolate so Hyperdrive owns origin pooling and reaps idle connections.
 */
function getDb(env: Pick<AutomationRunEnv, 'HYPERDRIVE'>) {
  return getPooledDb(env.HYPERDRIVE.connectionString)
}

function getAutomationAgentDoStub(
  env: AutomationRunEnv,
  agentRuntimeName: string,
): ResultValue<
  ReturnType<NonNullable<AutomationRunEnv['AgentDO']>['get']>,
  AutomationRunServiceError
> {
  if (!agentRuntimeName || !isAgentRuntimeName(agentRuntimeName)) {
    return Result.err(
      new AutomationRunServiceError({
        code: 'runtime_error',
        message: 'Agent runtime name is invalid.',
      }),
    )
  }

  if (!env.AgentDO) {
    return Result.err(
      new AutomationRunServiceError({
        code: 'runtime_error',
        message: 'AgentDO runtime binding is not configured.',
      }),
    )
  }

  return Result.ok(env.AgentDO.get(env.AgentDO.idFromName(agentRuntimeName)))
}

async function startAutomationRunRuntime(args: {
  env: AutomationRunEnv
  agentRuntimeName: string
  runId: string
}): Promise<ResultValue<void, AutomationRunServiceError>> {
  const stubResult = getAutomationAgentDoStub(args.env, args.agentRuntimeName)
  if (stubResult.isErr()) return Result.err(stubResult.error)

  const result = await Result.tryPromise({
    try: async () =>
      await stubResult.value.startAutomationRunWorkflow({ runId: args.runId }),
    catch: (cause) => runtimeError('start automation run workflow', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  return Result.ok()
}

async function sendAutomationWorkflowControlEvent(args: {
  env: AutomationRunEnv
  workflowInstanceId: string
  event: RunWorkflowControlEvent
  operation: string
}): Promise<ResultValue<void, AutomationRunServiceError>> {
  const workflow = args.env.RUN_WORKFLOW
  if (!workflow) {
    return Result.err(
      new AutomationRunServiceError({
        code: 'runtime_error',
        message: 'RUN_WORKFLOW binding is not configured.',
      }),
    )
  }

  const result = await Result.tryPromise({
    try: async () => {
      const instance = await workflow.get(args.workflowInstanceId)
      await instance.sendEvent({
        type: RUN_WORKFLOW_CONTROL_EVENT_TYPE,
        payload: args.event,
      })
    },
    catch: (cause) => runtimeError(args.operation, cause),
  })
  if (result.isErr()) return Result.err(result.error)
  return Result.ok()
}

async function abortRunningAutomationRuntime(args: {
  env: AutomationRunEnv
  agentRuntimeName: string
  runId: string
}): Promise<ResultValue<void, AutomationRunServiceError>> {
  const stubResult = getAutomationAgentDoStub(args.env, args.agentRuntimeName)
  if (stubResult.isErr()) return Result.err(stubResult.error)

  const result = await Result.tryPromise({
    try: async () =>
      await stubResult.value.cancelAutomationRun({ runId: args.runId }),
    catch: (cause) =>
      runtimeError('abort running automation run runtime', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  return Result.ok()
}

async function markAutomationStartFailed(args: {
  env: AutomationRunEnv
  runId: string
  error: AutomationRunServiceError
}): Promise<ResultValue<void, AutomationRunServiceError>> {
  const db = getDb(args.env)
  const now = new Date()
  const writeResult = await Result.tryPromise({
    try: async () => {
      const [failedRun] = await db
        .update(schema.automationRun)
        .set({
          status: 'failed',
          error: args.error.message,
          completedAt: now,
          failureReason: args.error.message,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.automationRun.id, args.runId),
            inArray(schema.automationRun.status, LIVE_AUTOMATION_RUN_STATUSES),
          ),
        )
        .returning({ id: schema.automationRun.id })
      if (!failedRun) return false
      return true
    },
    catch: (cause) =>
      serviceDbError('mark automation workflow start failure', cause),
  })
  if (writeResult.isErr()) return Result.err(writeResult.error)
  return Result.ok()
}

/** One entry in a run's timeline, `result_json.observability.trace`. */
export type AutomationTraceEvent = {
  ts: string
  kind:
    | 'turn_started'
    | 'tool_started'
    | 'tool_finished'
    | 'step_finished'
    | 'run_completed'
    | 'run_failed'
  step?: number
  toolName?: string
  toolCallId?: string
  durationMs?: number
  resultChars?: number
  ok?: boolean
  finishReason?: string
  error?: string
  usage?: Record<string, unknown> | null
}

/**
 * Builds the next `result_json` with one timeline entry appended. A status
 * update uses it too, so a terminal entry and its status commit together.
 * `jsonb_set` would drop the write: it never creates a missing parent key.
 */
export function appendAutomationTrace(event: AutomationTraceEvent) {
  return sql`coalesce(${schema.automationRun.resultJson}, '{}'::jsonb) || jsonb_build_object(
    'observability',
    coalesce(${schema.automationRun.resultJson}->'observability', '{}'::jsonb) || jsonb_build_object(
      'trace',
      coalesce(
        ${schema.automationRun.resultJson}->'observability'->'trace',
        '[]'::jsonb
      ) || jsonb_build_array(${JSON.stringify(event)}::jsonb),
      'traceUpdatedAt',
      ${event.ts}::text
    )
  )`
}

/**
 * Marks a live automation run failed and counts it on its automation. It
 * writes only to Postgres, so `RunWorkflow` can close a run whose Agent
 * Durable Object cannot start. `closed` is false when the run had already
 * ended, which makes a retry or a race with a finished turn harmless.
 */
export async function failAutomationRun(
  env: Pick<AutomationRunEnv, 'HYPERDRIVE'>,
  input: { runId: string; failure: RunFailure },
): Promise<ResultValue<{ closed: boolean }, AutomationRunServiceError>> {
  const db = getDb(env)
  const now = new Date()
  const event: AutomationTraceEvent = {
    ts: now.toISOString(),
    kind: 'run_failed',
    error: input.failure.cause,
  }
  const result = await Result.tryPromise({
    try: async () =>
      db.transaction(async (tx) => {
        const [failedRun] = await tx
          .update(schema.automationRun)
          .set({
            status: 'failed',
            error: input.failure.cause,
            failureReason: input.failure.cause,
            completedAt: now,
            updatedAt: now,
            resultJson: sql`${appendAutomationTrace(event)} || ${JSON.stringify({ resolution: 'failed', reason: input.failure.cause })}::jsonb`,
          })
          .where(
            and(
              eq(schema.automationRun.id, input.runId),
              inArray(
                schema.automationRun.status,
                LIVE_AUTOMATION_RUN_STATUSES,
              ),
            ),
          )
          .returning({ automationId: schema.automationRun.automationId })
        if (!failedRun) return { closed: false }
        await tx
          .update(schema.automation)
          .set({
            lastRunAt: now,
            updatedAt: now,
            runCount: sql`${schema.automation.runCount} + 1`,
            failureCount: sql`${schema.automation.failureCount} + 1`,
          })
          .where(eq(schema.automation.id, failedRun.automationId))
        return { closed: true }
      }),
    catch: (cause) =>
      serviceDbError('force close failed automation run', cause),
  })
  return result
}

export async function startAutomationRun(
  env: AutomationRunEnv,
  input: StartAutomationRunInput,
): Promise<ResultValue<StartAutomationRunOutcome, AutomationRunServiceError>> {
  const db = getDb(env)
  const lookupResult = await Result.tryPromise({
    try: async () => {
      const [[automation], [agent]] = await Promise.all([
        db
          .select({ id: schema.automation.id })
          .from(schema.automation)
          .where(
            and(
              eq(schema.automation.id, input.automationId),
              eq(schema.automation.workspaceId, input.workspaceId),
            ),
          )
          .limit(1),
        db
          .select({
            id: schema.agent.id,
            workspaceId: schema.agent.workspaceId,
            hostName: schema.agent.hostName,
            status: schema.agent.status,
          })
          .from(schema.agent)
          .where(
            and(
              eq(schema.agent.id, input.agentId),
              eq(schema.agent.workspaceId, input.workspaceId),
            ),
          )
          .limit(1),
      ])
      return { automation: automation ?? null, agent: agent ?? null }
    },
    catch: (cause) => serviceDbError('load automation run inputs', cause),
  })
  if (lookupResult.isErr()) return Result.err(lookupResult.error)

  const { automation, agent } = lookupResult.value
  if (!automation) {
    return Result.err(
      new AutomationRunServiceError({
        code: 'automation_not_found',
        message: 'Automation not found.',
      }),
    )
  }
  if (!agent || agent.status === 'archived') {
    return Result.err(
      new AutomationRunServiceError({
        code: 'agent_not_found',
        message: 'Agent not found.',
      }),
    )
  }

  const agentRuntimeName = agent.hostName ?? agent.id
  const runId = input.runId ?? crypto.randomUUID()
  const now = new Date()
  const writeResult = await Result.tryPromise({
    try: async () => {
      await db.insert(schema.automationRun).values({
        id: runId,
        workspaceId: input.workspaceId,
        automationId: input.automationId,
        triggerId: input.triggerId ?? null,
        source: input.source,
        status: 'queued',
        agentId: input.agentId,
        hostName: agentRuntimeName,
        workflowInstanceId: runId,
        triggerPayload: input.payload ?? null,
        contextSnapshot: {
          kind: 'automation',
          source: input.source,
          trigger: input.trigger ?? {},
          actor: input.actor,
          payload: input.payload ?? null,
          ...input.contextSnapshot,
        },
        triggeredAt: now,
        updatedAt: now,
      })
    },
    catch: (cause) => serviceDbError('create automation run', cause),
  })
  if (writeResult.isErr()) return Result.err(writeResult.error)

  const startResult = await startAutomationRunRuntime({
    env,
    agentRuntimeName,
    runId,
  })
  if (startResult.isErr()) {
    const failedResult = await markAutomationStartFailed({
      env,
      runId,
      error: startResult.error,
    })
    if (failedResult.isErr()) return Result.err(failedResult.error)
    return Result.err(startResult.error)
  }

  return Result.ok({ kind: 'started', runId })
}

export async function cancelAutomationRun(
  env: AutomationRunEnv,
  input: CancelAutomationRunInput,
): Promise<ResultValue<void, AutomationRunServiceError>> {
  const db = getDb(env)
  const result = await Result.tryPromise({
    try: async () => {
      const [run] = await db
        .select()
        .from(schema.automationRun)
        .where(
          and(
            eq(schema.automationRun.id, input.runId),
            eq(schema.automationRun.workspaceId, input.workspaceId),
          ),
        )
        .limit(1)
      if (!run) return { kind: 'missing' as const }

      const previousStatus = run.status
      const [updatedRun] = await db
        .update(schema.automationRun)
        .set({
          cancelRequestedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.automationRun.id, input.runId),
            inArray(schema.automationRun.status, LIVE_AUTOMATION_RUN_STATUSES),
          ),
        )
        .returning({ id: schema.automationRun.id })
      if (!updatedRun) return { kind: 'ignored' as const }
      return {
        kind: 'cancelled' as const,
        agentRuntimeName: run.hostName,
        previousStatus,
        workflowInstanceId: run.workflowInstanceId,
      }
    },
    catch: (cause) => serviceDbError('cancel automation run', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  if (result.value.kind === 'missing') {
    return Result.err(
      new AutomationRunServiceError({
        code: 'run_not_found',
        message: 'Automation run not found.',
      }),
    )
  }
  if (result.value.kind === 'ignored') return Result.ok()

  const workflowResult = await sendAutomationWorkflowControlEvent({
    env,
    workflowInstanceId: result.value.workflowInstanceId ?? input.runId,
    event: { kind: 'cancel' },
    operation: 'cancel automation run workflow',
  })
  if (workflowResult.isErr()) return Result.err(workflowResult.error)

  if (result.value.previousStatus === 'running') {
    const abortResult = await abortRunningAutomationRuntime({
      env,
      agentRuntimeName: result.value.agentRuntimeName,
      runId: input.runId,
    })
    if (abortResult.isErr()) return Result.err(abortResult.error)
  }
  return Result.ok()
}
