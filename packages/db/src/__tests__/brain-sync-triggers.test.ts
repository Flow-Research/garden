import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  brainSyncOutbox,
  issue,
  member,
  organization,
  project,
  team,
  teamMember,
  user,
} from '../schema/index.js'
import { startTestDb, type TestDb } from '../testing/container.js'

describe('brain sync triggers', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(async () => {
    await testDb.db.delete(brainSyncOutbox)
  })

  async function notes() {
    const rows = await testDb.db
      .select({
        workspaceId: brainSyncOutbox.workspaceId,
        kind: brainSyncOutbox.kind,
        entityId: brainSyncOutbox.entityId,
        version: brainSyncOutbox.version,
      })
      .from(brainSyncOutbox)
    return rows.toSorted((a, b) =>
      `${a.kind}${a.entityId}${a.workspaceId}`.localeCompare(
        `${b.kind}${b.entityId}${b.workspaceId}`,
      ),
    )
  }

  async function seedWorkspace() {
    const workspaceId = randomUUID()
    const ownerId = randomUUID()
    const teamId = randomUUID()
    await testDb.db.insert(organization).values({
      id: workspaceId,
      name: 'Workspace',
      slug: workspaceId,
    })
    await testDb.db
      .insert(user)
      .values({ id: ownerId, name: 'Ada', email: `${ownerId}@example.test` })
    await testDb.db
      .insert(member)
      .values({ organizationId: workspaceId, userId: ownerId, role: 'owner' })
    await testDb.db.insert(team).values({
      id: teamId,
      workspaceId,
      name: 'Payments',
      ownerUserId: ownerId,
      createdBy: ownerId,
    })
    await testDb.db
      .insert(teamMember)
      .values({ workspaceId, teamId, userId: ownerId, createdBy: ownerId })
    await testDb.db.delete(brainSyncOutbox)
    return { workspaceId, ownerId, teamId }
  }

  let issueNumber = 0
  async function insertIssue(
    workspaceId: string,
    createdBy: string,
    values: Partial<typeof issue.$inferInsert> = {},
  ) {
    const id = randomUUID()
    issueNumber += 1
    await testDb.db.insert(issue).values({
      id,
      workspaceId,
      number: issueNumber,
      title: 'Ship invoice export',
      createdBy,
      ...values,
    })
    return id
  }

  it('enqueues a person when membership is added or removed', async () => {
    const { workspaceId } = await seedWorkspace()
    const userId = randomUUID()
    await testDb.db
      .insert(user)
      .values({ id: userId, name: 'Bola', email: `${userId}@example.test` })
    await testDb.db
      .insert(member)
      .values({ organizationId: workspaceId, userId })
    expect(await notes()).toEqual([
      { workspaceId, kind: 'person', entityId: userId, version: 1 },
    ])
    await testDb.db.delete(member).where(eq(member.userId, userId))
    expect(await notes()).toEqual([
      { workspaceId, kind: 'person', entityId: userId, version: 2 },
    ])
  })

  it('enqueues one person per workspace when a user is renamed, and nothing for other user columns', async () => {
    const first = await seedWorkspace()
    const second = await seedWorkspace()
    await testDb.db
      .insert(member)
      .values({ organizationId: second.workspaceId, userId: first.ownerId })
    await testDb.db.delete(brainSyncOutbox)

    await testDb.db
      .update(user)
      .set({ avatarUrl: 'https://example.test/a.png' })
      .where(eq(user.id, first.ownerId))
    expect(await notes()).toEqual([])

    await testDb.db
      .update(user)
      .set({ name: 'Ada Lovelace' })
      .where(eq(user.id, first.ownerId))
    expect((await notes()).map((note) => note.workspaceId).sort()).toEqual(
      [first.workspaceId, second.workspaceId].sort(),
    )
  })

  it('enqueues a team on create, a copied-field update, and delete', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const teamId = randomUUID()
    await testDb.db.insert(team).values({
      id: teamId,
      workspaceId,
      name: 'Billing',
      ownerUserId: ownerId,
      createdBy: ownerId,
    })
    expect(await notes()).toEqual([
      { workspaceId, kind: 'team', entityId: teamId, version: 1 },
    ])

    await testDb.db
      .update(team)
      .set({ updatedAt: new Date() })
      .where(eq(team.id, teamId))
    expect((await notes())[0]?.version).toBe(1)

    await testDb.db
      .update(team)
      .set({ description: 'Invoices' })
      .where(eq(team.id, teamId))
    expect((await notes())[0]?.version).toBe(2)

    await testDb.db.delete(team).where(eq(team.id, teamId))
    expect(await notes()).toEqual([
      { workspaceId, kind: 'team', entityId: teamId, version: 3 },
    ])
  })

  it('enqueues the person for human team members and nothing for agents', async () => {
    const { workspaceId, ownerId, teamId } = await seedWorkspace()
    await testDb.db
      .delete(teamMember)
      .where(and(eq(teamMember.teamId, teamId), eq(teamMember.userId, ownerId)))
    expect(await notes()).toEqual([
      { workspaceId, kind: 'person', entityId: ownerId, version: 1 },
    ])

    await testDb.db.delete(brainSyncOutbox)
    const agentId = randomUUID()
    await testDb.db.execute(
      sql`insert into agent (id, workspace_id, owner_user_id, name, role_title) values (${agentId}, ${workspaceId}, ${ownerId}, 'Agent', 'Assistant')`,
    )
    await testDb.db
      .insert(teamMember)
      .values({ workspaceId, teamId, agentId, createdBy: ownerId })
    expect(await notes()).toEqual([])
  })

  it('enqueues a task for every copied issue field and skips bookkeeping columns', async () => {
    const { workspaceId, ownerId, teamId } = await seedWorkspace()
    const issueId = await insertIssue(workspaceId, ownerId)
    expect(await notes()).toEqual([
      { workspaceId, kind: 'task', entityId: issueId, version: 1 },
    ])

    await testDb.db.execute(
      sql`update issue set position = 'b0', source_summary = 'summary', priority = 'high' where id = ${issueId}`,
    )
    expect((await notes())[0]?.version).toBe(1)

    const projectId = randomUUID()
    await testDb.db
      .insert(project)
      .values({ id: projectId, workspaceId, title: 'Q1' })
    const parentId = await insertIssue(workspaceId, ownerId)
    await testDb.db.delete(brainSyncOutbox)

    const changes: Partial<typeof issue.$inferInsert>[] = [
      { title: 'Renamed' },
      { description: 'Body' },
      { status: 'in_progress' },
      { assigneeType: 'user', assigneeId: ownerId },
      { teamId },
      { parentId },
      { projectId },
    ]
    for (const change of changes) {
      await testDb.db.update(issue).set(change).where(eq(issue.id, issueId))
    }
    expect(await notes()).toEqual([
      { workspaceId, kind: 'task', entityId: issueId, version: changes.length },
    ])
  })

  it('collapses ten updates to one issue into one note at version 10', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const issueId = await insertIssue(workspaceId, ownerId)
    for (let index = 2; index <= 10; index += 1) {
      await testDb.db
        .update(issue)
        .set({ title: `Title ${index}` })
        .where(eq(issue.id, issueId))
    }
    expect(await notes()).toEqual([
      { workspaceId, kind: 'task', entityId: issueId, version: 10 },
    ])
  })

  it('leaves no note when the transaction rolls back', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const rolledBack = testDb.db.transaction(async (tx) => {
      await tx.insert(issue).values({
        id: randomUUID(),
        workspaceId,
        number: 9_999,
        title: 'Never saved',
        createdBy: ownerId,
      })
      expect(await tx.select().from(brainSyncOutbox)).toHaveLength(1)
      tx.rollback()
    })
    await expect(rolledBack).rejects.toThrow('Rollback')
    expect(await notes()).toEqual([])
  })

  it('raises the version during an active lease and keeps the lease', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const issueId = await insertIssue(workspaceId, ownerId)
    const leaseToken = randomUUID()
    await testDb.db.execute(
      sql`update brain_sync_outbox set lease_until = now() + interval '1 minute', lease_token = ${leaseToken}, attempts = 3, last_error = 'HelixError' where entity_id = ${issueId}`,
    )
    await testDb.db
      .update(issue)
      .set({ title: 'Edited during drain' })
      .where(eq(issue.id, issueId))
    const [row] = await testDb.db
      .select()
      .from(brainSyncOutbox)
      .where(eq(brainSyncOutbox.entityId, issueId))
    expect(row).toMatchObject({
      version: 2,
      leaseToken,
      attempts: 0,
      lastError: null,
    })
    expect(row?.leaseUntil).not.toBeNull()
  })

  it('enqueues every child when a parent issue is deleted', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const parentId = await insertIssue(workspaceId, ownerId)
    const childIds = [
      await insertIssue(workspaceId, ownerId, { parentId }),
      await insertIssue(workspaceId, ownerId, { parentId }),
    ]
    await testDb.db.delete(brainSyncOutbox)
    await testDb.db.delete(issue).where(eq(issue.id, parentId))
    expect((await notes()).map((note) => note.entityId).sort()).toEqual(
      [parentId, ...childIds].sort(),
    )
  })

  it('enqueues the team and its former members when a team is deleted', async () => {
    const { workspaceId, ownerId, teamId } = await seedWorkspace()
    await testDb.db.delete(team).where(eq(team.id, teamId))
    expect(await notes()).toEqual(
      [
        { workspaceId, kind: 'person', entityId: ownerId, version: 1 },
        { workspaceId, kind: 'team', entityId: teamId, version: 1 },
      ].toSorted((a, b) =>
        `${a.kind}${a.entityId}`.localeCompare(`${b.kind}${b.entityId}`),
      ),
    )
  })

  it('enqueues the project and each of its tasks when a project is deleted', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const projectId = randomUUID()
    await testDb.db
      .insert(project)
      .values({ id: projectId, workspaceId, title: 'Q1' })
    const issueId = await insertIssue(workspaceId, ownerId, { projectId })
    await testDb.db.delete(brainSyncOutbox)

    await testDb.db.transaction(async (tx) => {
      await tx
        .update(issue)
        .set({ projectId: null })
        .where(eq(issue.projectId, projectId))
      await tx.delete(project).where(eq(project.id, projectId))
    })
    expect(
      (await notes()).map(({ kind, entityId }) => ({ kind, entityId })),
    ).toEqual(
      [
        { kind: 'project', entityId: projectId },
        { kind: 'task', entityId: issueId },
      ].toSorted((a, b) =>
        `${a.kind}${a.entityId}`.localeCompare(`${b.kind}${b.entityId}`),
      ),
    )

    await testDb.db
      .insert(project)
      .values({ id: projectId, workspaceId, title: 'Again' })
    await testDb.db
      .update(project)
      .set({ status: 'in_progress' })
      .where(eq(project.id, projectId))
    const [projectNote] = (await notes()).filter(
      (note) => note.kind === 'project',
    )
    expect(projectNote?.version).toBe(2)
  })

  it('deletes a workspace with members, a team and issues, leaving its notes behind', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const parentId = await insertIssue(workspaceId, ownerId)
    await insertIssue(workspaceId, ownerId, { parentId })
    await testDb.db.delete(brainSyncOutbox)

    await testDb.db.delete(organization).where(eq(organization.id, workspaceId))
    const leftovers = await notes()
    expect(leftovers.length).toBeGreaterThan(0)
    expect(leftovers.every((note) => note.workspaceId === workspaceId)).toBe(
      true,
    )
  })

  it('fails the user write when the outbox insert fails', async () => {
    const { workspaceId, ownerId } = await seedWorkspace()
    const role = `brain_sync_${randomUUID().replaceAll('-', '')}`
    await testDb.db.execute(sql.raw(`create role ${role}`))
    await testDb.db.execute(
      sql.raw(
        `grant usage on schema public to ${role}; grant insert, select on issue to ${role}; grant select, update on brain_sync_outbox to ${role}`,
      ),
    )
    const write = testDb.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local role ${role}`))
      await tx.insert(issue).values({
        id: randomUUID(),
        workspaceId,
        number: 8_888,
        title: 'Blocked by the outbox',
        createdBy: ownerId,
      })
    })
    await expect(write).rejects.toMatchObject({
      cause: expect.objectContaining({
        code: '42501',
        message: 'permission denied for table brain_sync_outbox',
      }),
    })
    const saved = await testDb.db
      .select({ id: issue.id })
      .from(issue)
      .where(eq(issue.number, 8_888))
    expect(saved).toEqual([])
    expect(await notes()).toEqual([])
  })
})
