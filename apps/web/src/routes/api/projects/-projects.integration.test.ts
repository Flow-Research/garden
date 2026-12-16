import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Route as ProjectsRoute } from '../projects'
import { Route as ProjectRoute } from './$projectId'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedTeamRow,
  seedWorkspace,
} from '../teams/-fixtures'

describe('project reads (integration)', () => {
  let testDb: TestDb
  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)
  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('counts only visible issues and isolates projects by workspace', async () => {
    const fixture = await seedWorkspace(testDb)
    const otherWorkspace = await seedWorkspace(testDb)
    const team = await seedTeamRow(testDb, {
      workspaceId: fixture.workspaceId,
      name: 'Visible team',
      ownerUserId: fixture.ownerId,
      memberUserIds: [fixture.memberId],
    })
    const hiddenTeam = await seedTeamRow(testDb, {
      workspaceId: fixture.workspaceId,
      name: 'Hidden team',
      ownerUserId: fixture.ownerId,
    })
    const [project, empty, foreign] = await testDb.db
      .insert(schema.project)
      .values([
        {
          workspaceId: fixture.workspaceId,
          title: 'Project',
          status: 'in_progress',
        },
        { workspaceId: fixture.workspaceId, title: 'Empty', status: 'planned' },
        { workspaceId: otherWorkspace.workspaceId, title: 'Foreign' },
      ])
      .returning()
    expect(project).toBeDefined()
    expect(empty).toBeDefined()
    expect(foreign).toBeDefined()
    if (!project || !empty || !foreign)
      throw new Error('Project fixtures missing')
    const workspaceIssue = await seedTeamIssue(testDb, {
      workspaceId: fixture.workspaceId,
      teamId: null,
      number: 1,
      createdBy: fixture.ownerId,
    })
    const teamIssue = await seedTeamIssue(testDb, {
      workspaceId: fixture.workspaceId,
      teamId: team,
      number: 2,
      createdBy: fixture.ownerId,
    })
    const hiddenIssue = await seedTeamIssue(testDb, {
      workspaceId: fixture.workspaceId,
      teamId: hiddenTeam,
      number: 3,
      createdBy: fixture.ownerId,
    })
    await testDb.db
      .update(schema.issue)
      .set({ projectId: project.id, status: 'done' })
      .where(eq(schema.issue.id, workspaceIssue))
    await testDb.db
      .update(schema.issue)
      .set({ projectId: project.id })
      .where(eq(schema.issue.id, teamIssue))
    await testDb.db
      .update(schema.issue)
      .set({ projectId: project.id, status: 'done' })
      .where(eq(schema.issue.id, hiddenIssue))

    async function read(
      userId: string,
      role: 'member' | 'owner',
      path: string,
      projectId?: string,
    ) {
      const request = jsonRequest(
        `https://garden.test${path}`,
        fixture.workspaceId,
        'GET',
      )
      const route = projectId ? ProjectRoute : ProjectsRoute
      return handlerFor(
        route,
        'GET',
      )(
        invocation(
          makeContext({ testDb, userId, role, request }),
          request,
          projectId ? { projectId } : {},
          path,
        ),
      )
    }
    const memberResponse = await read(
      fixture.memberId,
      'member',
      '/api/projects',
    )
    expect(memberResponse.status).toBe(200)
    const member = (await memberResponse.json()) as {
      projects: Array<{ id: string; issue_count: number; done_count: number }>
      total: number
    }
    expect(member.total).toBe(2)
    expect(member.projects.find((row) => row.id === project.id)).toMatchObject({
      issue_count: 2,
      done_count: 1,
    })
    expect(member.projects.find((row) => row.id === empty.id)).toMatchObject({
      issue_count: 0,
      done_count: 0,
    })
    expect(member.projects.some((row) => row.id === foreign.id)).toBe(false)

    const ownerResponse = await read(
      fixture.ownerId,
      'owner',
      `/api/projects/${project.id}`,
      project.id,
    )
    expect(ownerResponse.status).toBe(200)
    expect(await ownerResponse.json()).toMatchObject({
      id: project.id,
      issue_count: 3,
      done_count: 2,
    })
    const memberDetail = await read(
      fixture.memberId,
      'member',
      `/api/projects/${project.id}`,
      project.id,
    )
    expect(await memberDetail.json()).toMatchObject({
      id: project.id,
      issue_count: 2,
      done_count: 1,
    })
    const filtered = await read(
      fixture.memberId,
      'member',
      '/api/projects?status=planned',
    )
    expect(await filtered.json()).toMatchObject({
      total: 1,
      projects: [{ id: empty.id }],
    })
    expect(
      (await read(fixture.memberId, 'member', '/api/projects?status=unknown'))
        .status,
    ).toBe(400)
    expect(
      (
        await read(
          fixture.memberId,
          'member',
          `/api/projects/${foreign.id}`,
          foreign.id,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await read(
          fixture.memberId,
          'member',
          '/api/projects/invalid',
          'invalid',
        )
      ).status,
    ).toBe(400)
  })
})
