import { and, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm'
import { CronExpressionParser } from 'cron-parser'
import { Result } from 'better-result'
import { schema, type Db } from '@/lib/server/db'
import type { AutomationStatus } from '@/lib/api/automations-contract'

const RECENT_RUN_LIMIT = 7
const SUMMARY_MAX_CHARS = 140
const FINISHED_STATUSES = ['completed', 'failed', 'cancelled'] as const

type ScheduleTrigger = {
  cronExpression: string | null
  timezone: string | null
  enabled: boolean
  updatedAt: Date
}

/** First non-empty line of the text, cut to one list line. */
export function summaryLine(text: string | null | undefined) {
  const line = text
    ?.split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (!line) return null
  if (line.length <= SUMMARY_MAX_CHARS) return line
  return `${line.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…`
}

function cronTimes(trigger: ScheduleTrigger, now: Date) {
  if (!trigger.enabled || !trigger.cronExpression || !trigger.timezone)
    return null
  const { cronExpression, timezone } = trigger
  const parsed = Result.try(() => ({
    next: CronExpressionParser.parse(cronExpression, {
      currentDate: now,
      tz: timezone,
    })
      .next()
      .toDate(),
    previous: CronExpressionParser.parse(cronExpression, {
      currentDate: now,
      tz: timezone,
    })
      .prev()
      .toDate(),
  }))
  return parsed.isOk() ? { ...parsed.value, timezone } : null
}

/**
 * Next fire time and the newest missed fire time, worked out from each
 * enabled schedule. A fire time is missed when it is later than the
 * schedule's own `updatedAt` and no scheduled run was recorded at or after
 * it. Turning the workflow off or on, and editing the schedule, touch that
 * field (`syncAutomationSchedules`, `uninstallAutomationSchedules`); runs and
 * schedule fires never write the trigger row, so run activity cannot hide a
 * missed run. A paused workflow has neither.
 */
export function scheduleHealth(args: {
  status: string
  triggers: ScheduleTrigger[]
  lastScheduledRunAt: Date | null
  now: Date
}) {
  const empty = {
    nextRunAt: null,
    nextRunTimezone: null,
    missedRunAt: null,
  } as const
  if (args.status !== 'active') return empty

  let nextRunAt: Date | null = null
  let nextRunTimezone: string | null = null
  let missedRunAt: Date | null = null
  for (const trigger of args.triggers) {
    const times = cronTimes(trigger, args.now)
    if (!times) continue
    if (!nextRunAt || times.next < nextRunAt) {
      nextRunAt = times.next
      nextRunTimezone = times.timezone
    }
    const expectedSinceChange = times.previous > trigger.updatedAt
    const ran =
      args.lastScheduledRunAt !== null &&
      args.lastScheduledRunAt >= times.previous
    if (expectedSinceChange && !ran) {
      if (!missedRunAt || times.previous > missedRunAt)
        missedRunAt = times.previous
    }
  }
  return { nextRunAt, nextRunTimezone, missedRunAt }
}

function iso(value: Date | null) {
  return value ? value.toISOString() : null
}

/**
 * Loads one page of list rows, shaped for `automationListItemSchema`; the
 * route parses them before sending. Triggers, the last seven runs, the newest
 * finished run, and the newest scheduled run each take one query for the
 * whole page, not one per workflow.
 */
export async function listAutomationItems(args: {
  db: Db
  workspaceId: string
  status?: AutomationStatus
  limit: number
  offset: number
  now: Date
}) {
  const { db } = args
  const rows = await db
    .select({
      id: schema.automation.id,
      title: schema.automation.title,
      description: schema.automation.description,
      systemPrompt: schema.automation.systemPrompt,
      assigneeAgentId: schema.automation.assigneeAgentId,
      assigneeAgentName: schema.agent.name,
      status: schema.automation.status,
      lastRunAt: schema.automation.lastRunAt,
    })
    .from(schema.automation)
    .innerJoin(
      schema.agent,
      eq(schema.agent.id, schema.automation.assigneeAgentId),
    )
    .where(
      and(
        eq(schema.automation.workspaceId, args.workspaceId),
        args.status
          ? eq(schema.automation.status, args.status)
          : ne(schema.automation.status, 'archived'),
      ),
    )
    .orderBy(desc(schema.automation.updatedAt))
    .limit(args.limit)
    .offset(args.offset)
  if (rows.length === 0) return []

  const ids = rows.map((row) => row.id)
  const [triggers, recentRuns, lastFinished, lastScheduled] = await Promise.all(
    [
      db
        .select({
          automationId: schema.automationTrigger.automationId,
          cronExpression: schema.automationTrigger.cronExpression,
          timezone: schema.automationTrigger.timezone,
          enabled: schema.automationTrigger.enabled,
          updatedAt: schema.automationTrigger.updatedAt,
        })
        .from(schema.automationTrigger)
        .where(
          and(
            inArray(schema.automationTrigger.automationId, ids),
            eq(schema.automationTrigger.kind, 'schedule'),
          ),
        ),
      loadRecentRuns(db, ids),
      db
        .selectDistinctOn([schema.automationRun.automationId], {
          automationId: schema.automationRun.automationId,
          status: schema.automationRun.status,
        })
        .from(schema.automationRun)
        .where(
          and(
            inArray(schema.automationRun.automationId, ids),
            inArray(schema.automationRun.status, [...FINISHED_STATUSES]),
          ),
        )
        .orderBy(
          schema.automationRun.automationId,
          desc(schema.automationRun.triggeredAt),
        ),
      db
        .selectDistinctOn([schema.automationRun.automationId], {
          automationId: schema.automationRun.automationId,
          triggeredAt: schema.automationRun.triggeredAt,
        })
        .from(schema.automationRun)
        .where(
          and(
            inArray(schema.automationRun.automationId, ids),
            eq(schema.automationRun.source, 'schedule'),
          ),
        )
        .orderBy(
          schema.automationRun.automationId,
          desc(schema.automationRun.triggeredAt),
        ),
    ],
  )

  return rows.map((row) => {
    const health = scheduleHealth({
      status: row.status,
      triggers: triggers.filter((trigger) => trigger.automationId === row.id),
      lastScheduledRunAt:
        lastScheduled.find((run) => run.automationId === row.id)?.triggeredAt ??
        null,
      now: args.now,
    })
    return {
      id: row.id,
      title: row.title,
      summary: summaryLine(row.description) ?? summaryLine(row.systemPrompt),
      assignee_agent_id: row.assigneeAgentId,
      assignee_agent_name: row.assigneeAgentName,
      status: row.status,
      last_run_at: iso(row.lastRunAt),
      next_run_at: iso(health.nextRunAt),
      next_run_timezone: health.nextRunTimezone,
      missed_run_at: iso(health.missedRunAt),
      last_finished_status:
        lastFinished.find((run) => run.automationId === row.id)?.status ?? null,
      recent_runs: recentRuns.get(row.id) ?? [],
    }
  })
}

async function loadRecentRuns(db: Db, ids: string[]) {
  const ranked = db.$with('ranked_runs').as(
    db
      .select({
        id: schema.automationRun.id,
        automationId: schema.automationRun.automationId,
        status: schema.automationRun.status,
        triggeredAt: schema.automationRun.triggeredAt,
        rank: sql<number>`row_number() over (partition by ${schema.automationRun.automationId} order by ${schema.automationRun.triggeredAt} desc)`.as(
          'rank',
        ),
      })
      .from(schema.automationRun)
      .where(inArray(schema.automationRun.automationId, ids)),
  )
  const rows = await db
    .with(ranked)
    .select()
    .from(ranked)
    .where(lte(ranked.rank, RECENT_RUN_LIMIT))
    .orderBy(ranked.automationId, desc(ranked.triggeredAt))
  const byAutomation = new Map<
    string,
    Array<{ id: string; status: string; triggered_at: string | null }>
  >()
  for (const run of rows) {
    const list = byAutomation.get(run.automationId) ?? []
    list.push({
      id: run.id,
      status: run.status,
      triggered_at: iso(run.triggeredAt),
    })
    byAutomation.set(run.automationId, list)
  }
  return byAutomation
}
