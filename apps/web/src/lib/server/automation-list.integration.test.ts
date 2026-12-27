import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { listAutomationItems } from './automation-list'

// Friday 25 Dec 2026. The daily 9:00 Lagos run was due at 08:00Z; a person
// pressed Run now at 10:00 Lagos (09:00Z), which also moved updatedAt.
const DUE = new Date('2026-12-25T08:00:00Z')
const MANUAL_RUN = new Date('2026-12-25T09:00:00Z')
const NOW = new Date('2026-12-25T11:00:00Z')
const CONFIGURED = new Date('2026-12-01T00:00:00Z')

describe('listAutomationItems against Postgres', () => {
  let testDb: TestDb
  const workspaceId = randomUUID()
  const onId = randomUUID()
  const offId = randomUUID()

  beforeAll(async () => {
    testDb = await startTestDb()
    const userId = randomUUID()
    const agentId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'List workspace',
      slug: `list-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Owner',
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Reporter',
      hostName: agentId,
    })
    await testDb.db.insert(schema.automation).values([
      {
        id: onId,
        workspaceId,
        title: 'Daily status',
        description: 'Write the status doc.\nThen stop.',
        createdBy: userId,
        assigneeAgentId: agentId,
        status: 'active',
        createdAt: CONFIGURED,
        updatedAt: MANUAL_RUN,
        lastRunAt: MANUAL_RUN,
      },
      {
        id: offId,
        workspaceId,
        title: 'Old digest',
        createdBy: userId,
        assigneeAgentId: agentId,
        status: 'paused',
        createdAt: CONFIGURED,
        updatedAt: CONFIGURED,
      },
    ])
    await testDb.db.insert(schema.automationTrigger).values([
      {
        id: randomUUID(),
        automationId: onId,
        kind: 'schedule',
        cronExpression: '0 9 * * *',
        timezone: 'Africa/Lagos',
        createdAt: CONFIGURED,
        updatedAt: CONFIGURED,
      },
      {
        id: randomUUID(),
        automationId: offId,
        kind: 'schedule',
        cronExpression: '0 9 * * *',
        timezone: 'Africa/Lagos',
        createdAt: CONFIGURED,
        updatedAt: CONFIGURED,
      },
    ])
    await testDb.db.insert(schema.automationRun).values([
      {
        id: randomUUID(),
        workspaceId,
        automationId: onId,
        agentId,
        hostName: agentId,
        source: 'schedule',
        status: 'failed',
        triggeredAt: new Date('2026-12-24T08:00:00Z'),
      },
      {
        id: randomUUID(),
        workspaceId,
        automationId: onId,
        agentId,
        hostName: agentId,
        source: 'manual',
        status: 'running',
        triggeredAt: MANUAL_RUN,
      },
    ])
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('lists an on and an off workflow, and a manual run does not hide a missed scheduled run', async () => {
    const items = await listAutomationItems({
      db: testDb.db,
      workspaceId,
      limit: 50,
      offset: 0,
      now: NOW,
    })
    const on = items.find((item) => item.id === onId)
    const off = items.find((item) => item.id === offId)

    expect(items).toHaveLength(2)
    expect(on).toMatchObject({
      status: 'active',
      summary: 'Write the status doc.',
      assignee_agent_name: 'Reporter',
      missed_run_at: DUE.toISOString(),
      next_run_at: '2026-12-26T08:00:00.000Z',
      next_run_timezone: 'Africa/Lagos',
      last_finished_status: 'failed',
    })
    expect(on?.recent_runs.map((run) => run.status)).toEqual([
      'running',
      'failed',
    ])
    expect(off).toMatchObject({
      status: 'paused',
      missed_run_at: null,
      next_run_at: null,
      recent_runs: [],
    })
  })
})
