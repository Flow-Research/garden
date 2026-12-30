import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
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
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Route as IssueRunPlanRoute } from '../dev/issue-run-plan'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedTeamRow,
  seedWorkspace,
  type FakeRole,
} from '../teams/-fixtures'
import { Route as RunRoute } from './$id'

const envMock = vi.hoisted(() => ({ connectionString: '' }))
const testDbRef = vi.hoisted(() => ({ db: undefined as unknown }))
const agentMocks = vi.hoisted(() => ({
  getAgentByName: vi.fn(),
  getRunPlan: vi.fn(),
}))

vi.mock('@/lib/server/env', () => ({
  appEnv: { HYPERDRIVE: envMock, ENVIRONMENT: 'development' },
}))

vi.mock('agents', () => ({ getAgentByName: agentMocks.getAgentByName }))

// The run service builds its own pooled client from the Hyperdrive connection
// string; point it at the test database so no second pool outlives it.
vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === envMock.connectionString && testDbRef.db
        ? (testDbRef.db as ReturnType<typeof actual.getPooledDb>)
        : actual.getPooledDb(connectionString),
  }
})

const RUN_PLAN = [
  { content: 'Draft summary', status: 'completed', activeForm: 'Drafting' },
]

describe('run read access (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    envMock.connectionString = testDb.databaseUrl
    testDbRef.db = testDb.db
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    agentMocks.getRunPlan.mockResolvedValue(RUN_PLAN)
    agentMocks.getAgentByName.mockResolvedValue({
      getRunPlan: agentMocks.getRunPlan,
    })
  })

  /** Seeds a finished run with one event and one work product. */
  async function seedRun(args: {
    workspaceId: string
    issueId: string
    agentId: string
  }) {
    const runId = randomUUID()
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId: args.workspaceId,
      issueId: args.issueId,
      agentId: args.agentId,
      hostName: 'run-host',
      status: 'succeeded',
      triggerSource: 'manual',
      resultJson: { summary: 'Run summary' },
    })
    await testDb.db.insert(schema.issueRunEvent).values({
      id: randomUUID(),
      workspaceId: args.workspaceId,
      issueId: args.issueId,
      runId,
      seq: 1,
      eventType: 'issue_run:message',
      message: 'Run message',
    })
    await testDb.db.insert(schema.issueWorkProduct).values({
      id: randomUUID(),
      workspaceId: args.workspaceId,
      issueId: args.issueId,
      runId,
      type: 'report',
      title: 'Run report',
    })
    return runId
  }

  async function seedScenario() {
    const fixture = await seedWorkspace(testDb)
    const otherWorkspace = await seedWorkspace(testDb)
    const { workspaceId, ownerId, memberId, activeAgentId } = fixture
    const teamId = await seedTeamRow(testDb, {
      workspaceId,
      name: 'Engineering',
      ownerUserId: ownerId,
      memberUserIds: [memberId],
    })
    const teamIssueId = await seedTeamIssue(testDb, {
      workspaceId,
      teamId,
      number: 1,
      createdBy: ownerId,
    })
    const workspaceIssueId = await seedTeamIssue(testDb, {
      workspaceId,
      teamId: null,
      number: 2,
      createdBy: ownerId,
    })
    const run = { workspaceId, agentId: activeAgentId }
    return {
      fixture,
      otherWorkspace,
      teamId,
      teamIssueId,
      workspaceIssueId,
      teamRunId: await seedRun({ ...run, issueId: teamIssueId }),
      workspaceRunId: await seedRun({ ...run, issueId: workspaceIssueId }),
    }
  }

  type Scenario = Awaited<ReturnType<typeof seedScenario>>
  type Caller = { userId: string; role: FakeRole } | null

  /** Calls one run route as a user, or signed out when `caller` is null. */
  async function callAs(args: {
    route: unknown
    url: string
    params?: Record<string, string>
    workspaceId: string
    caller: Caller
  }): Promise<Response> {
    const request = jsonRequest(
      `https://garden.test${args.url}`,
      args.workspaceId,
      'GET',
    )
    const context = makeContext({
      testDb,
      userId: args.caller?.userId ?? '',
      role: args.caller?.role ?? 'member',
      request,
    })
    if (!args.caller) context.auth.getSession = async () => null
    return await handlerFor(
      args.route,
      'GET',
    )(
      invocation(
        context,
        request,
        args.params ?? {},
        new URL(request.url).pathname,
      ),
    )
  }

  function readRun(scenario: Scenario, runId: string, caller: Caller) {
    return callAs({
      route: RunRoute,
      url: `/api/runs/${runId}`,
      params: { id: runId },
      workspaceId: scenario.fixture.workspaceId,
      caller,
    })
  }

  function readPlan(scenario: Scenario, runId: string, caller: Caller) {
    return callAs({
      route: IssueRunPlanRoute,
      url: `/api/dev/issue-run-plan?runId=${runId}`,
      workspaceId: scenario.fixture.workspaceId,
      caller,
    })
  }

  type AllowedCase = {
    target: (scenario: Scenario) => { runId: string; issueId: string }
    caller: (scenario: Scenario) => Caller
  }
  const allowed: Array<[name: string, AllowedCase]> = [
    [
      'a Team member read a Team run',
      {
        target: (s) => ({ runId: s.teamRunId, issueId: s.teamIssueId }),
        caller: (s) => ({ userId: s.fixture.memberId, role: 'member' }),
      },
    ],
    [
      'a workspace admin outside the Team read a Team run',
      {
        target: (s) => ({ runId: s.teamRunId, issueId: s.teamIssueId }),
        caller: (s) => ({ userId: s.fixture.adminId, role: 'admin' }),
      },
    ],
    [
      'any workspace member read a run on an issue with no Team',
      {
        target: (s) => ({
          runId: s.workspaceRunId,
          issueId: s.workspaceIssueId,
        }),
        caller: (s) => ({ userId: s.fixture.otherId, role: 'member' }),
      },
    ],
  ]

  it.each(allowed)('lets %s', async (_name, { target, caller }) => {
    const scenario = await seedScenario()
    const { runId, issueId } = target(scenario)

    const run = await readRun(scenario, runId, caller(scenario))
    expect(run.status).toBe(200)
    expect(await run.json()).toMatchObject({
      run: {
        id: runId,
        issue_id: issueId,
        result_json: { summary: 'Run summary' },
      },
      events: [{ run_id: runId, message: 'Run message' }],
      work_products: [{ run_id: runId, title: 'Run report' }],
    })

    const plan = await readPlan(scenario, runId, caller(scenario))
    expect(plan.status).toBe(200)
    expect(await plan.json()).toEqual({
      run_id: runId,
      issue_id: issueId,
      plan: RUN_PLAN,
    })
    expect(agentMocks.getRunPlan).toHaveBeenCalledWith({ runId, issueId })
  })

  const runNotFound = { status: 404, body: { error: 'Run not found' } }

  async function leaveTeam({ teamId, fixture }: Scenario) {
    await testDb.db
      .delete(schema.teamMember)
      .where(
        and(
          eq(schema.teamMember.teamId, teamId),
          eq(schema.teamMember.userId, fixture.memberId),
        ),
      )
  }

  async function leaveWorkspace({ fixture }: Scenario) {
    await testDb.db
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, fixture.workspaceId),
          eq(schema.member.userId, fixture.memberId),
        ),
      )
  }

  type DeniedCase = {
    arrange?: (scenario: Scenario) => Promise<void>
    caller: (scenario: Scenario) => Caller
    status: number
    body: Record<string, string>
  }
  const denied: Array<[name: string, DeniedCase]> = [
    [
      'a workspace member outside the Team',
      {
        caller: (s) => ({ userId: s.fixture.otherId, role: 'member' }),
        ...runNotFound,
      },
    ],
    [
      'a member removed from the Team',
      {
        arrange: leaveTeam,
        caller: (s) => ({ userId: s.fixture.memberId, role: 'member' }),
        ...runNotFound,
      },
    ],
    [
      'a member of another workspace',
      {
        caller: (s) => ({ userId: s.otherWorkspace.memberId, role: 'member' }),
        ...runNotFound,
      },
    ],
    [
      'a member removed from the workspace',
      {
        arrange: leaveWorkspace,
        caller: (s) => ({ userId: s.fixture.memberId, role: 'member' }),
        ...runNotFound,
      },
    ],
    [
      'a signed-out caller',
      {
        caller: () => null,
        status: 401,
        body: { error: 'Unauthorized' },
      },
    ],
  ]

  // Matching the whole body proves a denied response carries no run content.
  it.each(denied)(
    'returns only an error for a Team run to %s',
    async (_name, { arrange, caller, status, body }) => {
      const scenario = await seedScenario()
      await arrange?.(scenario)

      const run = await readRun(scenario, scenario.teamRunId, caller(scenario))
      expect.soft(run.status).toBe(status)
      expect.soft(await run.json()).toEqual(body)

      const plan = await readPlan(
        scenario,
        scenario.teamRunId,
        caller(scenario),
      )
      expect.soft(plan.status).toBe(status)
      expect.soft(await plan.json()).toEqual(body)
      expect.soft(agentMocks.getAgentByName).not.toHaveBeenCalled()
      expect.soft(agentMocks.getRunPlan).not.toHaveBeenCalled()
    },
  )

  it.each<[name: string, runId: string, signedIn: boolean, expected: object]>([
    ['a missing run', randomUUID(), true, runNotFound],
    [
      'a malformed run ID',
      'abc',
      true,
      { status: 400, body: { error: 'Invalid run ID' } },
    ],
    [
      'a missing run when signed out',
      randomUUID(),
      false,
      { status: 401, body: { error: 'Unauthorized' } },
    ],
    [
      'a malformed run ID when signed out',
      'abc',
      false,
      { status: 401, body: { error: 'Unauthorized' } },
    ],
  ])('returns an error for %s', async (_name, runId, signedIn, expected) => {
    const scenario = await seedScenario()
    const caller: Caller = signedIn
      ? { userId: scenario.fixture.memberId, role: 'member' }
      : null
    for (const read of [readRun, readPlan]) {
      const response = await read(scenario, runId, caller)
      expect
        .soft({ status: response.status, body: await response.json() })
        .toEqual(expected)
    }
  })

  it('hides a run whose workspace differs from its issue', async () => {
    const scenario = await seedScenario()
    const runId = await seedRun({
      workspaceId: scenario.otherWorkspace.workspaceId,
      issueId: scenario.workspaceIssueId,
      agentId: scenario.otherWorkspace.activeAgentId,
    })
    const caller: Caller = {
      userId: scenario.fixture.memberId,
      role: 'member',
    }
    for (const read of [readRun, readPlan]) {
      const response = await read(scenario, runId, caller)
      expect
        .soft({ status: response.status, body: await response.json() })
        .toEqual(runNotFound)
    }
    expect(agentMocks.getAgentByName).not.toHaveBeenCalled()
  })

  it.each([
    ['the agent host is unreachable', agentMocks.getAgentByName],
    ['the plan RPC fails', agentMocks.getRunPlan],
  ])('returns a generic 502 when %s', async (_name, failing) => {
    const scenario = await seedScenario()
    failing.mockRejectedValue(new Error('internal host detail'))

    const plan = await readPlan(scenario, scenario.teamRunId, {
      userId: scenario.fixture.memberId,
      role: 'member',
    })
    expect(plan.status).toBe(502)
    expect(await plan.json()).toEqual({
      error: 'The service could not complete the request.',
    })
  })
})
