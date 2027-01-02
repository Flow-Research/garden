import { randomUUID } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type { AppEnv } from '@/lib/server/env'
import {
  callRoute,
  joinWorkspace,
  seedWorkspace,
  signUp,
  type Caller,
  type Person,
} from '@/test/authorization-world'
import { Route as IssuesRoute } from './issues'
import { Route as IssueRoute } from './issues/$id'
import { Route as TeamsRoute } from './teams'
import { Route as TeamRoute } from './teams/$teamId'
import { Route as TeamMembersRoute } from './teams/$teamId/members'
import { Route as TeamMemberRoute } from './teams/$teamId/members/$membershipId'
import { Route as TeamOwnerRoute } from './teams/$teamId/owner'
import { Route as WorkspaceMemberRoute } from './workspaces/$id/members/$memberId'

const env = vi.hoisted(() => ({
  HYPERDRIVE: { connectionString: '' },
  BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long',
  BETTER_AUTH_URL: 'https://garden.test',
  ENVIRONMENT: 'test',
}))
const shared = vi.hoisted(() => ({ db: undefined as unknown }))

vi.mock('@/lib/server/env', () => ({ appEnv: env }))

// createIssue opens a pool it never closes, which would outlive the container.
vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: () => shared.db as ReturnType<typeof actual.getPooledDb>,
  }
})

/**
 * Everyone who calls each route. All of them act on workspace A's resources.
 * The `ViaB` callers own workspace B and name it in `X-Workspace-ID`, which
 * fails if a route checks the role in one workspace and then acts in another.
 */
const ACTORS = [
  'owner',
  'admin',
  'teamOwner',
  'teamMember',
  // Left the Team, still in the workspace.
  'exTeamMember',
  // In the workspace, never on the Team.
  'member',
  // The same person as `member`, sending workspace B's ID.
  'memberViaB',
  // Left the workspace. Their Team row is still there.
  'exMember',
  'outsider',
  // The same person as `outsider`, sending workspace B's ID.
  'outsiderViaB',
  'anonymous',
] as const
type Actor = (typeof ACTORS)[number]

const MANAGERS: Actor[] = ['owner', 'admin']
const TEAM_MANAGERS: Actor[] = [...MANAGERS, 'teamOwner']
const TEAM: Actor[] = [...TEAM_MANAGERS, 'teamMember']
const WORKSPACE: Actor[] = [...TEAM, 'exTeamMember', 'member', 'memberViaB']
/** Callers naming B use a collection route on B itself, never on A. */
const VIA_B: Actor[] = ['memberViaB', 'outsiderViaB']

type Resources = {
  teamId: string
  teamName: string
  /** Same people as `teamId`, but deletable because it has no issues. */
  emptyTeamId: string
  /** `teamMember`'s row in `teamId`. */
  membershipId: string
  teamIssueId: string
  workspaceIssueId: string
}

type RouteCase = {
  name: string
  route: Parameters<typeof callRoute>[2]['route']
  method: Parameters<typeof callRoute>[2]['method']
  path: (resources: Resources) => string
  params?: (resources: Resources) => Record<string, string>
  body?: (resources: Resources) => unknown
  success: 200 | 201 | 204
  /** Who gets `success`. Everyone else gets 403, or 401 without a session. */
  allowed: readonly Actor[]
  /**
   * Who reads or changes workspace A with that success. Defaults to
   * `allowed`. It is smaller for collection routes, where a caller can get a
   * success that holds nothing of A's.
   */
  reaches?: readonly Actor[]
  /** For reads: text in the response only when the caller reached A. */
  reveals?: (resources: Resources) => string
}

let testDb: TestDb
let workspaceA: string
let workspaceB: string
let people: Record<Exclude<Actor, `${string}ViaB` | 'anonymous'>, Person>
const appEnv = env as AppEnv

function callerFor(actor: Actor): Caller {
  switch (actor) {
    case 'anonymous':
      return { person: null, workspaceId: workspaceA }
    case 'memberViaB':
      return { person: people.member, workspaceId: workspaceB }
    case 'outsiderViaB':
      return { person: people.outsider, workspaceId: workspaceB }
    default:
      return { person: people[actor], workspaceId: workspaceA }
  }
}

async function seedTeam(): Promise<{
  id: string
  name: string
  membershipId: string
}> {
  const team = { id: randomUUID(), name: `Team ${randomUUID()}` }
  const membershipId = randomUUID()
  await testDb.db.insert(schema.team).values({
    ...team,
    workspaceId: workspaceA,
    ownerUserId: people.teamOwner.userId,
    createdBy: people.owner.userId,
  })
  const row = {
    teamId: team.id,
    workspaceId: workspaceA,
    createdBy: people.owner.userId,
  }
  await testDb.db.insert(schema.teamMember).values([
    { ...row, userId: people.teamOwner.userId },
    { ...row, id: membershipId, userId: people.teamMember.userId },
    { ...row, userId: people.exMember.userId },
  ])
  return { ...team, membershipId }
}

async function seedIssue(teamId: string | null): Promise<string> {
  const id = randomUUID()
  await testDb.db.insert(schema.issue).values({
    id,
    workspaceId: workspaceA,
    teamId,
    // POST /api/issues takes the next number too, so a counter would clash.
    number: sql`(select coalesce(max(number), 0) + 1 from issue where workspace_id = ${workspaceA})`,
    title: 'Before',
    createdBy: people.owner.userId,
  })
  return id
}

async function seedResources(): Promise<Resources> {
  const team = await seedTeam()
  const emptyTeam = await seedTeam()
  return {
    teamId: team.id,
    teamName: team.name,
    membershipId: team.membershipId,
    emptyTeamId: emptyTeam.id,
    teamIssueId: await seedIssue(team.id),
    workspaceIssueId: await seedIssue(null),
  }
}

/** Every workspace A row that a route in the matrix can write. */
async function workspaceRows() {
  const { team, teamMember, issue, member } = schema
  return {
    teams: await testDb.db
      .select()
      .from(team)
      .where(eq(team.workspaceId, workspaceA))
      .orderBy(asc(team.id)),
    teamMembers: await testDb.db
      .select()
      .from(teamMember)
      .where(eq(teamMember.workspaceId, workspaceA))
      .orderBy(asc(teamMember.id)),
    issues: await testDb.db
      .select()
      .from(issue)
      .where(eq(issue.workspaceId, workspaceA))
      .orderBy(asc(issue.id)),
    members: await testDb.db
      .select()
      .from(member)
      .where(eq(member.organizationId, workspaceA))
      .orderBy(asc(member.id)),
  }
}

const teamPath = (resources: Resources) => `/api/teams/${resources.teamId}`
const teamParams = (resources: Resources) => ({ teamId: resources.teamId })
const issuePath = (id: string) => `/api/issues/${id}`

const CASES: RouteCase[] = [
  {
    name: 'GET /api/teams',
    route: TeamsRoute,
    method: 'GET',
    path: () => '/api/teams',
    success: 200,
    allowed: [...WORKSPACE, 'outsiderViaB'],
    reaches: TEAM,
    reveals: (resources) => resources.teamId,
  },
  {
    name: 'POST /api/teams',
    route: TeamsRoute,
    method: 'POST',
    path: () => '/api/teams',
    body: () => ({ name: `New ${randomUUID()}` }),
    success: 201,
    allowed: [...MANAGERS, ...VIA_B],
    reaches: MANAGERS,
  },
  {
    name: 'GET /api/teams/$teamId',
    route: TeamRoute,
    method: 'GET',
    path: teamPath,
    params: teamParams,
    success: 200,
    allowed: TEAM,
    reveals: (resources) => resources.teamName,
  },
  {
    name: 'PATCH /api/teams/$teamId',
    route: TeamRoute,
    method: 'PATCH',
    path: teamPath,
    params: teamParams,
    body: () => ({ name: `Renamed ${randomUUID()}` }),
    success: 200,
    allowed: TEAM_MANAGERS,
  },
  {
    name: 'DELETE /api/teams/$teamId',
    route: TeamRoute,
    method: 'DELETE',
    path: (resources) => `/api/teams/${resources.emptyTeamId}`,
    params: (resources) => ({ teamId: resources.emptyTeamId }),
    success: 204,
    allowed: MANAGERS,
  },
  {
    name: 'GET /api/teams/$teamId/members',
    route: TeamMembersRoute,
    method: 'GET',
    path: (resources) => `${teamPath(resources)}/members`,
    params: teamParams,
    success: 200,
    allowed: TEAM,
    reveals: (resources) => resources.membershipId,
  },
  {
    name: 'POST /api/teams/$teamId/members',
    route: TeamMembersRoute,
    method: 'POST',
    path: (resources) => `${teamPath(resources)}/members`,
    params: teamParams,
    body: () => ({ member_type: 'user', user_id: people.member.userId }),
    success: 201,
    allowed: TEAM_MANAGERS,
  },
  {
    name: 'DELETE /api/teams/$teamId/members/$membershipId',
    route: TeamMemberRoute,
    method: 'DELETE',
    path: (resources) =>
      `${teamPath(resources)}/members/${resources.membershipId}`,
    params: (resources) => ({
      teamId: resources.teamId,
      membershipId: resources.membershipId,
    }),
    success: 204,
    allowed: TEAM_MANAGERS,
  },
  {
    name: 'PUT /api/teams/$teamId/owner',
    route: TeamOwnerRoute,
    method: 'PUT',
    path: (resources) => `${teamPath(resources)}/owner`,
    params: teamParams,
    body: () => ({ owner_user_id: people.teamMember.userId }),
    success: 200,
    allowed: MANAGERS,
  },
  {
    name: 'GET /api/issues (Team issue)',
    route: IssuesRoute,
    method: 'GET',
    path: () => '/api/issues',
    success: 200,
    allowed: [...WORKSPACE, 'outsiderViaB'],
    reaches: TEAM,
    reveals: (resources) => resources.teamIssueId,
  },
  {
    name: 'GET /api/issues (workspace issue)',
    route: IssuesRoute,
    method: 'GET',
    path: () => '/api/issues',
    success: 200,
    allowed: [...WORKSPACE, 'outsiderViaB'],
    reaches: [...TEAM, 'exTeamMember', 'member'],
    reveals: (resources) => resources.workspaceIssueId,
  },
  {
    name: 'POST /api/issues (workspace issue)',
    route: IssuesRoute,
    method: 'POST',
    path: () => '/api/issues',
    body: () => ({ title: 'New' }),
    success: 201,
    allowed: [...MANAGERS, ...VIA_B],
    reaches: MANAGERS,
  },
  {
    name: 'POST /api/issues (Team issue)',
    route: IssuesRoute,
    method: 'POST',
    path: () => '/api/issues',
    body: (resources) => ({ title: 'New', team_id: resources.teamId }),
    success: 201,
    allowed: TEAM,
  },
  {
    name: 'GET /api/issues/$id (Team issue)',
    route: IssueRoute,
    method: 'GET',
    path: (resources) => issuePath(resources.teamIssueId),
    params: (resources) => ({ id: resources.teamIssueId }),
    success: 200,
    allowed: TEAM,
    reveals: (resources) => resources.teamIssueId,
  },
  {
    name: 'GET /api/issues/$id (workspace issue)',
    route: IssueRoute,
    method: 'GET',
    path: (resources) => issuePath(resources.workspaceIssueId),
    params: (resources) => ({ id: resources.workspaceIssueId }),
    success: 200,
    allowed: WORKSPACE,
    reveals: (resources) => resources.workspaceIssueId,
  },
  {
    name: 'PUT /api/issues/$id (Team issue)',
    route: IssueRoute,
    method: 'PUT',
    path: (resources) => issuePath(resources.teamIssueId),
    params: (resources) => ({ id: resources.teamIssueId }),
    body: () => ({ title: 'After' }),
    success: 200,
    allowed: TEAM,
  },
  {
    name: 'PUT /api/issues/$id (assign a Team issue to someone else)',
    route: IssueRoute,
    method: 'PUT',
    path: (resources) => issuePath(resources.teamIssueId),
    params: (resources) => ({ id: resources.teamIssueId }),
    body: () => ({
      assignee_type: 'member',
      assignee_id: people.teamOwner.userId,
    }),
    success: 200,
    allowed: TEAM_MANAGERS,
  },
  {
    name: 'PUT /api/issues/$id (workspace issue)',
    route: IssueRoute,
    method: 'PUT',
    path: (resources) => issuePath(resources.workspaceIssueId),
    params: (resources) => ({ id: resources.workspaceIssueId }),
    body: () => ({ title: 'After' }),
    success: 200,
    allowed: MANAGERS,
  },
  {
    name: 'DELETE /api/issues/$id (Team issue)',
    route: IssueRoute,
    method: 'DELETE',
    path: (resources) => issuePath(resources.teamIssueId),
    params: (resources) => ({ id: resources.teamIssueId }),
    success: 204,
    allowed: MANAGERS,
  },
  {
    name: 'DELETE /api/issues/$id (workspace issue)',
    route: IssueRoute,
    method: 'DELETE',
    path: (resources) => issuePath(resources.workspaceIssueId),
    params: (resources) => ({ id: resources.workspaceIssueId }),
    success: 204,
    allowed: MANAGERS,
  },
]

beforeAll(async () => {
  testDb = await startTestDb()
  shared.db = testDb.db
  env.HYPERDRIVE.connectionString = testDb.databaseUrl
  workspaceA = await seedWorkspace(testDb)
  workspaceB = await seedWorkspace(testDb)
  people = {
    owner: await signUp(testDb, appEnv, 'Owner'),
    admin: await signUp(testDb, appEnv, 'Admin'),
    teamOwner: await signUp(testDb, appEnv, 'Team owner'),
    teamMember: await signUp(testDb, appEnv, 'Team member'),
    exTeamMember: await signUp(testDb, appEnv, 'Ex Team member'),
    member: await signUp(testDb, appEnv, 'Member'),
    exMember: await signUp(testDb, appEnv, 'Ex member'),
    outsider: await signUp(testDb, appEnv, 'Outsider'),
  }
  await joinWorkspace(testDb, workspaceA, people.owner, 'owner')
  await joinWorkspace(testDb, workspaceA, people.admin, 'admin')
  await joinWorkspace(testDb, workspaceA, people.teamOwner, 'member')
  await joinWorkspace(testDb, workspaceA, people.teamMember, 'member')
  await joinWorkspace(testDb, workspaceA, people.exTeamMember, 'member')
  await joinWorkspace(testDb, workspaceA, people.member, 'member')
  await joinWorkspace(testDb, workspaceB, people.member, 'owner')
  await joinWorkspace(testDb, workspaceB, people.outsider, 'owner')
})

afterAll(async () => {
  await testDb?.cleanup()
})

describe.each(CASES)('$name', (routeCase) => {
  it.each(ACTORS)('%s', async (actor) => {
    const resources = await seedResources()
    const before = await workspaceRows()

    const response = await callRoute(appEnv, callerFor(actor), {
      route: routeCase.route,
      method: routeCase.method,
      path: routeCase.path(resources),
      params: routeCase.params?.(resources),
      body: routeCase.body?.(resources),
    })
    const body = await response.text()

    const allowed = routeCase.allowed.includes(actor)
    const denied = actor === 'anonymous' ? 401 : 403
    expect(response.status, body).toBe(allowed ? routeCase.success : denied)

    const reached = (routeCase.reaches ?? routeCase.allowed).includes(actor)
    const after = await workspaceRows()
    if (routeCase.reveals) {
      expect(body.includes(routeCase.reveals(resources))).toBe(reached)
      expect(after).toEqual(before)
    } else if (reached) {
      expect(after).not.toEqual(before)
    } else {
      expect(after).toEqual(before)
    }
  })
})

// The sessions below stay signed in throughout: only the membership changes.
describe('access follows membership changes on the next request', () => {
  const readIssue = (person: Person, id: string) =>
    callRoute(
      appEnv,
      { person, workspaceId: workspaceA },
      {
        route: IssueRoute,
        method: 'GET',
        path: issuePath(id),
        params: { id },
      },
    )
  const asOwner = (call: Parameters<typeof callRoute>[2]) =>
    callRoute(appEnv, { person: people.owner, workspaceId: workspaceA }, call)

  it('removing and re-adding a Team member', async () => {
    const resources = await seedResources()
    const person = people.teamMember
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(200)

    const removed = await asOwner({
      route: TeamMemberRoute,
      method: 'DELETE',
      path: `${teamPath(resources)}/members/${resources.membershipId}`,
      params: {
        teamId: resources.teamId,
        membershipId: resources.membershipId,
      },
    })
    expect(removed.status).toBe(204)
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(403)
    expect((await readIssue(person, resources.workspaceIssueId)).status).toBe(
      200,
    )

    const added = await asOwner({
      route: TeamMembersRoute,
      method: 'POST',
      path: `${teamPath(resources)}/members`,
      params: teamParams(resources),
      body: { member_type: 'user', user_id: person.userId },
    })
    expect(added.status).toBe(201)
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(200)
  })

  it('removing a workspace member', async () => {
    const resources = await seedResources()
    const person = await signUp(testDb, appEnv, 'Leaver')
    const memberId = await joinWorkspace(testDb, workspaceA, person, 'member')
    await testDb.db.insert(schema.teamMember).values({
      teamId: resources.teamId,
      workspaceId: workspaceA,
      userId: person.userId,
      createdBy: people.owner.userId,
    })
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(200)

    const removed = await asOwner({
      route: WorkspaceMemberRoute,
      method: 'DELETE',
      path: `/api/workspaces/${workspaceA}/members/${memberId}`,
      params: { id: workspaceA, memberId },
    })
    expect(removed.status).toBe(204)
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(403)
    expect((await readIssue(person, resources.workspaceIssueId)).status).toBe(
      403,
    )
  })

  it('demoting an admin to member', async () => {
    const resources = await seedResources()
    const person = await signUp(testDb, appEnv, 'Former admin')
    const memberId = await joinWorkspace(testDb, workspaceA, person, 'admin')
    const rename = () =>
      callRoute(
        appEnv,
        { person, workspaceId: workspaceA },
        {
          route: IssueRoute,
          method: 'PUT',
          path: issuePath(resources.workspaceIssueId),
          params: { id: resources.workspaceIssueId },
          body: { title: 'Renamed' },
        },
      )
    expect((await rename()).status).toBe(200)

    const demoted = await asOwner({
      route: WorkspaceMemberRoute,
      method: 'PATCH',
      path: `/api/workspaces/${workspaceA}/members/${memberId}`,
      params: { id: workspaceA, memberId },
      body: { role: 'member' },
    })
    expect(demoted.status).toBe(200)
    expect((await rename()).status).toBe(403)
    expect((await readIssue(person, resources.teamIssueId)).status).toBe(403)
  })
})
