import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ControlPlane from '@/lib/server/control-plane'
import type * as WorkspaceRefs from '@/lib/server/workspace-refs'
import type * as IssueServer from '@garden/server/issues/server'
import type * as IssueQueries from '@/lib/server/queries/issues'
import { Route as IssuesRoute } from '../issues'
import { Route as IssueRoute } from '../issues/$id'
import { Route as AutomationsRoute } from '../automations'
import { Route as AutomationRoute } from '../automations/$id'
import { handlerFor, invocation } from '../teams/-fixtures'

const m = vi.hoisted(() => ({
  isProject: vi.fn(),
  issueAccess: vi.fn(),
  workspace: vi.fn(),
  permission: vi.fn(),
  member: vi.fn(),
  requireAutomation: vi.fn(),
  ensureAgent: vi.fn(),
  findAgent: vi.fn(),
  getAutomation: vi.fn(),
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  writeSchedule: vi.fn(),
}))
vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: (context: unknown) => context,
}))
vi.mock('@/lib/server/env', () => ({
  appEnv: { HYPERDRIVE: { connectionString: 'test' } },
}))
vi.mock('@/lib/server/control-plane', async (original) => ({
  ...(await original<typeof ControlPlane>()),
  requireWorkspaceContext: m.workspace,
}))
vi.mock('@/lib/server/workspace-refs', async (original) => ({
  ...(await original<typeof WorkspaceRefs>()),
  isWorkspaceProject: m.isProject,
}))
vi.mock('@/lib/server/issue-access', () => ({
  requireIssueAccess: m.issueAccess,
}))
vi.mock('@/lib/server/workspace-permissions', () => ({
  requireWorkspacePermission: m.permission,
  requireWorkspaceMember: m.member,
  workspacePermissions: { issueManage: {}, automationManage: {} },
}))
vi.mock('@garden/server/issues/server', async (original) => ({
  ...(await original<typeof IssueServer>()),
  createIssue: m.createIssue,
}))
vi.mock('@/lib/server/queries/issues', async (original) => ({
  ...(await original<typeof IssueQueries>()),
  updateIssueRow: m.updateIssue,
}))
vi.mock('@/lib/server/queries/automations', async (original) => {
  const actual =
    await original<typeof import('@/lib/server/queries/automations')>()
  return {
    ...actual,
    findActiveAgentInWorkspace: m.findAgent,
    getAutomationById: m.getAutomation,
  }
})
vi.mock('@/lib/server/automations', async (original) => {
  const actual = await original<typeof import('@/lib/server/automations')>()
  return {
    ...actual,
    ensureAgentInWorkspace: m.ensureAgent,
    requireAutomation: m.requireAutomation,
    writeWithScheduleSync: m.writeSchedule,
  }
})

describe('project assignment validation', () => {
  const projectId = 'af5c8cce-9240-4abf-8b57-3fc4a79807e0'
  const agentId = 'a4384181-619d-4f55-a978-d474e64d4db6'
  const db = {}
  const context = { db: async () => db }
  beforeEach(() => {
    vi.clearAllMocks()
    m.workspace.mockResolvedValue({
      workspaceId: 'workspace',
      session: { user: { id: 'viewer' } },
    })
    m.permission.mockResolvedValue(null)
    m.member.mockResolvedValue({ session: { user: { id: 'viewer' } } })
    m.isProject.mockResolvedValue(false)
    m.ensureAgent.mockResolvedValue(Result.ok())
    m.findAgent.mockResolvedValue({
      id: 'a4384181-619d-4f55-a978-d474e64d4db6',
    })
    m.getAutomation.mockResolvedValue({
      id: 'automation',
      workspaceId: 'workspace',
      status: 'active',
      concurrencyPolicy: 'skip',
    })
    m.requireAutomation.mockResolvedValue(
      Result.ok({ id: 'automation', workspaceId: 'workspace' }),
    )
    m.issueAccess.mockResolvedValue({
      issue: { workspaceId: 'workspace', teamId: null, assigneeId: null },
      db,
      session: { user: { id: 'viewer' } },
      isWorkspaceManager: true,
      isTeamOwner: false,
    })
  })
  async function call(
    route: unknown,
    method: string,
    path: string,
    body: unknown,
  ) {
    const request = new Request(`https://garden.test${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return handlerFor(
      route,
      method,
    )(
      invocation(
        context as Parameters<typeof invocation>[0],
        request,
        { id: 'id' },
        path,
      ),
    )
  }
  it('rejects inaccessible projects on issue and automation create and update', async () => {
    for (const [route, method, path, body] of [
      [
        IssuesRoute,
        'POST',
        '/api/issues',
        { title: 'Issue', project_id: projectId },
      ],
      [IssueRoute, 'PUT', '/api/issues/id', { project_id: projectId }],
      [
        AutomationsRoute,
        'POST',
        '/api/automations',
        {
          title: 'Automation',
          assignee_agent_id: agentId,
          project_id: projectId,
        },
      ],
      [
        AutomationRoute,
        'PATCH',
        '/api/automations/id',
        { project_id: projectId },
      ],
    ] as const) {
      const response = await call(route, method, path, body)
      expect(response.status).toBe(400)
      expect(JSON.stringify(await response.json())).toContain(
        'Project not found in this workspace',
      )
    }
    expect(m.isProject).toHaveBeenCalledTimes(4)
    expect(m.createIssue).not.toHaveBeenCalled()
    expect(m.updateIssue).not.toHaveBeenCalled()
  })
  it('maps foreign-key failures after validation to a useful client error', async () => {
    const issueFailure = {
      cause: { code: '23503', constraint: 'issue_project_workspace_fk' },
    }
    const automationFailure = {
      cause: { code: '23503', constraint: 'automation_project_workspace_fk' },
    }
    m.isProject.mockResolvedValue(true)
    m.createIssue.mockResolvedValue(Result.err(issueFailure))
    m.updateIssue.mockRejectedValue(issueFailure)
    m.writeSchedule.mockRejectedValue(automationFailure)
    for (const [route, method, path, body] of [
      [
        IssuesRoute,
        'POST',
        '/api/issues',
        { title: 'Issue', project_id: projectId },
      ],
      [IssueRoute, 'PUT', '/api/issues/id', { project_id: projectId }],
      [
        AutomationsRoute,
        'POST',
        '/api/automations',
        {
          title: 'Automation',
          assignee_agent_id: agentId,
          project_id: projectId,
        },
      ],
      [
        AutomationRoute,
        'PATCH',
        '/api/automations/id',
        { project_id: projectId },
      ],
    ] as const) {
      const response = await call(route, method, path, body)
      expect(response.status).toBe(400)
      expect(JSON.stringify(await response.json())).toContain(
        'Project not found in this workspace',
      )
    }
  })
})
