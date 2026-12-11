import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { schema } from '@/lib/server/db'
import type { AutomationsQueryDb } from './db'

export async function listAutomationRunsByAutomationId(
  db: AutomationsQueryDb,
  input: {
    automationId: string
    source?: string
    limit?: number
    offset?: number
  },
) {
  const conditions = [
    eq(schema.automationRun.automationId, input.automationId),
  ]
  if (input.source) {
    conditions.push(eq(schema.automationRun.source, input.source))
  }

  return await db
    .select()
    .from(schema.automationRun)
    .where(and(...conditions))
    .orderBy(desc(schema.automationRun.triggeredAt))
    .limit(input.limit ?? 50)
    .offset(input.offset ?? 0)
}

export async function listDecideAnalysisRunIdsForAutomationRuns(
  db: AutomationsQueryDb,
  automationRunIds: string[],
) {
  if (automationRunIds.length === 0) return []

  return await db
    .select({
      id: schema.decideAnalysisRun.id,
      automationRunId: schema.decideAnalysisRun.automationRunId,
    })
    .from(schema.decideAnalysisRun)
    .where(
      inArray(schema.decideAnalysisRun.automationRunId, automationRunIds),
    )
    .orderBy(asc(schema.decideAnalysisRun.createdAt))
}
