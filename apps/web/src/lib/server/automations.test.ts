import { describe, expect, it } from 'vitest'
import { schema } from '@/lib/server/db'
import { toAutomationRun } from './automations'

function automationRun(
  failureReason: string | null,
  usageJson: unknown = null,
) {
  const row = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    automationId: 'automation-1',
    triggerId: null,
    source: 'manual',
    status: 'failed',
    agentId: 'agent-1',
    hostName: 'test',
    workflowInstanceId: null,
    cancelRequestedAt: null,
    contextSnapshot: null,
    resultJson: null,
    usageJson,
    error: failureReason,
    startedAt: null,
    triggeredAt: new Date('2026-01-01T00:00:00Z'),
    completedAt: null,
    failureReason,
    triggerPayload: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  } satisfies typeof schema.automationRun.$inferSelect

  return toAutomationRun(row)
}

describe('toAutomationRun', () => {
  it('parses registered failure codes into public failures', () => {
    expect(automationRun('no_output').failure).toEqual({ cause: 'no_output' })
  })

  it('does not parse legacy text as a public failure', () => {
    const run = automationRun('legacy failure text')
    expect(run.failure).toBeNull()
    expect(run.failure_reason).toBe('legacy failure text')
  })

  it('reads tokens and steps from saved usage', () => {
    const run = automationRun(null, {
      input_tokens: 10,
      output_tokens: 5,
      cached_input_tokens: 0,
      total_tokens: 15,
      model: 'm',
      model_provider: 'p',
      step_count: 2,
      recorded_at_ms: 0,
    })
    expect([run.total_tokens, run.step_count]).toEqual([15, 2])
  })

  it('leaves tokens and steps empty when usage is missing or malformed', () => {
    expect(automationRun(null).total_tokens).toBeNull()
    const run = automationRun(null, { total_tokens: 'lots' })
    expect([run.total_tokens, run.step_count]).toEqual([null, null])
  })
})
