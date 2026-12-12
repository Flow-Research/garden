import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Result } from 'better-result'
import { archiveAutomation, updateAutomation } from './update-service'

const mocks = vi.hoisted(() => ({
  findActiveAgentInWorkspace: vi.fn(),
  isWorkspaceProject: vi.fn(),
  updateAutomationById: vi.fn(),
  archiveAutomationById: vi.fn(),
  writeWithScheduleSync: vi.fn(),
  syncAutomationSchedules: vi.fn(),
  uninstallAutomationSchedules: vi.fn(),
}))

vi.mock('@/lib/server/queries/automations', () => ({
  findActiveAgentInWorkspace: mocks.findActiveAgentInWorkspace,
  updateAutomationById: mocks.updateAutomationById,
  archiveAutomationById: mocks.archiveAutomationById,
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
    syncAutomationSchedules: mocks.syncAutomationSchedules,
    uninstallAutomationSchedules: mocks.uninstallAutomationSchedules,
  }
})

const automation = {
  id: 'auto-1',
  workspaceId: 'ws-1',
  projectId: null,
  title: 'Nightly',
  description: null,
  assigneeAgentId: 'agent-1',
  priority: 'medium' as const,
  status: 'active' as const,
  concurrencyPolicy: 'skip',
  lastRunAt: null,
  createdBy: 'user-1',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  systemPrompt: null,
  inputSchema: null,
  contextSources: null,
  outputConfig: null,
  executionConfig: null,
  notificationConfig: null,
  schedulingConfig: null,
  tags: [] as string[],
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

describe('updateAutomation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.findActiveAgentInWorkspace.mockResolvedValue({ id: 'agent-1' })
    mocks.isWorkspaceProject.mockResolvedValue(true)
  })

  it('rejects empty patch bodies', async () => {
    const result = await updateAutomation({
      db: {} as never,
      env: {} as never,
      automation,
      actorId: 'user-1',
      body: {},
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.message).toBe('No valid automation changes submitted')
    expect(mocks.writeWithScheduleSync).not.toHaveBeenCalled()
  })

  it('rejects queue concurrency', async () => {
    const result = await updateAutomation({
      db: {} as never,
      env: {} as never,
      automation,
      actorId: 'user-1',
      body: { concurrency_policy: 'queue' },
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.code).toBe('unsupported_policy')
  })
})

describe('archiveAutomation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('archives and uninstalls schedules', async () => {
    const archived = { ...automation, status: 'archived' as const }
    mocks.writeWithScheduleSync.mockImplementation(
      async (
        _db: unknown,
        write: (tx: unknown) => Promise<unknown>,
        sync: (value: unknown) => Promise<unknown>,
      ) => {
        mocks.archiveAutomationById.mockResolvedValue(archived)
        const written = await write({})
        await sync(written)
        return Result.ok(written)
      },
    )
    mocks.uninstallAutomationSchedules.mockResolvedValue(Result.ok())

    const result = await archiveAutomation({
      db: {} as never,
      env: {} as never,
      automation,
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.status).toBe('archived')
    expect(mocks.uninstallAutomationSchedules).toHaveBeenCalledWith(
      {},
      'auto-1',
    )
  })
})
