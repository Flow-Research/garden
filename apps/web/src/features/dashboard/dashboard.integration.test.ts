import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  makeContext,
  seedTeamRow,
  seedUser,
  seedWorkspace,
  type WorkspaceFixture,
} from '@/routes/api/teams/-fixtures'
import {
  getDashboardActivitySnapshot,
  getDashboardDistributionSnapshot,
  getDashboardOverviewSnapshot,
  getDashboardResourcesSnapshot,
} from './dashboard.server'

describe('dashboard Team issue visibility', () => {
  let testDb: TestDb
  let workspace: WorkspaceFixture
  let unaffiliatedUserId: string
  const shared = Array.from({ length: 8 }, (_, i) => ({
    id: randomUUID(),
    title: `Shared ${i}`,
    status: 'done',
    priority: 'low',
  }))
  const a = {
    id: randomUUID(),
    title: 'Restricted A',
    status: 'blocked',
    priority: 'urgent',
  }
  const b = {
    id: randomUUID(),
    title: 'Restricted B',
    status: 'todo',
    priority: 'high',
  }

  beforeAll(async () => {
    testDb = await startTestDb()
    workspace = await seedWorkspace(testDb)
    const { workspaceId, memberId, otherId, ownerId, activeAgentId } = workspace
    unaffiliatedUserId = await seedUser(testDb, workspaceId, 'member')
    const teamOwner = await seedUser(testDb, workspaceId, 'member')
    const teamA = await seedTeamRow(testDb, {
      workspaceId,
      name: 'A',
      ownerUserId: teamOwner,
      memberUserIds: [memberId],
    })
    const teamB = await seedTeamRow(testDb, {
      workspaceId,
      name: 'B',
      ownerUserId: teamOwner,
      memberUserIds: [otherId],
    })
    await testDb.db.insert(schema.teamMember).values(
      [teamA, teamB].map((teamId) => ({
        workspaceId,
        teamId,
        agentId: activeAgentId,
        createdBy: ownerId,
      })),
    )
    await testDb.db.insert(schema.issue).values(
      [b, a, ...shared].map((issue, i) => ({
        ...issue,
        workspaceId,
        number: i + 1,
        createdBy: ownerId,
        teamId: issue === a ? teamA : issue === b ? teamB : null,
        assigneeType: 'agent',
        assigneeId: activeAgentId,
        updatedAt: new Date(Date.UTC(2026, 0, 10 - i)),
      })),
    )
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it.each([
    { viewer: 'neither', visible: [] },
    { viewer: 'memberId', visible: [a] },
    { viewer: 'otherId', visible: [b] },
    { viewer: 'adminId', visible: [b, a] },
    { viewer: 'ownerId', visible: [b, a] },
  ] as const)(
    'scopes all four snapshots for $viewer',
    async ({ viewer, visible }) => {
      const { workspaceId } = workspace
      const context = makeContext({
        testDb,
        userId: viewer === 'neither' ? unaffiliatedUserId : workspace[viewer],
        role: 'member',
        request: new Request('https://garden.test/home'),
      })
      const [activity, overview, distribution, resources] = await Promise.all([
        getDashboardActivitySnapshot(context, workspaceId),
        getDashboardOverviewSnapshot(context, workspaceId),
        getDashboardDistributionSnapshot(context, workspaceId),
        getDashboardResourcesSnapshot(context, workspaceId),
      ])
      const expected = [...visible, ...shared]
      expect(
        activity.recentIssues.map(({ id, title }) => ({ id, title })),
      ).toEqual(expected.slice(0, 8).map(({ id, title }) => ({ id, title })))
      const body = JSON.stringify({
        activity,
        overview,
        distribution,
        resources,
      })
      for (const issue of [a, b]) {
        if (expected.includes(issue)) continue
        expect(body).not.toContain(issue.id)
        expect(body).not.toContain(issue.title)
      }
      const counts = {
        totalIssues: expected.length,
        openIssues: visible.length,
      }
      expect(overview.summary).toMatchObject({
        ...counts,
        blockedIssues: expected.includes(a) ? 1 : 0,
        completedIssues: shared.length,
      })
      expect(distribution.summary).toEqual(counts)
      for (const [key, sharedBucket, buckets] of [
        ['status', 'done', distribution.issueStatus],
        ['priority', 'low', distribution.issuePriority],
      ] as const) {
        expect(
          Object.fromEntries(buckets.map(({ name, value }) => [name, value])),
        ).toEqual({
          [sharedBucket]: shared.length,
          ...Object.fromEntries(visible.map((issue) => [issue[key], 1])),
        })
      }
      expect(resources.agents).toMatchObject([
        { id: workspace.activeAgentId, activeIssueCount: visible.length },
      ])
    },
  )

  it('denies a signed-in user outside the workspace', async () => {
    const context = makeContext({
      testDb,
      userId: workspace.outsiderId,
      role: 'member',
      request: new Request('https://garden.test/home'),
    })
    for (const snapshot of [
      getDashboardActivitySnapshot,
      getDashboardOverviewSnapshot,
      getDashboardDistributionSnapshot,
      getDashboardResourcesSnapshot,
    ]) {
      await expect(snapshot(context, workspace.workspaceId)).rejects.toThrow(
        'Workspace access denied',
      )
    }
  })
})
