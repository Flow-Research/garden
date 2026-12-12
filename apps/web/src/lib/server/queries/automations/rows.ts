import { and, eq, sql } from 'drizzle-orm'
import { requireReturnedRow, schema } from '@/lib/server/db'
import type { AutomationsQueryDb } from './db'

export async function getAutomationById(
  db: AutomationsQueryDb,
  automationId: string,
) {
  const [row] = await db
    .select()
    .from(schema.automation)
    .where(eq(schema.automation.id, automationId))
    .limit(1)
  return row ?? null
}

export async function findActiveAgentInWorkspace(
  db: AutomationsQueryDb,
  input: { workspaceId: string; agentId: string },
) {
  const [agent] = await db
    .select({ id: schema.agent.id })
    .from(schema.agent)
    .where(
      and(
        eq(schema.agent.id, input.agentId),
        eq(schema.agent.workspaceId, input.workspaceId),
        sql`${schema.agent.status} <> 'archived'`,
      ),
    )
    .limit(1)
  return agent ?? null
}

export async function insertAutomation(
  db: AutomationsQueryDb,
  values: typeof schema.automation.$inferInsert,
) {
  return requireReturnedRow(
    await db.insert(schema.automation).values(values).returning(),
    'automation',
  )
}

export async function updateAutomationById(
  db: AutomationsQueryDb,
  input: {
    automationId: string
    values: Partial<typeof schema.automation.$inferInsert>
  },
) {
  const [updated] = await db
    .update(schema.automation)
    .set(input.values)
    .where(eq(schema.automation.id, input.automationId))
    .returning()
  return updated ?? null
}

export async function archiveAutomationById(
  db: AutomationsQueryDb,
  automationId: string,
) {
  return updateAutomationById(db, {
    automationId,
    values: { status: 'archived', updatedAt: new Date() },
  })
}
