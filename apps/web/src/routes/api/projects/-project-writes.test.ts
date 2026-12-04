import { Result } from 'better-result'
import type * as ControlPlane from '@/lib/server/control-plane'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route as ProjectsRoute } from '../projects'
import { Route as ProjectRoute } from './$projectId'
import { handlerFor, invocation } from '../teams/-fixtures'

const mocks = vi.hoisted(() => ({
  workspace: vi.fn(),
  access: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}))
vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: (context: unknown) => context,
}))
vi.mock('@/lib/server/control-plane', async (original) => ({
  ...(await original<typeof ControlPlane>()),
  requireWorkspaceContext: mocks.workspace,
  requireWorkspaceAccess: mocks.access,
}))
vi.mock('@/lib/server/projects', () => ({
  createProject: mocks.create,
  updateProject: mocks.update,
  deleteProject: mocks.remove,
}))

describe('project write routes', () => {
  const id = 'de3b4bd5-4c21-4115-b5a0-1d6fdc6b2e42'
  const leadId = '9124d1a2-e34f-42b9-9301-097e6de771e1'
  const db = {}
  const context = { db: async () => db }
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.workspace.mockResolvedValue({ workspaceId: 'workspace' })
    mocks.access.mockResolvedValue({
      session: { user: { id: 'viewer' } },
      membership: { role: 'member' },
    })
    mocks.create.mockResolvedValue(
      Result.ok({ kind: 'saved', project: { id } }),
    )
    mocks.update.mockResolvedValue(
      Result.ok({ kind: 'saved', project: { id } }),
    )
  })
  async function write(
    method: 'POST' | 'PATCH',
    body: unknown,
    projectId = id,
  ) {
    const path =
      method === 'POST' ? '/api/projects' : `/api/projects/${projectId}`
    const request = new Request(`https://garden.test${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return handlerFor(
      method === 'POST' ? ProjectsRoute : ProjectRoute,
      method,
    )(
      invocation(
        context as Parameters<typeof invocation>[0],
        request,
        method === 'POST' ? {} : { projectId },
        path,
      ),
    )
  }
  it('lets workspace members create and update projects', async () => {
    expect(
      (
        await write('POST', {
          title: '  Launch  ',
          lead_type: 'member',
          lead_id: leadId,
        })
      ).status,
    ).toBe(201)
    expect(mocks.create).toHaveBeenCalledWith(
      db,
      { workspaceId: 'workspace', viewerId: 'viewer', manager: false },
      { title: 'Launch', lead_type: 'member', lead_id: leadId },
    )
    expect((await write('PATCH', { title: 'Updated' })).status).toBe(200)
    expect(mocks.update).toHaveBeenCalledWith(
      db,
      { workspaceId: 'workspace', viewerId: 'viewer', manager: false },
      id,
      { title: 'Updated' },
    )
  })
  it('rejects non-members before calling either service', async () => {
    mocks.access.mockResolvedValue(new Response(null, { status: 403 }))
    expect((await write('POST', { title: 'Denied' })).status).toBe(403)
    expect((await write('PATCH', { title: 'Denied' })).status).toBe(403)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('validates payloads and paired leads on create', async () => {
    for (const body of [
      {},
      { title: ' ' },
      { title: 'A', status: 'unknown' },
      { title: 'A', lead_type: 'member' },
      { title: 'A', lead_id: leadId },
      { title: 'A', lead_id: 'bad', lead_type: 'agent' },
      { title: 'A', unknown: true },
    ]) {
      expect((await write('POST', body)).status).toBe(400)
    }
    expect((await write('PATCH', {})).status).toBe(400)
    expect((await write('PATCH', { priority: 'bad' })).status).toBe(400)
    expect((await write('PATCH', { title: 'x' }, 'bad')).status).toBe(400)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })
  it('returns 400 for an invalid lead and 404 for a missing project', async () => {
    mocks.create.mockResolvedValue(Result.ok({ kind: 'invalid_lead' }))
    mocks.update
      .mockResolvedValueOnce(Result.ok({ kind: 'invalid_lead' }))
      .mockResolvedValueOnce(Result.ok({ kind: 'not_found' }))
    expect(
      (await write('POST', { title: 'A', lead_type: 'agent', lead_id: leadId }))
        .status,
    ).toBe(400)
    expect((await write('PATCH', { lead_id: leadId })).status).toBe(400)
    expect((await write('PATCH', { title: 'A' })).status).toBe(404)
  })
  it('restricts deletion to owners and admins', async () => {
    const request = new Request(`https://garden.test/api/projects/${id}`, {
      method: 'DELETE',
    })
    const invoke = () =>
      handlerFor(
        ProjectRoute,
        'DELETE',
      )(
        invocation(
          context as Parameters<typeof invocation>[0],
          request,
          { projectId: id },
          '/api/projects/$projectId',
        ),
      )
    expect((await invoke()).status).toBe(403)
    expect(mocks.remove).not.toHaveBeenCalled()
    for (const role of ['owner', 'admin']) {
      mocks.access.mockResolvedValue({
        session: { user: { id: 'viewer' } },
        membership: { role },
      })
      mocks.remove.mockResolvedValue(Result.ok({ kind: 'deleted' }))
      expect((await invoke()).status).toBe(204)
      expect(mocks.remove).toHaveBeenCalledWith(db, 'workspace', id)
    }
    mocks.remove.mockResolvedValue(Result.ok({ kind: 'not_found' }))
    expect((await invoke()).status).toBe(404)
  })
})
