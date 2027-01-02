import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import { eq } from 'drizzle-orm'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import * as schema from '@garden/db/schema'
import type * as runtimeDb from '@garden/db/runtime'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type * as runService from '@garden/server/issues/run-service'
import { listIssues } from '@garden/server/issues/server'
import {
  childIssueMayExist,
  createCreateChildIssueTool,
} from './create-child-issue'
import type { IssueRunToolContext } from './issue-run-tool-context'

const mocks = vi.hoisted(() => ({
  getPooledDb: vi.fn<typeof runtimeDb.getPooledDb>(),
  startIssueRun: vi.fn<typeof runService.startIssueRun>(),
}))

/** Reuses the suite's test DB client so no second pool outlives the container. */
vi.mock('@garden/db/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeDb>()),
  getPooledDb: mocks.getPooledDb,
}))

// Starting a run needs the agent's Durable Object, which this suite has not got.
vi.mock('@garden/server/issues/run-service', async (importOriginal) => ({
  ...(await importOriginal<typeof runService>()),
  startIssueRun: mocks.startIssueRun,
}))

let testDb: TestDb

/**
 * A child issue holds work taken from its parent, so it must follow the
 * parent's Team rules.
 */
describe('create_child_issue (integration)', () => {
  beforeAll(async () => {
    testDb = await startTestDb()
    mocks.getPooledDb.mockImplementation(() => testDb.db)
  }, 120_000)

  beforeEach(() => {
    mocks.startIssueRun.mockReset()
    mocks.startIssueRun.mockResolvedValue(
      Result.ok({ kind: 'started', runId: randomUUID() }) as Awaited<
        ReturnType<typeof runService.startIssueRun>
      >,
    )
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedAgent(args: {
    workspaceId: string
    ownerUserId: string
    status?: string
  }) {
    const id = randomUUID()
    await testDb.db.insert(schema.agent).values({
      id,
      workspaceId: args.workspaceId,
      ownerUserId: args.ownerUserId,
      name: `Agent ${id}`,
      hostName: id,
      status: args.status ?? 'active',
      permissions: { full_access: true },
    })
    return id
  }

  async function seedWorkspace() {
    const workspaceId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Child issue workspace',
      slug: `child-${workspaceId}`,
    })
    const seedUser = async (role: string) => {
      const userId = randomUUID()
      await testDb.db.insert(schema.user).values({
        id: userId,
        name: role,
        email: `${userId}@example.com`,
      })
      await testDb.db
        .insert(schema.member)
        .values({ organizationId: workspaceId, userId, role })
      return userId
    }
    return {
      workspaceId,
      adminId: await seedUser('admin'),
      memberId: await seedUser('member'),
      outsiderId: await seedUser('member'),
    }
  }

  /** A run of the owner's agent on a parent issue, on a Team or not. */
  async function seedRun(args: {
    owner: 'adminId' | 'memberId' | 'outsiderId'
    onTeam: boolean
  }) {
    const people = await seedWorkspace()
    const { workspaceId, adminId, memberId } = people
    const teamId = randomUUID()
    await testDb.db.insert(schema.team).values({
      id: teamId,
      workspaceId,
      name: 'Private Team',
      ownerUserId: adminId,
      createdBy: adminId,
    })
    const teamAgentId = await seedAgent({ workspaceId, ownerUserId: adminId })
    await testDb.db.insert(schema.teamMember).values(
      [{ userId: adminId }, { userId: memberId }, { agentId: teamAgentId }].map(
        (who) => ({
          id: randomUUID(),
          teamId,
          workspaceId,
          createdBy: adminId,
          ...who,
        }),
      ),
    )
    const agentOwnerUserId = people[args.owner]
    const agentId = await seedAgent({
      workspaceId,
      ownerUserId: agentOwnerUserId,
    })
    const parentId = randomUUID()
    await testDb.db.insert(schema.issue).values({
      id: parentId,
      workspaceId,
      number: 1,
      title: 'Parent',
      status: 'in_progress',
      createdBy: adminId,
      teamId: args.onTeam ? teamId : null,
    })
    const runId = randomUUID()
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId,
      issueId: parentId,
      agentId,
      hostName: agentId,
      status: 'running',
      workflowInstanceId: runId,
    })
    const recordResolution = vi.fn<IssueRunToolContext['recordResolution']>()
    let uncertainChild = false
    const context: IssueRunToolContext = {
      env: {
        HYPERDRIVE: { connectionString: testDb.databaseUrl },
      } as IssueRunToolContext['env'],
      storageSql: {} as IssueRunToolContext['storageSql'],
      getRunState: () => ({
        runId,
        workspaceId,
        issueId: parentId,
        agentId,
        agentOwnerUserId,
        hostName: agentId,
      }),
      recordResolution,
      recordUncertainChild: () => {
        uncertainChild = true
      },
      hasUncertainChild: () => uncertainChild,
      captureAnalytics: () => {},
    }

    return {
      ...people,
      teamId,
      parentId,
      teamAgentId,
      recordResolution,
      createChild: (assigneeAgentId?: string) =>
        createCreateChildIssueTool(context).execute!(
          {
            title: 'Private child',
            description: 'Taken from the parent',
            assignee_agent_id: assigneeAgentId,
          },
          { toolCallId: randomUUID(), messages: [], context: {} },
        ),
      children: () =>
        testDb.db
          .select()
          .from(schema.issue)
          .where(eq(schema.issue.parentId, parentId)),
      titlesSeenBy: async (userId: string) =>
        (
          await listIssues({
            databaseUrl: testDb.databaseUrl,
            workspaceId,
            ownerUserId: userId,
          })
        )
          .unwrap()
          .map((issue) => issue.title),
    }
  }

  /** Whether the agent's turn ends after a step with this tool output. */
  function endsTurn(output: unknown) {
    return childIssueMayExist({
      steps: [{ toolResults: [{ toolName: 'create_child_issue', output }] }],
    })
  }

  type SeededRun = Awaited<ReturnType<typeof seedRun>>

  async function expectNothingCreated(run: SeededRun) {
    expect(await run.children()).toEqual([])
    expect(mocks.startIssueRun).not.toHaveBeenCalled()
    expect(run.recordResolution).not.toHaveBeenCalled()
  }

  it('keeps the child on the parent Team and hidden from other members', async () => {
    const run = await seedRun({ owner: 'memberId', onTeam: true })

    expect(await run.createChild()).toMatchObject({ ok: true })

    expect(await run.children()).toMatchObject([{ teamId: run.teamId }])
    expect(await run.titlesSeenBy(run.memberId)).toContain('Private child')
    expect(await run.titlesSeenBy(run.outsiderId)).toEqual([])
  })

  it('ends the turn for a created child but not for a refused one', async () => {
    const created = await seedRun({ owner: 'memberId', onTeam: true })
    const refused = await seedRun({ owner: 'outsiderId', onTeam: true })

    expect(endsTurn(await created.createChild())).toBe(true)
    expect(endsTurn(await refused.createChild())).toBe(false)
  })

  it('resolves the run with the saved child when its event write fails', async () => {
    const run = await seedRun({ owner: 'memberId', onTeam: true })
    await testDb.pool.query(
      'alter table issue_run_event rename to issue_run_event_hidden',
    )
    const output = await Promise.resolve(run.createChild()).finally(() =>
      testDb.pool.query(
        'alter table issue_run_event_hidden rename to issue_run_event',
      ),
    )

    const [child] = await run.children()
    expect(output).toMatchObject({ ok: true, issue_id: child?.id })
    expect(run.recordResolution).toHaveBeenCalledWith('create_child_issue')
    expect(endsTurn(output)).toBe(true)
  })

  it('lets the agent retry after a database failure before the insert', async () => {
    const run = await seedRun({ owner: 'adminId', onTeam: true })
    await testDb.pool.query('alter table agent rename to agent_hidden')
    const output = await Promise.resolve(
      run.createChild(run.teamAgentId),
    ).finally(() =>
      testDb.pool.query('alter table agent_hidden rename to agent'),
    )

    expect(output).toMatchObject({ ok: false, code: 'database_failed' })
    expect(endsTurn(output)).toBe(false)
    await expectNothingCreated(run)
  })

  it('ends the turn when the insert fails, because the child may exist', async () => {
    const run = await seedRun({ owner: 'memberId', onTeam: true })
    await testDb.pool.query(
      `alter table issue add constraint reject_child check (title <> 'Private child') not valid`,
    )
    const output = await Promise.resolve(run.createChild()).finally(() =>
      testDb.pool.query('alter table issue drop constraint reject_child'),
    )

    expect(output).toMatchObject({
      ok: false,
      code: 'database_failed',
      child_may_exist: true,
    })
    expect(endsTurn(output)).toBe(true)

    // The resolution guard starts another turn, which must not try again.
    const retried = await run.createChild()
    expect(retried).toMatchObject({ ok: false, code: 'invalid_state' })
    expect(endsTurn(retried)).toBe(false)
    await expectNothingCreated(run)
  })

  it('saves nothing when the parent moves to a Team during the call', async () => {
    const run = await seedRun({ owner: 'adminId', onTeam: false })
    const mover = await testDb.pool.connect()
    await mover.query('begin')
    await mover.query('update issue set team_id = $1 where id = $2', [
      run.teamId,
      run.parentId,
    ])
    const creating = Promise.resolve(run.createChild())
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

    const output = await creating
    expect(output).toMatchObject({ ok: false, code: 'invalid_input' })
    expect(endsTurn(output)).toBe(false)
    await expectNothingCreated(run)
  })

  it('creates a workspace child when the parent has no Team', async () => {
    const run = await seedRun({ owner: 'outsiderId', onTeam: false })

    expect(await run.createChild()).toMatchObject({ ok: true })

    expect(await run.children()).toMatchObject([{ teamId: null }])
    expect(await run.titlesSeenBy(run.outsiderId)).toContain('Private child')
  })

  it('refuses the child when the agent owner is not on the Team', async () => {
    const run = await seedRun({ owner: 'outsiderId', onTeam: true })

    expect(await run.createChild()).toMatchObject({
      ok: false,
      code: 'invalid_input',
      error: 'Team membership required',
    })
    await expectNothingCreated(run)
  })

  it('assigns and starts an agent on the Team', async () => {
    const run = await seedRun({ owner: 'adminId', onTeam: true })

    expect(await run.createChild(run.teamAgentId)).toMatchObject({
      ok: true,
      child_run: { kind: 'started' },
    })
    expect(await run.children()).toMatchObject([
      {
        teamId: run.teamId,
        assigneeType: 'agent',
        assigneeId: run.teamAgentId,
      },
    ])
    expect(mocks.startIssueRun).toHaveBeenCalledOnce()
  })

  it('refuses an agent that is not on the Team', async () => {
    const run = await seedRun({ owner: 'adminId', onTeam: true })
    const agentId = await seedAgent({
      workspaceId: run.workspaceId,
      ownerUserId: run.adminId,
    })

    expect(await run.createChild(agentId)).toMatchObject({
      ok: false,
      code: 'invalid_input',
      error: 'Assignee must be a Team member',
    })
    await expectNothingCreated(run)
  })

  it('applies the self-assignment rule to a normal member’s agent', async () => {
    const run = await seedRun({ owner: 'memberId', onTeam: true })

    expect(await run.createChild(run.teamAgentId)).toMatchObject({
      ok: false,
      code: 'invalid_input',
      error: 'Team members can only assign issues to themselves',
    })
    await expectNothingCreated(run)
  })

  it.each([
    { name: 'does not exist', seed: async () => randomUUID() },
    {
      name: 'is archived',
      seed: (run: SeededRun) =>
        seedAgent({
          workspaceId: run.workspaceId,
          ownerUserId: run.adminId,
          status: 'archived',
        }),
    },
    {
      name: 'is waiting for approval',
      seed: (run: SeededRun) =>
        seedAgent({
          workspaceId: run.workspaceId,
          ownerUserId: run.adminId,
          status: 'pending_approval',
        }),
    },
    {
      name: 'belongs to another workspace',
      seed: async () => {
        const other = await seedWorkspace()
        return seedAgent({
          workspaceId: other.workspaceId,
          ownerUserId: other.adminId,
        })
      },
    },
  ])('refuses an assignee that $name', async ({ seed }) => {
    const run = await seedRun({ owner: 'adminId', onTeam: false })

    expect(await run.createChild(await seed(run))).toMatchObject({
      ok: false,
      code: 'not_found',
      error: 'Assignee agent was not found in this workspace or is not active.',
    })
    await expectNothingCreated(run)
  })
})
