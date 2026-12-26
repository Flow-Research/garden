import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type * as runtimeDb from '@garden/db/runtime'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { AutomationRunSubAgent } from './automation-run-sub-agent'

let testDb: TestDb

vi.mock('@garden/db/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof runtimeDb>()),
  getPooledDb: () => testDb.db,
}))
vi.mock('cloudflare:workers', () => ({ WorkflowEntrypoint: class {} }))
vi.mock('@cloudflare/think', () => ({
  Think: class {},
  defaultContextOverflowClassifier: () => false,
}))
vi.mock('@cloudflare/think/tools/execute', () => ({}))
vi.mock('@cloudflare/computer', () => ({ Workspace: class {} }))
vi.mock('@cloudflare/computer/tools/ai-sdk', () => ({
  createAITools: () => ({}),
}))
vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }))
vi.mock('agents', () => ({
  Agent: class {},
  getAgentByName: vi.fn(),
  routeAgentRequest: vi.fn(),
  callable: () => () => undefined,
}))
vi.mock('agents/mcp', () => ({ McpAgent: class {} }))
vi.mock('agents/mcp/client', () => ({}))
vi.mock('agents/skills', () => ({}))
vi.mock('agents/workflows', () => ({ AgentWorkflow: class {} }))
vi.mock('agents/browser/ai', () => ({}))
vi.mock('agents/sessions', () => ({ createCompactFunction: () => () => ({}) }))
vi.mock('agents/context', () => ({ ContextBlocks: class {} }))

describe('automation run trace persistence', () => {
  const workspaceId = randomUUID()
  const ownerId = randomUUID()
  const agentId = randomUUID()
  const automationId = randomUUID()

  beforeAll(async () => {
    testDb = await startTestDb()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Trace tests',
      slug: `trace-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: ownerId,
      name: 'Trace owner',
      email: `${ownerId}@example.com`,
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: ownerId,
      name: 'Trace agent',
      hostName: agentId,
      permissions: { full_access: true },
    })
    await testDb.db.insert(schema.automation).values({
      id: automationId,
      workspaceId,
      title: 'Trace automation',
      assigneeAgentId: agentId,
      createdBy: ownerId,
    })
  })

  afterAll(async () => await testDb?.cleanup())

  async function createRun(resultJson: Record<string, unknown> | null = null) {
    const id = randomUUID()
    await testDb.db.insert(schema.automationRun).values({
      id,
      workspaceId,
      automationId,
      source: 'manual',
      status: 'running',
      agentId,
      hostName: agentId,
      resultJson,
    })
    const facet = Object.create(AutomationRunSubAgent.prototype)
    Object.assign(facet, {
      currentRunId: id,
      currentLogContext: null,
      aiObservation: { afterToolCall: vi.fn(), captureProduct: vi.fn() },
      ensureBrainOutputAuthority: async () => Result.ok(),
      getDb: () => testDb.db,
    })
    const onTurnStarted: (runId: string) => Promise<void> = Reflect.get(
      facet,
      'onTurnStarted',
    ).bind(facet)
    const finishTool: (ctx: unknown) => Promise<void> = Reflect.get(
      facet,
      'afterToolCall',
    ).bind(facet)
    const finishCompleted: (
      runId: string,
      completion: {
        output: string
        data: unknown
        source: 'assistant' | 'complete_automation'
      },
    ) => Promise<unknown> = Reflect.get(facet, 'finishCompleted').bind(facet)
    return {
      id,
      start: () => onTurnStarted(id),
      finishTool,
      finishCompleted,
    }
  }

  async function readRun(id: string) {
    return (
      await testDb.db
        .select()
        .from(schema.automationRun)
        .where(eq(schema.automationRun.id, id))
    )[0]!
  }

  it.each([null, {}])(
    'saves a turn_started event from %s',
    async (resultJson) => {
      const run = await createRun(resultJson)
      await run.start()
      const saved = (await readRun(run.id)).resultJson as {
        observability: {
          trace: { kind: string; ts: string }[]
          traceUpdatedAt: string
        }
      }
      expect(saved.observability.trace).toHaveLength(1)
      expect(saved.observability.trace[0]).toMatchObject({
        kind: 'turn_started',
      })
      expect(saved.observability.traceUpdatedAt).toBe(
        saved.observability.trace[0]?.ts,
      )
    },
  )

  it('appends while keeping top-level and observability siblings', async () => {
    const run = await createRun({
      keepTop: { value: true },
      observability: { keepNested: 'yes', trace: [{ kind: 'old' }] },
    })
    await run.start()
    const saved = (await readRun(run.id)).resultJson as {
      keepTop: unknown
      observability: { keepNested: string; trace: { kind: string }[] }
    }
    expect(saved.keepTop).toEqual({ value: true })
    expect(saved.observability.keepNested).toBe('yes')
    expect(saved.observability.trace.map(({ kind }) => kind)).toEqual([
      'old',
      'turn_started',
    ])
  })

  it('saves every concurrent turn_started event', async () => {
    const run = await createRun()
    await Promise.all(Array.from({ length: 8 }, () => run.start()))
    const saved = (await readRun(run.id)).resultJson as {
      observability: { trace: { kind: string }[] }
    }
    expect(saved.observability.trace).toHaveLength(8)
  })

  it('saves the type of a tool error, not its message or the tool input', async () => {
    const run = await createRun()
    const marker = 'PRIVATE_TOOL_INPUT'
    await run.finishTool({
      toolName: 'brain_search',
      toolCallId: 'call-1',
      stepNumber: 1,
      durationMs: 5,
      input: { query: marker },
      success: false,
      error: new TypeError(marker, { cause: new Error(marker) }),
    })
    const { resultJson } = await readRun(run.id)
    expect(resultJson).toMatchObject({
      observability: {
        trace: [{ kind: 'tool_finished', ok: false, error: 'TypeError' }],
      },
    })
    expect(JSON.stringify(resultJson)).not.toContain(marker)
  })

  it('saves result size without saving tool result content', async () => {
    const run = await createRun()
    const marker = 'PRIVATE_TOOL_RESULT'
    await run.finishTool({
      toolName: 'github.search_issues',
      toolCallId: 'call-size',
      stepNumber: 1,
      durationMs: 5,
      input: { query: 'public input' },
      success: true,
      output: { content: marker },
    })
    const { resultJson } = await readRun(run.id)
    expect(resultJson).toMatchObject({
      observability: {
        trace: [
          {
            kind: 'tool_finished',
            ok: true,
            resultChars: JSON.stringify({ content: marker }).length,
          },
        ],
      },
    })
    expect(JSON.stringify(resultJson)).not.toContain(marker)
  })

  it('does not update a terminal run', async () => {
    const run = await createRun({ original: true })
    await testDb.db
      .update(schema.automationRun)
      .set({ status: 'failed' })
      .where(eq(schema.automationRun.id, run.id))
    await run.start()
    expect((await readRun(run.id)).resultJson).toEqual({ original: true })
  })

  it('saves completed status with a last run_completed trace entry', async () => {
    const run = await createRun()
    const result = await run.finishCompleted(run.id, {
      output: 'Finished result',
      data: { answer: 42 },
      source: 'assistant',
    })

    expect(result).toEqual(Result.ok())
    const saved = (await readRun(run.id)).resultJson as {
      observability: { trace: { kind: string }[] }
    }
    expect((await readRun(run.id)).status).toBe('completed')
    expect(saved.observability.trace.at(-1)).toMatchObject({
      kind: 'run_completed',
    })
  })

  it('does not append a completion trace to a failed run', async () => {
    const run = await createRun({ original: true })
    await testDb.db
      .update(schema.automationRun)
      .set({ status: 'failed' })
      .where(eq(schema.automationRun.id, run.id))
    const before = await readRun(run.id)

    const result = await run.finishCompleted(run.id, {
      output: 'Late result',
      data: {},
      source: 'assistant',
    })

    expect(result).toEqual(Result.ok())
    expect(await readRun(run.id)).toEqual(before)
  })
})
