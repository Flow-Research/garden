import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  hiddenChildIssuesNote,
  ISSUE_CONTEXT_RESET_MESSAGE,
  issueIdFromFacetName,
  issueRunFacetName,
  loadAssignableAgents,
  loadContextChildIssues,
  readIssueAgentContextGeneration,
  resetIssueAgentContext,
} from './issue-agent-context'

describe('issue run facet names', () => {
  it('keeps generation 0 on the bare issue id and round-trips later generations', () => {
    const issueId = randomUUID()
    expect(issueRunFacetName(issueId, 0)).toBe(issueId)
    expect(issueRunFacetName(issueId, 2)).toBe(`${issueId}:ctx2`)
    for (const generation of [0, 1, 12])
      expect(issueIdFromFacetName(issueRunFacetName(issueId, generation))).toBe(
        issueId,
      )
  })
})

describe('resetIssueAgentContext (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedIssueWithRuns(runCount: number) {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const issueId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Context reset workspace',
      slug: `context-reset-${workspaceId}`,
    })
    await testDb.db
      .insert(schema.user)
      .values({ id: userId, email: `${userId}@example.com`, name: 'Owner' })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Legacy history issue',
      createdBy: userId,
    })
    const runIds = Array.from({ length: runCount }, () => randomUUID())
    for (const runId of runIds)
      await testDb.db.insert(schema.issueRun).values({
        id: runId,
        workspaceId,
        issueId,
        agentId,
        hostName: agentId,
        workflowInstanceId: runId,
      })
    return { workspaceId, userId, agentId, issueId, runIds }
  }

  it('lists the child issues the parent’s audience can see and counts the rest', async () => {
    const { workspaceId, userId, issueId } = await seedIssueWithRuns(0)
    const [teamId, otherTeamId] = [randomUUID(), randomUUID()]
    await testDb.db.insert(schema.team).values(
      [teamId, otherTeamId].map((id) => ({
        id,
        workspaceId,
        name: `Team ${id}`,
        ownerUserId: userId,
        createdBy: userId,
      })),
    )
    await testDb.db.insert(schema.issue).values(
      [
        { title: 'No Team', teamId: null },
        { title: 'Same Team', teamId },
        { title: 'Other Team', teamId: otherTeamId },
      ].map((child, index) => ({
        ...child,
        id: randomUUID(),
        workspaceId,
        number: index + 2,
        createdBy: userId,
        parentId: issueId,
      })),
    )
    const load = async (parentTeamId: string | null) => {
      const { visible, hiddenCount } = await loadContextChildIssues(testDb.db, {
        id: issueId,
        teamId: parentTeamId,
      })
      return { titles: visible.map((child) => child.title), hiddenCount }
    }

    expect(await load(teamId)).toEqual({
      titles: ['No Team', 'Same Team'],
      hiddenCount: 1,
    })
    expect(await load(null)).toEqual({ titles: ['No Team'], hiddenCount: 2 })
  })

  it('mentions hidden child issues only when there are some', () => {
    expect(hiddenChildIssuesNote(0)).toBe('')
    expect(hiddenChildIssuesNote(1)).toContain('1 child issue is not visible')
    expect(hiddenChildIssuesNote(2)).toContain('2 child issues are not visible')
  })

  it('offers only agents that the creator may assign to a child', async () => {
    const { workspaceId, userId, agentId } = await seedIssueWithRuns(0)
    const teamId = randomUUID()
    const [onTeam, pendingOnTeam] = [randomUUID(), randomUUID()]
    await testDb.db.insert(schema.team).values({
      id: teamId,
      workspaceId,
      name: 'Team',
      ownerUserId: userId,
      createdBy: userId,
    })
    await testDb.db.insert(schema.agent).values(
      [
        { id: onTeam, name: 'On Team', status: 'active' },
        { id: pendingOnTeam, name: 'Pending', status: 'pending_approval' },
      ].map((agent) => ({
        ...agent,
        workspaceId,
        ownerUserId: userId,
        hostName: agent.id,
      })),
    )
    await testDb.db.insert(schema.teamMember).values(
      [onTeam, pendingOnTeam].map((id) => ({
        id: randomUUID(),
        teamId,
        workspaceId,
        agentId: id,
        createdBy: userId,
      })),
    )
    const [adminId, memberId] = [randomUUID(), randomUUID()]
    await testDb.db.insert(schema.user).values(
      [adminId, memberId].map((id) => ({
        id,
        email: `${id}@example.com`,
        name: 'User',
      })),
    )
    await testDb.db.insert(schema.member).values(
      [
        { userId, role: 'member' },
        { userId: adminId, role: 'admin' },
        { userId: memberId, role: 'member' },
      ].map((row) => ({ ...row, organizationId: workspaceId })),
    )
    await testDb.db.insert(schema.teamMember).values({
      id: randomUUID(),
      teamId,
      workspaceId,
      userId: memberId,
      createdBy: userId,
    })
    const ids = async (issueTeamId: string | null, creatorUserId: string) =>
      (
        await loadAssignableAgents(
          testDb.db,
          { workspaceId, teamId: issueTeamId },
          creatorUserId,
        )
      ).map((agent) => agent.id)

    expect(await ids(teamId, userId), 'Team owner').toEqual([onTeam])
    expect(await ids(teamId, adminId), 'workspace admin').toEqual([onTeam])
    expect(await ids(teamId, memberId), 'normal Team member').toEqual([])
    expect(await ids(null, memberId), 'no Team').toEqual([agentId, onTeam])
  })

  async function seedSecondAgentRun(seeded: {
    workspaceId: string
    userId: string
    issueId: string
  }) {
    const agentId = randomUUID()
    const runId = randomUUID()
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId: seeded.workspaceId,
      ownerUserId: seeded.userId,
      name: 'Second agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId: seeded.workspaceId,
      issueId: seeded.issueId,
      agentId,
      hostName: agentId,
      workflowInstanceId: runId,
    })
    return { agentId, runId }
  }

  async function resetEvents(runId: string) {
    return (
      await testDb.db
        .select()
        .from(schema.issueRunEvent)
        .where(eq(schema.issueRunEvent.runId, runId))
    ).filter((event) => event.eventType === 'issue_run:context_reset')
  }

  it('bumps once per run, so a retried Workflow step converges on the same generation', async () => {
    const { issueId, agentId, runIds } = await seedIssueWithRuns(1)
    const runId = runIds[0]!
    const first = await resetIssueAgentContext(testDb.db, {
      issueId,
      agentId,
      runId,
      observedGeneration: 0,
    })
    expect(first.unwrap()).toBe(1)
    const retried = await resetIssueAgentContext(testDb.db, {
      issueId,
      agentId,
      runId,
      observedGeneration: 0,
    })
    expect(retried.unwrap()).toBe(1)
    const afterFreshRefusal = await resetIssueAgentContext(testDb.db, {
      issueId,
      agentId,
      runId,
      observedGeneration: 1,
    })
    expect(
      afterFreshRefusal.unwrap(),
      'a run that already reset gets no second fresh context',
    ).toBe(1)
    expect(
      (
        await readIssueAgentContextGeneration(testDb.db, { issueId, agentId })
      ).unwrap(),
    ).toBe(1)
    const events = await resetEvents(runId)
    expect(events).toHaveLength(1)
    expect(events[0]!.message).toBe(ISSUE_CONTEXT_RESET_MESSAGE)
    expect(events[0]!.payload).toEqual({
      from_generation: 0,
      to_generation: 1,
    })
  })

  it('keeps the generation when the run was cancelled before the reset', async () => {
    const { issueId, agentId, runIds } = await seedIssueWithRuns(1)
    const runId = runIds[0]!
    await testDb.db
      .update(schema.issueRun)
      .set({ cancelRequestedAt: new Date() })
      .where(eq(schema.issueRun.id, runId))
    const reset = await resetIssueAgentContext(testDb.db, {
      issueId,
      agentId,
      runId,
      observedGeneration: 0,
    })
    expect(reset.unwrap(), 'cancelled run stays on its observed facet').toBe(0)
    expect(
      (
        await readIssueAgentContextGeneration(testDb.db, { issueId, agentId })
      ).unwrap(),
    ).toBe(0)
    expect(await resetEvents(runId)).toHaveLength(0)
  })

  it('moves to an already-bumped generation without bumping again', async () => {
    const { issueId, agentId, runIds } = await seedIssueWithRuns(2)
    const [winner, stale] = runIds as [string, string]
    expect(
      (
        await resetIssueAgentContext(testDb.db, {
          issueId,
          agentId,
          runId: winner,
          observedGeneration: 0,
        })
      ).unwrap(),
    ).toBe(1)
    expect(
      (
        await resetIssueAgentContext(testDb.db, {
          issueId,
          agentId,
          runId: stale,
          observedGeneration: 0,
        })
      ).unwrap(),
    ).toBe(1)
    expect(await resetEvents(stale)).toHaveLength(0)
  })

  it('serializes concurrent resets from the same observed generation', async () => {
    const { issueId, agentId, runIds } = await seedIssueWithRuns(2)
    const results = await Promise.all(
      runIds.map((runId) =>
        resetIssueAgentContext(testDb.db, {
          issueId,
          agentId,
          runId,
          observedGeneration: 0,
        }),
      ),
    )
    expect(results.map((result) => result.unwrap())).toEqual([1, 1])
    expect(
      (
        await readIssueAgentContextGeneration(testDb.db, { issueId, agentId })
      ).unwrap(),
    ).toBe(1)
  })

  it("leaves another agent's context on the same issue untouched (#408)", async () => {
    const seeded = await seedIssueWithRuns(1)
    const { issueId } = seeded
    const agentA = seeded.agentId
    const agentB = await seedSecondAgentRun(seeded)
    const facetFor = async (agentId: string) =>
      issueRunFacetName(
        issueId,
        (
          await readIssueAgentContextGeneration(testDb.db, { issueId, agentId })
        ).unwrap(),
      )
    expect(await facetFor(agentB.agentId)).toBe(issueId)

    expect(
      (
        await resetIssueAgentContext(testDb.db, {
          issueId,
          agentId: agentA,
          runId: seeded.runIds[0]!,
          observedGeneration: 0,
        })
      ).unwrap(),
    ).toBe(1)

    expect(await facetFor(agentA)).toBe(`${issueId}:ctx1`)
    expect(
      await facetFor(agentB.agentId),
      'agent B keeps its retained facet',
    ).toBe(issueId)
    expect(
      (
        await resetIssueAgentContext(testDb.db, {
          issueId,
          agentId: agentB.agentId,
          runId: agentB.runId,
          observedGeneration: 0,
        })
      ).unwrap(),
      "agent B's own reset is not blocked by agent A's",
    ).toBe(1)
    expect(await resetEvents(agentB.runId)).toHaveLength(1)
  })
})
