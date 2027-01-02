import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { and, asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { createIssue, type CreateIssueInput } from './server'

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

  it('refuses a Team issue without waiting for the workspace lock', async () => {
    const s = await seedScenario()
    const lockHolder = await testDb.pool.connect()
    const lockKey = `issue-number:${s.workspaceId}`
    await lockHolder.query('select pg_advisory_lock(hashtextextended($1, 0))', [
      lockKey,
    ])

    const refused = create({
      workspaceId: s.workspaceId,
      teamId: s.teamId,
      createdBy: s.nonMemberId,
    }).then((result) => (result.isErr() ? result.error.code : 'created'))
    const outcome = await Promise.race([
      refused,
      delay(3_000, 'still waiting', { ref: false }),
    ]).finally(async () => {
      await lockHolder.query(
        'select pg_advisory_unlock(hashtextextended($1, 0))',
        [lockKey],
      )
      lockHolder.release()
    })

    expect(outcome).toBe('team_access_denied')
  })

  describe('retried creation', () => {
    function createTask(
      input: Pick<CreateIssueInput, 'workspaceId' | 'createdBy'> &
        Partial<CreateIssueInput>,
    ) {
      return createIssue({
        databaseUrl: testDb.databaseUrl,
        title: 'Original title',
        ...input,
      })
    }

    function tasksIn(workspaceId: string) {
      return testDb.db
        .select()
        .from(schema.issue)
        .where(eq(schema.issue.workspaceId, workspaceId))
        .orderBy(asc(schema.issue.number))
    }

    it('returns the same Task when one id is used twice', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
      }
      const first = (await createTask(input)).unwrap()
      const second = (await createTask(input)).unwrap()

      expect(first).toMatchObject({ kind: 'created', issue: { id: input.id } })
      expect(second).toEqual({ kind: 'existing', issue: first.issue })
      expect(await tasksIn(s.workspaceId)).toHaveLength(1)
    })

    it.each([
      { name: 'a Task outside a Team', inTeam: false },
      { name: 'a Team Task', inTeam: true },
    ])('returns $name again when its ids are in uppercase', async (variant) => {
      const s = await seedScenario()
      const input = {
        id: randomUUID().toUpperCase(),
        workspaceId: s.workspaceId.toUpperCase(),
        createdBy: s.memberId.toUpperCase(),
        teamId: variant.inTeam ? s.teamId.toUpperCase() : null,
        assigneeType: 'user' as const,
        assigneeId: s.memberId,
      }
      const first = (await createTask(input)).unwrap()

      expect((await createTask(input)).unwrap()).toEqual({
        kind: 'existing',
        issue: first.issue,
      })
      expect(await tasksIn(s.workspaceId)).toHaveLength(1)
    })

    it('creates one Task when calls with one id run at the same time', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        teamId: s.teamId,
      }
      const results = await Promise.all(
        Array.from({ length: 5 }, () => createTask(input)),
      )

      const outcomes = results.map((result) => result.unwrap())
      expect(outcomes.map((outcome) => outcome.issue.id)).toEqual(
        Array(5).fill(input.id),
      )
      expect(
        outcomes.filter((outcome) => outcome.kind === 'created'),
      ).toHaveLength(1)
      expect(await tasksIn(s.workspaceId)).toHaveLength(1)
    })

    it('returns the source summary from the first call', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        source: {
          connectorId: 'github' as const,
          sourceKind: 'issue' as const,
          externalId: randomUUID(),
          externalUrl: `https://github.com/o/r/issues/${s.workspaceId}`,
        },
      }
      const first = (await createTask(input)).unwrap()

      expect(first.issue.source_summary).toEqual({
        connector_id: 'github',
        display_ref: input.source.externalUrl,
        external_url: input.source.externalUrl,
      })
      expect((await createTask(input)).unwrap()).toEqual({
        kind: 'existing',
        issue: first.issue,
      })
    })

    it('keeps edits made before the retry', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
      }
      ;(await createTask(input)).unwrap()
      await testDb.db
        .update(schema.issue)
        .set({ title: 'Edited title', status: 'done' })
        .where(eq(schema.issue.id, input.id))
      const edited = await tasksIn(s.workspaceId)

      const retried = (await createTask(input)).unwrap()

      expect(retried).toMatchObject({
        kind: 'existing',
        issue: { title: 'Edited title', status: 'done' },
      })
      expect(await tasksIn(s.workspaceId)).toEqual(edited)
    })

    it('does not attach sources, attachments or subscribers again', async () => {
      const s = await seedScenario()
      const attachmentId = randomUUID()
      await testDb.db.insert(schema.issueAttachment).values({
        id: attachmentId,
        workspaceId: s.workspaceId,
        uploaderType: 'member',
        uploaderId: s.memberId,
        filename: 'notes.txt',
        r2Key: `test/${attachmentId}`,
        contentType: 'text/plain',
      })
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        attachmentIds: [attachmentId],
        source: {
          connectorId: 'github' as const,
          sourceKind: 'issue' as const,
          externalId: randomUUID(),
        },
      }
      const load = async () => ({
        sources: await testDb.db
          .select()
          .from(schema.issueSourceBinding)
          .where(eq(schema.issueSourceBinding.issueId, input.id)),
        attachments: await testDb.db
          .select()
          .from(schema.issueAttachment)
          .where(eq(schema.issueAttachment.issueId, input.id)),
        subscribers: await testDb.db
          .select()
          .from(schema.issueSubscriber)
          .where(eq(schema.issueSubscriber.issueId, input.id)),
      })
      ;(await createTask(input)).unwrap()
      const created = await load()
      expect(created.sources).toHaveLength(1)
      expect(created.attachments).toHaveLength(1)
      expect(created.subscribers).toHaveLength(1)

      // The person removes all three; a retry must not bring them back.
      await testDb.db
        .delete(schema.issueSourceBinding)
        .where(eq(schema.issueSourceBinding.issueId, input.id))
      await testDb.db
        .update(schema.issueAttachment)
        .set({ issueId: null })
        .where(eq(schema.issueAttachment.id, attachmentId))
      await testDb.db
        .delete(schema.issueSubscriber)
        .where(eq(schema.issueSubscriber.issueId, input.id))
      ;(await createTask(input)).unwrap()

      expect(await load()).toEqual({
        sources: [],
        attachments: [],
        subscribers: [],
      })
    })

    it('returns the Task after the creator lost Team access', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        teamId: s.teamId,
      }
      const first = (await createTask(input)).unwrap()
      await testDb.db
        .delete(schema.teamMember)
        .where(
          and(
            eq(schema.teamMember.teamId, s.teamId),
            eq(schema.teamMember.userId, s.memberId),
          ),
        )

      expect((await createTask(input)).unwrap()).toEqual({
        kind: 'existing',
        issue: first.issue,
      })
    })

    it.each([
      { name: 'the same', parentCase: (id: string) => id },
      {
        name: 'the uppercase form of',
        parentCase: (id: string) => id.toUpperCase(),
      },
    ])('refuses a parent that is $name id', async ({ parentCase }) => {
      const s = await seedScenario()
      const id = randomUUID()
      const result = await createTask({
        id,
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        parentId: parentCase(id),
      })

      expect(result.isErr() && result.error).toMatchObject({
        code: 'validation_failed',
        message: 'An issue cannot be its own parent',
      })
      expect(await tasksIn(s.workspaceId)).toEqual([])
    })

    it('returns the existing Task even if the retry names it as its own parent', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
      }
      const first = (await createTask(input)).unwrap()

      expect(
        (await createTask({ ...input, parentId: input.id })).unwrap(),
      ).toEqual({ kind: 'existing', issue: first.issue })
    })

    it('refuses an unused id from someone outside the Team', async () => {
      const s = await seedScenario()
      const result = await createTask({
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.nonMemberId,
        teamId: s.teamId,
      })

      expect(result.isErr() && result.error.code).toBe('team_access_denied')
      expect(await tasksIn(s.workspaceId)).toEqual([])
    })

    it('refuses an id used by another workspace or creator without Task details', async () => {
      const s = await seedScenario()
      const other = await seedScenario()
      const id = randomUUID()
      const input = { id, workspaceId: s.workspaceId, createdBy: s.memberId }
      ;(await createTask(input)).unwrap()
      const before = await tasksIn(s.workspaceId)

      const results = [
        await createTask({ ...input, createdBy: s.otherMemberId }),
        await createTask({ ...input, workspaceId: other.workspaceId }),
      ]

      for (const result of results) {
        const error = result.isErr() ? result.error : null
        expect(error).toMatchObject({
          code: 'issue_id_conflict',
          message: 'Issue ID is not available',
        })
        expect(error?.cause).toBeUndefined()
      }
      expect(await tasksIn(s.workspaceId)).toEqual(before)
      expect(await tasksIn(other.workspaceId)).toEqual([])
    })

    it('gives one id to only one of two workspaces creating at the same time', async () => {
      const s = await seedScenario()
      const other = await seedScenario()
      const id = randomUUID()
      const results = await Promise.all([
        createTask({ id, workspaceId: s.workspaceId, createdBy: s.memberId }),
        createTask({
          id,
          workspaceId: other.workspaceId,
          createdBy: other.memberId,
        }),
      ])

      expect(results.filter((result) => result.isOk())).toHaveLength(1)
      expect(
        results.flatMap((result) =>
          result.isErr() ? [result.error.code] : [],
        ),
      ).toEqual(['issue_id_conflict'])
    })

    it('leaves no Task behind when the issue prefix cannot be read', async () => {
      const s = await seedScenario()
      await testDb.pool.query(
        'alter table organization rename column issue_prefix to issue_prefix_hidden',
      )
      const result = await createTask({
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
      }).finally(() =>
        testDb.pool.query(
          'alter table organization rename column issue_prefix_hidden to issue_prefix',
        ),
      )

      expect(result.isErr() && result.error.code).toBe('db_error')
      expect(await tasksIn(s.workspaceId)).toEqual([])
    })

    it('leaves no Task behind when its subscribers cannot be saved', async () => {
      const s = await seedScenario()
      const input = {
        id: randomUUID(),
        workspaceId: s.workspaceId,
        createdBy: s.memberId,
        assigneeType: 'user' as const,
        assigneeId: s.otherMemberId,
      }
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {})
      await testDb.pool.query(
        'alter table issue_subscriber rename to issue_subscriber_hidden',
      )
      const failed = await createTask(input).finally(() =>
        testDb.pool.query(
          'alter table issue_subscriber_hidden rename to issue_subscriber',
        ),
      )
      const logged = consoleError.mock.calls.map((call) => call.slice(2))
      consoleError.mockRestore()

      expect(failed.isErr() && failed.error.code).toBe('db_error')
      // The log names the failed write, without Drizzle's query parameters.
      expect(logged).toEqual([
        [
          'createIssue failed',
          expect.objectContaining({
            code: '42P01',
            message: 'relation "issue_subscriber" does not exist',
          }),
        ],
      ])
      expect(await tasksIn(s.workspaceId)).toEqual([])

      ;(await createTask(input)).unwrap()
      const subscribers = await testDb.db
        .select({
          userId: schema.issueSubscriber.userId,
          reason: schema.issueSubscriber.reason,
        })
        .from(schema.issueSubscriber)
        .where(eq(schema.issueSubscriber.issueId, input.id))
        .orderBy(asc(schema.issueSubscriber.reason))
      expect(subscribers).toEqual([
        { userId: s.otherMemberId, reason: 'assignee' },
        { userId: s.memberId, reason: 'creator' },
      ])
    })

    it('creates separate, consecutively numbered Tasks without an id', async () => {
      const s = await seedScenario()
      const input = { workspaceId: s.workspaceId, createdBy: s.memberId }
      const first = (await createTask(input)).unwrap()
      const second = (await createTask(input)).unwrap()

      expect([first.kind, second.kind]).toEqual(['created', 'created'])
      expect(second.issue.id).not.toBe(first.issue.id)
      expect([first.issue.number, second.issue.number]).toEqual([1, 2])
    })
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

  it('checks a new child with a caller-supplied id against its parent Team', async () => {
    const s = await seedScenario()
    const parentId = await seedParent(s)
    await testDb.db
      .update(schema.issue)
      .set({ teamId: s.teamId })
      .where(eq(schema.issue.id, parentId))

    const result = await createIssue({
      databaseUrl: testDb.databaseUrl,
      id: randomUUID(),
      workspaceId: s.workspaceId,
      title: 'Child',
      createdBy: s.adminId,
      parentId,
      teamId: null,
      requireParentTeam: true,
    })

    expect(result.isErr() && result.error.code).toBe('validation_failed')
    const children = await testDb.db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.parentId, parentId))
    expect(children).toEqual([])
  })

  it('returns the existing child when a retry sees a changed parent Team', async () => {
    const s = await seedScenario()
    const parentId = await seedParent(s)
    const input = {
      databaseUrl: testDb.databaseUrl,
      id: randomUUID(),
      workspaceId: s.workspaceId,
      title: 'Child',
      createdBy: s.adminId,
      parentId,
      teamId: null,
      requireParentTeam: true,
    }
    const first = (await createIssue(input)).unwrap()
    await testDb.db
      .update(schema.issue)
      .set({ teamId: s.teamId })
      .where(eq(schema.issue.id, parentId))

    expect((await createIssue(input)).unwrap()).toEqual({
      kind: 'existing',
      issue: first.issue,
    })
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
