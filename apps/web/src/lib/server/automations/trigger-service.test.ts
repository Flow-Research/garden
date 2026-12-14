import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Result } from 'better-result'
import {
  createAutomationTrigger,
  deleteAutomationTrigger,
  updateAutomationTrigger,
} from './trigger-service'

const mocks = vi.hoisted(() => ({
  insertAutomationTrigger: vi.fn(),
  getAutomationTriggerById: vi.fn(),
  updateAutomationTriggerById: vi.fn(),
  deleteAutomationTriggerById: vi.fn(),
  writeWithScheduleSync: vi.fn(),
  installScheduleTrigger: vi.fn(),
  uninstallScheduleTrigger: vi.fn(),
  nextRunFromCron: vi.fn(),
}))

vi.mock('@/lib/server/queries/automations', () => ({
  insertAutomationTrigger: mocks.insertAutomationTrigger,
  getAutomationTriggerById: mocks.getAutomationTriggerById,
  updateAutomationTriggerById: mocks.updateAutomationTriggerById,
  deleteAutomationTriggerById: mocks.deleteAutomationTriggerById,
  listAutomationTriggersByAutomationId: vi.fn(),
}))

vi.mock('@/lib/server/automations', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/server/automations')
  >('@/lib/server/automations')
  return {
    ...actual,
    writeWithScheduleSync: mocks.writeWithScheduleSync,
    installScheduleTrigger: mocks.installScheduleTrigger,
    uninstallScheduleTrigger: mocks.uninstallScheduleTrigger,
    nextRunFromCron: mocks.nextRunFromCron,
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

const triggerRow = {
  id: 'trig-1',
  automationId: 'auto-1',
  kind: 'schedule' as const,
  enabled: true,
  label: null,
  cronExpression: '0 9 * * *',
  timezone: 'UTC',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
}

describe('createAutomationTrigger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.nextRunFromCron.mockReturnValue(Result.ok(new Date('2026-01-02')))
    mocks.installScheduleTrigger.mockResolvedValue(Result.ok(new Date()))
  })

  it('inserts trigger and installs schedule', async () => {
    mocks.writeWithScheduleSync.mockImplementation(
      async (
        _db: unknown,
        write: (tx: unknown) => Promise<unknown>,
        sync: (value: unknown) => Promise<unknown>,
      ) => {
        mocks.insertAutomationTrigger.mockResolvedValue(triggerRow)
        const written = await write({})
        await sync(written)
        return Result.ok(written)
      },
    )

    const result = await createAutomationTrigger({
      db: {} as never,
      env: {} as never,
      automation,
      body: {
        kind: 'schedule',
        cron_expression: '0 9 * * *',
        timezone: 'UTC',
      },
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.id).toBe('trig-1')
    expect(mocks.installScheduleTrigger).toHaveBeenCalledOnce()
  })
})

describe('updateAutomationTrigger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.nextRunFromCron.mockReturnValue(Result.ok(new Date('2026-01-02')))
  })

  it('returns not found when trigger is missing', async () => {
    mocks.getAutomationTriggerById.mockResolvedValue(null)

    const result = await updateAutomationTrigger({
      db: {} as never,
      env: {} as never,
      automation,
      triggerId: 'missing',
      body: { enabled: false },
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error.code).toBe('automation_not_found')
    expect(result.error.message).toBe('Automation trigger not found')
    expect(mocks.writeWithScheduleSync).not.toHaveBeenCalled()
  })
})

describe('deleteAutomationTrigger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('deletes row then uninstalls schedule', async () => {
    mocks.deleteAutomationTriggerById.mockResolvedValue(triggerRow)
    mocks.uninstallScheduleTrigger.mockResolvedValue(Result.ok())

    const result = await deleteAutomationTrigger({
      db: {} as never,
      env: {} as never,
      automation,
      triggerId: 'trig-1',
    })

    expect(result.isOk()).toBe(true)
    expect(mocks.uninstallScheduleTrigger).toHaveBeenCalledWith({}, 'trig-1')
  })
})
