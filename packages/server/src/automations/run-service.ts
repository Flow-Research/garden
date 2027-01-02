import { and, desc, eq, inArray, sql } from 'drizzle-orm'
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

type AutomationRunRow = typeof schema.automationRun.$inferSelect
type AutomationConcurrencyPolicy = 'skip' | 'replace'
type ReplacedAutomationRun = {
  id: string
  hostName: string
  workflowInstanceId: string | null
  status: string
}

export type StartAutomationRunOutcome =
  | { kind: 'started'; runId: string; run: AutomationRunRow }
  | { kind: 'skipped'; runId: string; run: AutomationRunRow }

export class AutomationRunServiceError extends TaggedError(
  'AutomationRunServiceError',
)<{
  code:
    | 'agent_not_found'
    | 'automation_not_found'
    | 'invalid_config'
    | 'run_not_found'
    | 'runtime_error'
    | 'db_error'
    | 'unsupported_policy'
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

function parseConcurrencyPolicy(
  value: string,
): ResultValue<AutomationConcurrencyPolicy, AutomationRunServiceError> {
  if (value === 'skip' || value === 'replace') return Result.ok(value)
  if (value === 'queue') {
    return Result.err(
      new AutomationRunServiceError({
        code: 'unsupported_policy',
        message: 'Automation queue concurrency policy is not implemented.',
      }),
    )
  }
  return Result.err(
    new AutomationRunServiceError({
      code: 'invalid_config',
      message: `Invalid automation concurrency policy "${value}".`,
    }),
  )
}

/**
 * Resolves the automation-run-service Drizzle client through Hyperdrive's
 * pooled connection string. Previously called `drizzle(env.DATABASE_URL)` from
 * the neon-serverless driver, opening a fresh direct-to-Neon WebSocket pool per
 * call that bypassed Hyperdrive, never closed, and defeated Neon autosuspend.
 * `getPooledDb` memoizes one node-postgres pool per connection string per
 * isolate so Hyperdrive owns origin pooling and reaps idle connections.
 */
function getDb(env: AutomationRunEnv) {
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
          error: 'workflow_start_failed',
          completedAt: now,
          failureReason: 'workflow_start_failed',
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

/**
 * Workflows reports a missing instance with `instance.not_found` and an
 * already-ended one with `instance.not_running`. A queued run can be replaced
 * before its Workflow instance exists, so there may be nothing to signal.
 */
function isWorkflowInstanceGone(cause: unknown) {
  return (
    cause instanceof Error &&
    (cause.message.includes('instance.not_found') ||
      cause.message.includes('instance.not_running'))
  )
}

/**
 * Marks a superseded run as cancelled and counts it exactly once in the
 * automation totals. The update is guarded on the run still being live so a
 * concurrent runtime cancellation that already counted the row is not counted
 * twice. A replaced run that is no longer cancelled fails the replacement.
 */
async function finalizeReplacedAutomationRun(
  env: AutomationRunEnv,
  runId: string,
): Promise<ResultValue<void, AutomationRunServiceError>> {
  const db = getDb(env)
  const now = new Date()
  const result = await Result.tryPromise({
    try: async () => {
      await db.transaction(async (tx) => {
        const [cancelled] = await tx
          .update(schema.automationRun)
          .set({
            status: 'cancelled',
            completedAt: now,
            failureReason: 'replaced_by_automation',
            error: 'replaced_by_automation',
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.automationRun.id, runId),
              inArray(
                schema.automationRun.status,
                LIVE_AUTOMATION_RUN_STATUSES,
              ),
            ),
          )
          .returning({ automationId: schema.automationRun.automationId })
        if (!cancelled) return
        await tx
          .update(schema.automation)
          .set({
            updatedAt: now,
            runCount: sql`${schema.automation.runCount} + 1`,
          })
          .where(eq(schema.automation.id, cancelled.automationId))
      })

      const [run] = await db
        .select({ status: schema.automationRun.status })
        .from(schema.automationRun)
        .where(eq(schema.automationRun.id, runId))
        .limit(1)
      if (run && run.status !== 'cancelled') {
        throw new Error(
          `Expected replaced run ${runId} to be cancelled, got ${run.status}`,
        )
      }
    },
    catch: (cause) => serviceDbError('cancel replaced automation run', cause),
  })
  return result.isErr() ? Result.err(result.error) : Result.ok()
}

/**
 * Cancels one superseded run. The runtime abort and the Workflow cancel signal
 * are attempted independently so a failing signal cannot skip the abort. The
 * row stays live (with `cancelRequestedAt`) until the abort succeeds, so a
 * later dispatch retries an unfinished cancellation before starting a run.
 */
async function cancelReplacedAutomationRun(
  env: AutomationRunEnv,
  run: ReplacedAutomationRun,
): Promise<ResultValue<void, AutomationRunServiceError>> {
  let abortError: AutomationRunServiceError | null = null
  if (run.status === 'running') {
    const abortResult = await abortRunningAutomationRuntime({
      env,
      agentRuntimeName: run.hostName,
      runId: run.id,
    })
    if (abortResult.isErr()) abortError = abortResult.error
  }

  // Best-effort: a queued run may have no Workflow instance yet, and an
  // already-ended one reports instance.not_running.
  const workflowResult = await sendAutomationWorkflowControlEvent({
    env,
    workflowInstanceId: run.workflowInstanceId ?? run.id,
    event: { kind: 'cancel' },
    operation: 'cancel automation run workflow',
  })
  if (
    workflowResult.isErr() &&
    !isWorkflowInstanceGone(workflowResult.error.cause)
  ) {
    console.warn(
      'cancel automation run workflow event failed after abort:',
      workflowResult.error.cause,
    )
  }

  if (abortError) return Result.err(abortError)
  return finalizeReplacedAutomationRun(env, run.id)
}

/**
 * A started run must still be the live queued run before its Workflow starts.
 * A later replacement may have already superseded it while it was waiting for
 * an earlier cancellation; starting it then would run a cancelled row.
 */
async function verifyRunStillStartable(
  env: AutomationRunEnv,
  runId: string,
): Promise<ResultValue<boolean, AutomationRunServiceError>> {
  const db = getDb(env)
  const result = await Result.tryPromise({
    try: async () => {
      const [run] = await db
        .select({
          status: schema.automationRun.status,
          cancelRequestedAt: schema.automationRun.cancelRequestedAt,
        })
        .from(schema.automationRun)
        .where(eq(schema.automationRun.id, runId))
        .limit(1)
      return (
        run !== undefined &&
        run.status === 'queued' &&
        run.cancelRequestedAt === null
      )
    },
    catch: (cause) => serviceDbError('verify automation run startable', cause),
  })
  return result.isErr() ? Result.err(result.error) : Result.ok(result.value)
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
  const runId = input.runId ?? crypto.randomUUID()
  const now = new Date()
  const claimResult = await Result.tryPromise({
    try: async (): Promise<
      | { kind: 'error'; error: AutomationRunServiceError }
      | { kind: 'skipped'; run: AutomationRunRow }
      | {
          kind: 'started'
          run: AutomationRunRow
          replaced: ReplacedAutomationRun[]
        }
    > =>
      await db.transaction(async (tx) => {
        // Serialize every dispatch source for this automation on the same
        // transaction-scoped advisory lock: active-run check, skip/replace
        // decision, and run insert are one atomic step.
        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtextextended(${input.automationId}::text, 0))
        `)

        const [automation] = await tx
          .select({
            id: schema.automation.id,
            status: schema.automation.status,
            concurrencyPolicy: schema.automation.concurrencyPolicy,
          })
          .from(schema.automation)
          .where(
            and(
              eq(schema.automation.id, input.automationId),
              eq(schema.automation.workspaceId, input.workspaceId),
            ),
          )
          .limit(1)
        if (!automation) {
          return {
            kind: 'error',
            error: new AutomationRunServiceError({
              code: 'automation_not_found',
              message: 'Automation not found.',
            }),
          }
        }
        if (automation.status !== 'active') {
          return {
            kind: 'error',
            error: new AutomationRunServiceError({
              code: 'invalid_config',
              message: 'Automation is not active.',
            }),
          }
        }
        const policyResult = parseConcurrencyPolicy(
          automation.concurrencyPolicy,
        )
        if (policyResult.isErr()) {
          return { kind: 'error', error: policyResult.error }
        }
        const policy = policyResult.value

        const [agent] = await tx
          .select({
            id: schema.agent.id,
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
          .limit(1)
        if (!agent || agent.status === 'archived') {
          return {
            kind: 'error',
            error: new AutomationRunServiceError({
              code: 'agent_not_found',
              message: 'Agent not found.',
            }),
          }
        }

        const activeSelect = {
          id: schema.automationRun.id,
          status: schema.automationRun.status,
          hostName: schema.automationRun.hostName,
          workflowInstanceId: schema.automationRun.workflowInstanceId,
          cancelRequestedAt: schema.automationRun.cancelRequestedAt,
        }
        const activeRows =
          policy === 'replace'
            ? await tx
                .select(activeSelect)
                .from(schema.automationRun)
                .where(
                  and(
                    eq(schema.automationRun.automationId, input.automationId),
                    inArray(
                      schema.automationRun.status,
                      LIVE_AUTOMATION_RUN_STATUSES,
                    ),
                  ),
                )
                .orderBy(schema.automationRun.triggeredAt)
                .for('update')
            : await tx
                .select(activeSelect)
                .from(schema.automationRun)
                .where(
                  and(
                    eq(schema.automationRun.automationId, input.automationId),
                    inArray(
                      schema.automationRun.status,
                      LIVE_AUTOMATION_RUN_STATUSES,
                    ),
                  ),
                )
                .orderBy(desc(schema.automationRun.triggeredAt))
                .limit(1)

        if (activeRows.length > 0 && policy === 'skip') {
          const [skippedRun] = await tx
            .insert(schema.automationRun)
            .values({
              id: runId,
              workspaceId: input.workspaceId,
              automationId: input.automationId,
              triggerId: input.triggerId ?? null,
              source: input.source,
              status: 'skipped',
              agentId: input.agentId,
              hostName: agent.hostName ?? agent.id,
              triggeredAt: now,
              completedAt: now,
              failureReason: 'concurrency_policy_skip',
              triggerPayload: input.payload ?? null,
              updatedAt: now,
            })
            .returning()
          if (!skippedRun) {
            throw new Error('Expected skipped automation run insert row')
          }
          await tx
            .update(schema.automation)
            .set({
              lastRunAt: now,
              updatedAt: now,
              runCount: sql`${schema.automation.runCount} + 1`,
              skipCount: sql`${schema.automation.skipCount} + 1`,
            })
            .where(eq(schema.automation.id, input.automationId))
          return { kind: 'skipped', run: skippedRun }
        }

        // Every live row is superseded, including an earlier replaced run whose
        // cancellation failed and is still retrying. Rows stay live with
        // `cancelRequestedAt` until their runtime abort succeeds so later
        // dispatches can see and retry the unfinished cancellation.
        const replaced: ReplacedAutomationRun[] = []
        for (const active of activeRows) {
          if (active.cancelRequestedAt === null) {
            await tx
              .update(schema.automationRun)
              .set({ cancelRequestedAt: now, updatedAt: now })
              .where(eq(schema.automationRun.id, active.id))
          }
          replaced.push({
            id: active.id,
            hostName: active.hostName,
            workflowInstanceId: active.workflowInstanceId,
            status: active.status,
          })
        }

        const [run] = await tx
          .insert(schema.automationRun)
          .values({
            id: runId,
            workspaceId: input.workspaceId,
            automationId: input.automationId,
            triggerId: input.triggerId ?? null,
            source: input.source,
            status: 'queued',
            agentId: input.agentId,
            hostName: agent.hostName ?? agent.id,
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
          .returning()
        if (!run) throw new Error('Expected automation run insert row')
        await tx
          .update(schema.automation)
          .set({
            lastRunAt: now,
            updatedAt: now,
          })
          .where(eq(schema.automation.id, input.automationId))
        return { kind: 'started', run, replaced }
      }),
    catch: (cause) => serviceDbError('dispatch automation run', cause),
  })
  if (claimResult.isErr()) return Result.err(claimResult.error)
  const claim = claimResult.value
  if (claim.kind === 'error') return Result.err(claim.error)
  if (claim.kind === 'skipped') {
    return Result.ok({ kind: 'skipped', runId: claim.run.id, run: claim.run })
  }

  // Wait for every superseded run's cancellation before starting this run's
  // Workflow, including earlier replacements that are still pending.
  for (const replaced of claim.replaced) {
    const cancelResult = await cancelReplacedAutomationRun(env, replaced)
    if (cancelResult.isErr()) {
      const failedResult = await markAutomationStartFailed({
        env,
        runId: claim.run.id,
        error: cancelResult.error,
      })
      if (failedResult.isErr()) return Result.err(failedResult.error)
      return Result.err(cancelResult.error)
    }
  }

  // A later replacement may have superseded this run while it waited for the
  // earlier cancellation. Never start a Workflow for a cancelled row.
  const startableResult = await verifyRunStillStartable(env, claim.run.id)
  if (startableResult.isErr()) {
    const failedResult = await markAutomationStartFailed({
      env,
      runId: claim.run.id,
      error: startableResult.error,
    })
    if (failedResult.isErr()) return Result.err(failedResult.error)
    return Result.err(startableResult.error)
  }
  if (!startableResult.value) {
    return Result.err(
      new AutomationRunServiceError({
        code: 'runtime_error',
        message: 'Automation run was superseded before it started.',
      }),
    )
  }

  const startResult = await startAutomationRunRuntime({
    env,
    agentRuntimeName: claim.run.hostName,
    runId: claim.run.id,
  })
  if (startResult.isErr()) {
    const failedResult = await markAutomationStartFailed({
      env,
      runId: claim.run.id,
      error: startResult.error,
    })
    if (failedResult.isErr()) return Result.err(failedResult.error)
    return Result.err(startResult.error)
  }

  return Result.ok({
    kind: 'started',
    runId: claim.run.id,
    run: claim.run,
  })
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
