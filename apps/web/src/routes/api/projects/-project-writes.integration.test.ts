import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Route as ProjectsRoute } from '../projects'
import { Route as ProjectRoute } from './$projectId'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedWorkspace,
} from '../teams/-fixtures'

describe('project writes (integration)', () => {
  let testDb: TestDb
  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)
  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('enforces membership, workspace leads, and scoped updates', async () => {
    const workspace = await seedWorkspace(testDb)
    const other = await seedWorkspace(testDb)
    async function write(
      userId: string,
      role: 'member' | 'owner',
      method: 'POST' | 'PATCH',
      body: unknown,
      projectId?: string,
    ) {
      const path = projectId ? `/api/projects/${projectId}` : '/api/projects'
      const request = jsonRequest(
        `https://garden.test${path}`,
        workspace.workspaceId,
        method,
        body,
      )
      return handlerFor(
        projectId ? ProjectRoute : ProjectsRoute,
        method,
      )(
        invocation(
          makeContext({ testDb, userId, role, request }),
          request,
          projectId ? { projectId } : {},
          path,
        ),
      )
    }
    expect(
      (await write(workspace.outsiderId, 'member', 'POST', { title: 'Denied' }))
        .status,
    ).not.toBe(201)
    expect(
      (
        await write(workspace.memberId, 'member', 'POST', {
          title: 'Foreign member',
          lead_type: 'member',
          lead_id: other.memberId,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await write(workspace.memberId, 'member', 'POST', {
          title: 'Foreign agent',
          lead_type: 'agent',
          lead_id: other.activeAgentId,
        })
      ).status,
    ).toBe(400)
    const created = await write(workspace.memberId, 'member', 'POST', {
      title: 'Launch',
      lead_type: 'member',
      lead_id: workspace.ownerId,
    })
    expect(created.status).toBe(201)
    const project = (await created.json()) as { id: string }
    const updated = await write(
      workspace.memberId,
      'member',
      'PATCH',
      {
        lead_type: 'agent',
        lead_id: workspace.activeAgentId,
        status: 'in_progress',
      },
      project.id,
    )
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({
      lead_type: 'agent',
      lead_id: workspace.activeAgentId,
      status: 'in_progress',
    })
    expect(
      (
        await write(
          workspace.memberId,
          'member',
          'PATCH',
          { lead_id: other.activeAgentId },
          project.id,
        )
      ).status,
    ).toBe(400)
    const cleared = await write(
      workspace.memberId,
      'member',
      'PATCH',
      { lead_type: null, lead_id: null },
      project.id,
    )
    expect(await cleared.json()).toMatchObject({
      lead_type: null,
      lead_id: null,
    })
    const otherRequest = jsonRequest(
      `https://garden.test/api/projects/${project.id}`,
      other.workspaceId,
      'PATCH',
      { title: 'Wrong workspace' },
    )
    const response = await handlerFor(
      ProjectRoute,
      'PATCH',
    )(
      invocation(
        makeContext({
          testDb,
          userId: other.ownerId,
          role: 'owner',
          request: otherRequest,
        }),
        otherRequest,
        { projectId: project.id },
        '/api/projects/$projectId',
      ),
    )
    expect(response.status).toBe(404)
  })
})
