import { and, desc, eq } from 'drizzle-orm'
import { requireReturnedRow, schema } from '@/lib/server/db'
import type { AutomationsQueryDb } from './db'

export async function listAutomationTriggersByAutomationId(
  db: AutomationsQueryDb,
  automationId: string,
) {
  return await db
    .select()
    .from(schema.automationTrigger)
    .where(eq(schema.automationTrigger.automationId, automationId))
    .orderBy(desc(schema.automationTrigger.createdAt))
}

export async function getAutomationTriggerById(
  db: AutomationsQueryDb,
  input: { triggerId: string; automationId: string },
) {
  const [row] = await db
    .select()
    .from(schema.automationTrigger)
    .where(
      and(
        eq(schema.automationTrigger.id, input.triggerId),
        eq(schema.automationTrigger.automationId, input.automationId),
      ),
    )
    .limit(1)
  return row ?? null
}

export async function insertAutomationTrigger(
  db: AutomationsQueryDb,
  values: typeof schema.automationTrigger.$inferInsert,
) {
  return requireReturnedRow(
    await db.insert(schema.automationTrigger).values(values).returning(),
    'automation trigger',
  )
}

export async function updateAutomationTriggerById(
  db: AutomationsQueryDb,
  input: {
    triggerId: string
    values: Partial<typeof schema.automationTrigger.$inferInsert>
  },
) {
  const [updated] = await db
    .update(schema.automationTrigger)
    .set(input.values)
    .where(eq(schema.automationTrigger.id, input.triggerId))
    .returning()
  return updated ?? null
}

export async function deleteAutomationTriggerById(
  db: AutomationsQueryDb,
  input: { triggerId: string; automationId: string },
) {
  const [deleted] = await db
    .delete(schema.automationTrigger)
    .where(
      and(
        eq(schema.automationTrigger.id, input.triggerId),
        eq(schema.automationTrigger.automationId, input.automationId),
      ),
    )
    .returning()
  return deleted ?? null
}
