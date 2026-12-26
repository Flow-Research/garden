import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ControlPlane from '@/lib/server/control-plane'
import { Route as ProjectsRoute } from '../projects'
import { Route as ProjectRoute } from './$projectId'
import { handlerFor, invocation } from '../teams/-fixtures'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  workspace: vi.fn(),
  access: vi.fn(),
}))
vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: (context: unknown) => context,
}))
vi.mock('@/lib/server/control-plane', async (importOriginal) => ({
  ...(await importOriginal<typeof ControlPlane>()),
  requireWorkspaceContext: mocks.workspace,
  requireWorkspaceAccess: mocks.access,
}))
vi.mock('@/lib/server/queries/projects', () => ({
  listProjectsForViewer: mocks.list,
}))

describe('project read routes', () => {
  const projectId = 'de3b4bd5-4c21-4115-b5a0-1d6fdc6b2e42'
  const db = {}
  const context = { db: async () => db }
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.workspace.mockResolvedValue({ workspaceId: 'workspace' })
    mocks.access.mockResolvedValue({
      session: { user: { id: 'viewer' } },
      membership: { role: 'member' },
    })
    mocks.list.mockResolvedValue([{ id: projectId }])
  })
  async function read(path: string, id?: string) {
    const request = new Request(`https://garden.test${path}`)
    const route = id ? ProjectRoute : ProjectsRoute
    return handlerFor(
      route,
      'GET',
    )(
      invocation(
        context as Parameters<typeof invocation>[0],
        request,
        id ? { projectId: id } : {},
        path,
      ),
    )
  }
  it('passes the verified workspace, viewer and status to the list query', async () => {
    const response = await read('/api/projects?status=planned')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      projects: [{ id: projectId }],
      total: 1,
    })
    expect(mocks.list).toHaveBeenCalledWith(db, {
      workspaceId: 'workspace',
      viewerId: 'viewer',
      manager: false,
      status: 'planned',
    })
  })
  it('rejects invalid filters and does not query', async () => {
    expect((await read('/api/projects?status=bad')).status).toBe(400)
    expect(mocks.list).not.toHaveBeenCalled()
  })
  it('checks workspace access and propagates denial', async () => {
    mocks.access.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await read('/api/projects')).status).toBe(403)
    expect(mocks.list).not.toHaveBeenCalled()
  })
  it('reads one project as a manager and returns 404 for an absent project', async () => {
    mocks.access.mockResolvedValue({
      session: { user: { id: 'viewer' } },
      membership: { role: 'admin' },
    })
    const response = await read(`/api/projects/${projectId}`, projectId)
    expect(await response.json()).toEqual({ id: projectId })
    expect(mocks.list).toHaveBeenCalledWith(db, {
      workspaceId: 'workspace',
      viewerId: 'viewer',
      manager: true,
      projectId,
    })
    mocks.list.mockResolvedValue([])
    expect((await read(`/api/projects/${projectId}`, projectId)).status).toBe(
      404,
    )
  })
  it('rejects invalid IDs before querying', async () => {
    expect((await read('/api/projects/invalid', 'invalid')).status).toBe(400)
    expect(mocks.list).not.toHaveBeenCalled()
  })
})
