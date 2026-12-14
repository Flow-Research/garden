import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Result } from 'better-result'
import { createAutomation } from './create-service'

const mocks = vi.hoisted(() => ({
  findActiveAgentInWorkspace: vi.fn(),
  isWorkspaceProject: vi.fn(),
  insertAutomation: vi.fn(),
  insertAutomationTrigger: vi.fn(),
  writeWithScheduleSync: vi.fn(),
  installScheduleTrigger: vi.fn(),
  nextRunFromCron: vi.fn(),
}))

vi.mock('@/lib/server/queries/automations', () => ({
  findActiveAgentInWorkspace: mocks.findActiveAgentInWorkspace,
  insertAutomation: mocks.insertAutomation,
  insertAutomationTrigger: mocks.insertAutomationTrigger,
}))

vi.mock('@/lib/server/workspace-refs', () => ({
  isWorkspaceProject: mocks.isWorkspaceProject,
}))

vi.mock('@/lib/server/automations', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/server/automations')
  >('@/lib/server/automations')
  return {
    ...actual,
    writeWithScheduleSync: mocks.writeWithScheduleSync,
    installScheduleTrigger: mocks.installScheduleTrigger,
    nextRunFromCron: mocks.nextRunFromCron,
  }
})

describe('createAutomation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.findActiveAgentInWorkspace.mockResolvedValue({ id: 'agent-1' })
    mocks.isWorkspaceProject.mockResolvedValue(true)
    mocks.nextRunFromCron.mockReturnValue(Result.ok(new Date('2026-01-02')))
    mocks.installScheduleTrigger.mockResolvedValue(Result.ok(new Date()))
  })

  it('rejects queue concurrency before any writes', async () => {
    const result = await createAutomation({
      db: {} as never,
      env: {} as never,
      workspaceId: 'ws-1',
      actorId: 'user-1',
      body: {
        title: 'Nightly',
        assignee_agent_id: '00000000-0000-4000-8000-000000000001',
        concurrency_policy: 'queue',
      },
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.code).toBe('unsupported_policy')
    expect(mocks.findActiveAgentInWorkspace).not.toHaveBeenCalled()
    expect(mocks.writeWithScheduleSync).not.toHaveBeenCalled()
  })

  it('rejects missing assignee agent', async () => {
    mocks.findActiveAgentInWorkspace.mockResolvedValue(null)

    const result = await createAutomation({
      db: {} as never,
      env: {} as never,
      workspaceId: 'ws-1',
      actorId: 'user-1',
      body: {
        title: 'Nightly',
        assignee_agent_id: '00000000-0000-4000-8000-000000000001',
      },
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.code).toBe('agent_not_found')
    expect(mocks.writeWithScheduleSync).not.toHaveBeenCalled()
  })

  it('creates automation without trigger', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z')
    const automationRow = {
      id: 'auto-1',
      workspaceId: 'ws-1',
      projectId: null,
      title: 'Nightly',
      description: null,
      assigneeAgentId: 'agent-1',
      priority: 'medium',
      status: 'active',
      concurrencyPolicy: 'skip',
      lastRunAt: null,
      createdBy: 'user-1',
      createdAt: now,
      updatedAt: now,
      systemPrompt: null,
      inputSchema: null,
      contextSources: null,
      outputConfig: null,
      executionConfig: null,
      notificationConfig: null,
      schedulingConfig: null,
      tags: [],
      category: null,
      templateSource: null,
      nextRunAt: null,
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      skipCount: 0,
      avgDurationMs: null,
      updatedBy: null,
      metadata: null,
    }
    mocks.writeWithScheduleSync.mockImplementation(
      async (_db: unknown, write: (tx: unknown) => Promise<unknown>) => {
        mocks.insertAutomation.mockResolvedValue(automationRow)
        return Result.ok(await write({}))
      },
    )

    const result = await createAutomation({
      db: {} as never,
      env: {} as never,
      workspaceId: 'ws-1',
      actorId: 'user-1',
      body: {
        title: 'Nightly',
        assignee_agent_id: '00000000-0000-4000-8000-000000000001',
      },
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.automation.title).toBe('Nightly')
    expect(result.value.trigger).toBeNull()
    expect(mocks.installScheduleTrigger).not.toHaveBeenCalled()
  })
})
