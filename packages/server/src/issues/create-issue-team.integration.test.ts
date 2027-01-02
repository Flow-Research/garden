import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { createIssue } from './server'

const testDbRef = vi.hoisted(() => ({ url: '', db: undefined as unknown }))

// The issue services open a pooled client from its database URL; hand it the
// testcontainer's client so no second pool outlives the container.
vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === testDbRef.url && testDbRef.db
        ? (testDbRef.db as ReturnType<typeof actual.getPooledDb>)
        : actual.getPooledDb(connectionString),
  }
})

/**
 * Team issue creation rules must hold in the issue service, not only in the
 * web route, because the agent's create_issue tool calls the service directly.
 * Rules mirrored from `apps/web/src/routes/api/issues.ts` (POST):
 * - the creator must be a Team member, unless they are a workspace manager;
 * - a normal member may only assign themselves;
 * - any assignee must be a member of the Team.
 */
describe('createIssue Team rules (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    testDbRef.url = testDb.databaseUrl
    testDbRef.db = testDb.db
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedUser(workspaceId: string, role: string) {
    const userId = randomUUID()
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: `User ${role}`,
    })
    await testDb.db
      .insert(schema.member)
      .values({ organizationId: workspaceId, userId, role })
    return userId
  }

  async function seedScenario() {
    const workspaceId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Create issue workspace',
      slug: `create-${workspaceId}`,
    })
    const adminId = await seedUser(workspaceId, 'admin')
    const memberId = await seedUser(workspaceId, 'member')
    const otherMemberId = await seedUser(workspaceId, 'member')
    const nonMemberId = await seedUser(workspaceId, 'member')
    const teamId = randomUUID()
    await testDb.db.insert(schema.team).values({
      id: teamId,
      workspaceId,
      name: 'Engineering',
      ownerUserId: adminId,
      createdBy: adminId,
    })
    await testDb.db.insert(schema.teamMember).values(
      [adminId, memberId, otherMemberId].map((userId) => ({
        id: randomUUID(),
        teamId,
        workspaceId,
        userId,
        createdBy: adminId,
      })),
    )
    return {
      workspaceId,
      teamId,
      adminId,
      memberId,
      otherMemberId,
      nonMemberId,
    }
  }

  function create(args: {
    workspaceId: string
    teamId: string
    createdBy: string
    assigneeId?: string
  }) {
    return createIssue({
      databaseUrl: testDb.databaseUrl,
      workspaceId: args.workspaceId,
      teamId: args.teamId,
      title: 'Team issue',
      createdBy: args.createdBy,
      assigneeType: args.assigneeId ? 'user' : null,
      assigneeId: args.assigneeId ?? null,
    })
  }

  it('rejects a Team issue from a workspace member outside the Team', async () => {
    const s = await seedScenario()
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.nonMemberId,
    })
    expect(result.isErr()).toBe(true)
  })

  it('rejects a normal Team member assigning someone else', async () => {
    const s = await seedScenario()
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.memberId,
      assigneeId: s.otherMemberId,
    })
    expect(result.isErr()).toBe(true)
  })

  it('rejects an assignee who is not on the Team', async () => {
    const s = await seedScenario()
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.adminId,
      assigneeId: s.nonMemberId,
    })
    expect(result.isErr()).toBe(true)
  })

  it('lets a Team member create a self-assigned Team issue', async () => {
    const s = await seedScenario()
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.memberId,
      assigneeId: s.memberId,
    })
    expect(result.isOk()).toBe(true)
  })

  it('lets a workspace manager assign any Team member', async () => {
    const s = await seedScenario()
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.adminId,
      assigneeId: s.otherMemberId,
    })
    expect(result.isOk()).toBe(true)
  })

  async function seedParent(s: Awaited<ReturnType<typeof seedScenario>>) {
    const id = randomUUID()
    await testDb.db.insert(schema.issue).values({
      id,
      workspaceId: s.workspaceId,
      number: 1,
      title: 'Parent',
      createdBy: s.adminId,
    })
    return id
  }

  it('refuses a child whose parent moved to a Team before the insert', async () => {
    const s = await seedScenario()
    const parentId = await seedParent(s)
    const mover = await testDb.pool.connect()
    await mover.query('begin')
    await mover.query('update issue set team_id = $1 where id = $2', [
      s.teamId,
      parentId,
    ])
    // The caller read the parent's Team before this move commits.
    const creating = createIssue({
      databaseUrl: testDb.databaseUrl,
      workspaceId: s.workspaceId,
      title: 'Child',
      createdBy: s.adminId,
      parentId,
      teamId: null,
      requireParentTeam: true,
    })
    await vi
      .waitFor(async () => {
        const { rows } = await testDb.pool.query(
          `select 1 from pg_stat_activity where wait_event_type = 'Lock'`,
        )
        expect(rows).toHaveLength(1)
      })
      .then(() => mover.query('commit'))
      .finally(async () => {
        // Closing the connection also rolls back a move that did not commit.
        mover.release(true)
        await creating
      })

    const result = await creating
    expect(result.isErr() && result.error.code).toBe('validation_failed')
    const children = await testDb.db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.parentId, parentId))
    expect(children).toEqual([])
  })

  it('saves nothing when the issue prefix cannot be read', async () => {
    const s = await seedScenario()
    await testDb.pool.query(
      'alter table organization rename column issue_prefix to issue_prefix_hidden',
    )
    const result = await create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.adminId,
    }).finally(() =>
      testDb.pool.query(
        'alter table organization rename column issue_prefix_hidden to issue_prefix',
      ),
    )
    expect(result.isErr() && result.error.code).toBe('db_error')
    const issues = await testDb.db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.workspaceId, s.workspaceId))
    expect(issues).toEqual([])
  })
})
