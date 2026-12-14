import { and, desc, eq, ne } from 'drizzle-orm'
import { automationStatusValues } from '@garden/db/schema/automation-values'
import { schema } from '@/lib/server/db'
import type { AutomationsQueryDb } from './db'

type AutomationStatus = (typeof automationStatusValues)[number]

export type ListWorkspaceAutomationsInput = {
  workspaceId: string
  status?: AutomationStatus
  limit?: number
  offset?: number
}

export async function listWorkspaceAutomations(
  db: AutomationsQueryDb,
  input: ListWorkspaceAutomationsInput,
) {
  const conditions = [eq(schema.automation.workspaceId, input.workspaceId)]
  if (input.status) {
    conditions.push(eq(schema.automation.status, input.status))
  } else {
    conditions.push(ne(schema.automation.status, 'archived'))
  }

  return await db
    .select({
      id: schema.automation.id,
      title: schema.automation.title,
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
    .where(and(...conditions))
    .orderBy(desc(schema.automation.updatedAt))
    .limit(input.limit ?? 50)
    .offset(input.offset ?? 0)
}

export type WorkspaceAutomationListRow = Awaited<
  ReturnType<typeof listWorkspaceAutomations>
>[number]
