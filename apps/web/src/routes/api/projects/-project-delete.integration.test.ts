import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Route as ProjectRoute } from './$projectId'
import {
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedWorkspace,
} from '../teams/-fixtures'

describe('project deletion (integration)', () => {
  let testDb: TestDb
  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)
  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('allows managers to delete and keeps tasks and automations', async () => {
    const workspace = await seedWorkspace(testDb)
    const [project] = await testDb.db
      .insert(schema.project)
      .values({ workspaceId: workspace.workspaceId, title: 'Project' })
      .returning()
    if (!project) throw new Error('Project fixture missing')
    const issue = await seedTeamIssue(testDb, {
      workspaceId: workspace.workspaceId,
      teamId: null,
      number: 1,
      createdBy: workspace.ownerId,
    })
    await testDb.db
      .update(schema.issue)
      .set({ projectId: project.id })
      .where(eq(schema.issue.id, issue))
    const automation = randomUUID()
    await testDb.db
      .insert(schema.automation)
      .values({
        id: automation,
        workspaceId: workspace.workspaceId,
        projectId: project.id,
        title: 'Automation',
        assigneeAgentId: workspace.activeAgentId,
        createdBy: workspace.ownerId,
      })
    async function remove(userId: string, role: 'member' | 'admin') {
      const request = jsonRequest(
        `https://garden.test/api/projects/${project.id}`,
        workspace.workspaceId,
        'DELETE',
      )
      return handlerFor(
        ProjectRoute,
        'DELETE',
      )(
        invocation(
          makeContext({ testDb, userId, role, request }),
          request,
          { projectId: project.id },
          '/api/projects/$projectId',
        ),
      )
    }
    expect((await remove(workspace.memberId, 'member')).status).toBe(403)
    expect((await remove(workspace.adminId, 'admin')).status).toBe(204)
    const [savedIssue] = await testDb.db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.id, issue))
    const [savedAutomation] = await testDb.db
      .select()
      .from(schema.automation)
      .where(eq(schema.automation.id, automation))
    expect(savedIssue).toMatchObject({ projectId: null })
    expect(savedAutomation).toMatchObject({ projectId: null })
    expect(
      await testDb.db
        .select()
        .from(schema.project)
        .where(eq(schema.project.id, project.id)),
    ).toHaveLength(0)
    expect((await remove(workspace.adminId, 'admin')).status).toBe(404)
  })
})
