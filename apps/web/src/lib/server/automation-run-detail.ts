import { and, asc, eq } from 'drizzle-orm'
import { Result, type Result as ResultValue } from 'better-result'
import { connectorRegistry } from '@garden/connectors'
import { connectorToolForName } from '@garden/agent-runtime/src/chat-permissions'
import { runUsageSnapshotSchema } from '@garden/agent-runtime/src/run-usage'
import { getDb, schema } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import { AutomationApiError } from '@/lib/server/automations'

type TraceEvent = Record<string, unknown>

type StepTool = {
  connector: string | null
  action: string
  ok: boolean | null
  error_type: string | null
  duration_ms: number | null
}

type RunStep = {
  step: number
  tools: StepTool[]
  /** Tokens this step added to the run total; null when not saved. */
  tokens: number | null
}

function str(value: unknown) {
  return typeof value === 'string' && value ? value : null
}

function num(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** `tool_github_list_pull_requests` -> GitHub, "list pull requests". */
function describeTool(runtimeToolName: string) {
  const connectorTool = connectorToolForName(runtimeToolName)
  const connector = connectorTool
    ? (connectorRegistry.find((entry) => entry.id === connectorTool.connectorId)
        ?.label ?? connectorTool.connectorId)
    : null
  const action = (connectorTool?.toolName ?? runtimeToolName)
    .replace(/^tool_/, '')
    .replace(/_/g, ' ')
  return { connector, action }
}

/**
 * Groups a run's saved trace into model steps. The trace holds tool names,
 * outcomes and usage only, never tool input or output, because workspace
 * members can read it; this keeps to that.
 */
export function buildRunSteps(trace: TraceEvent[]): RunStep[] {
  const steps = new Map<number, RunStep>()
  const stepFor = (step: number) => {
    const existing = steps.get(step)
    if (existing) return existing
    const created: RunStep = { step, tools: [], tokens: null }
    steps.set(step, created)
    return created
  }

  // Tool events number steps from 0 within each turn; step_finished events
  // arrive once per step across the whole run.
  let modelStep = 0
  let turnOffset = 0
  let previousTotal = 0
  for (const event of trace) {
    const kind = str(event.kind)
    if (kind === 'turn_started') turnOffset = modelStep
    if (kind === 'tool_finished') {
      const toolName = str(event.toolName)
      if (!toolName) continue
      const inTurn = num(event.step)
      stepFor(inTurn === null ? modelStep : turnOffset + inTurn).tools.push({
        ...describeTool(toolName),
        ok: typeof event.ok === 'boolean' ? event.ok : null,
        error_type: str(event.error),
        duration_ms: num(event.durationMs),
      })
    }
    if (kind === 'step_finished') {
      const step = stepFor(modelStep)
      const usage = runUsageSnapshotSchema.safeParse(event.usage)
      if (usage.success) {
        step.tokens = Math.max(0, usage.data.total_tokens - previousTotal)
        previousTotal = usage.data.total_tokens
      }
      modelStep += 1
    }
  }
  return [...steps.values()].sort((a, b) => a.step - b.step)
}

/** Share of input tokens served from cache, from the run's saved usage. */
export function cachedInputShare(usageJson: unknown) {
  const usage = runUsageSnapshotSchema.safeParse(usageJson)
  if (!usage.success || usage.data.input_tokens <= 0) return null
  return Math.min(1, usage.data.cached_input_tokens / usage.data.input_tokens)
}

/** Loads one run of one automation, with the Decide analyses it started. */
export async function loadAutomationRun(args: {
  env: AppEnv
  automationId: string
  runId: string
}): Promise<
  ResultValue<
    | (typeof schema.automationRun.$inferSelect & {
        decideAnalysisRunIds: string[]
      })
    | null,
    AutomationApiError
  >
> {
  const db = await getDb(args.env)
  return Result.tryPromise({
    try: async () => {
      const [run] = await db
        .select()
        .from(schema.automationRun)
        .where(
          and(
            eq(schema.automationRun.id, args.runId),
            eq(schema.automationRun.automationId, args.automationId),
          ),
        )
        .limit(1)
      if (!run) return null
      const analyses = await db
        .select({ id: schema.decideAnalysisRun.id })
        .from(schema.decideAnalysisRun)
        .where(eq(schema.decideAnalysisRun.automationRunId, run.id))
        .orderBy(asc(schema.decideAnalysisRun.createdAt))
      return {
        ...run,
        decideAnalysisRunIds: analyses.map((analysis) => analysis.id),
      }
    },
    catch: (cause) =>
      new AutomationApiError({
        code: 'db_error',
        message: 'Failed to load automation run',
        cause,
      }),
  })
}
