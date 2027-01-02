import { randomUUID } from 'node:crypto'
import { Result } from 'better-result'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { runFailure } from '@garden/core/runs/failure'
import { failIssueRun } from '@garden/server/issues/run-service'
import { updateRunStatus } from './agent-tools/issue-run-tool-context'
import { IssueRunSubAgent } from './issue-run-sub-agent'

const databaseRef = vi.hoisted(() => ({
  url: '',
  db: undefined as object | undefined,
}))

vi.mock('@garden/db/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@garden/db/runtime')>()
  return {
    ...actual,
    getPooledDb: (connectionString: string) =>
      connectionString === databaseRef.url && databaseRef.db
        ? databaseRef.db
        : actual.getPooledDb(connectionString),
  }
})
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

type IssueRunStatus = typeof schema.issueRun.$inferSelect.status

/** The private turn driver, reached the way the Workflow reaches it. */
type TurnDriver = {
  env: { HYPERDRIVE: { connectionString: string } }
  driveTurn: (
    mode: 'start' | 'resume',
    input: { runId: string; turn: number },
  ) => Promise<Result<{ kind: string }, unknown>>
  loadTurnContext: (runId: string) => Promise<Result<unknown, unknown>>
  prepareRun: () => Promise<Result<void, unknown>>
  activateRun: () => void
  buildTurnPrompt: () => Promise<Result<string, unknown>>
}

describe('a cancelled issue run stays cancelled', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    databaseRef.url = testDb.databaseUrl
    databaseRef.db = testDb.db
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  async function seedRun(status: IssueRunStatus) {
    const workspaceId = randomUUID()
    const userId = randomUUID()
    const agentId = randomUUID()
    const issueId = randomUUID()
    const runId = randomUUID()
    await testDb.db.insert(schema.organization).values({
      id: workspaceId,
      name: 'Cancel guard workspace',
      slug: `cancel-guard-${workspaceId}`,
    })
    await testDb.db.insert(schema.user).values({
      id: userId,
      email: `${userId}@example.com`,
      name: 'Owner',
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: userId,
      name: 'Cancel guard agent',
      hostName: agentId,
    })
    await testDb.db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Cancel guard issue',
      createdBy: userId,
      assigneeType: 'agent',
      assigneeId: agentId,
    })
    const [run] = await testDb.db
      .insert(schema.issueRun)
      .values({
        id: runId,
        workspaceId,
        issueId,
        agentId,
        hostName: agentId,
        status,
        workflowInstanceId: runId,
        startedAt: status === 'queued' ? null : new Date(),
      })
      .returning()
    await testDb.db
      .update(schema.issue)
      .set({ activeRunId: runId })
      .where(eq(schema.issue.id, issueId))
    const [issue] = await testDb.db
      .select()
      .from(schema.issue)
      .where(eq(schema.issue.id, issueId))
    const runState = {
      runId,
      workspaceId,
      issueId,
      agentId,
      agentOwnerUserId: userId,
      hostName: agentId,
    }
    return { run: run!, issue: issue!, runState }
  }

  async function storedStatus(runId: string) {
    const [row] = await testDb.db
      .select({ status: schema.issueRun.status })
      .from(schema.issueRun)
      .where(eq(schema.issueRun.id, runId))
    return row?.status
  }

  async function cancel(runId: string) {
    await testDb.db
      .update(schema.issueRun)
      .set({ status: 'cancelled', finishedAt: new Date() })
      .where(eq(schema.issueRun.id, runId))
  }

  /**
   * Drives one turn with the run state read before `cancelDuringPrepare`
   * runs. `prepareRun` sits between the boundary guards and the status write,
   * so a cancel there is the race the status write must not lose.
   */
  async function driveTurn(input: {
    mode: 'start' | 'resume'
    seeded: Awaited<ReturnType<typeof seedRun>>
    cancelDuringPrepare: boolean
  }) {
    const agent = Object.create(IssueRunSubAgent.prototype) as TurnDriver
    agent.env = { HYPERDRIVE: { connectionString: testDb.databaseUrl } }
    agent.loadTurnContext = async () =>
      Result.ok({
        contextBlock: '',
        issue: input.seeded.issue,
        permissions: {},
        run: input.seeded.run,
        runState: input.seeded.runState,
      })
    agent.prepareRun = async () => {
      if (input.cancelDuringPrepare) await cancel(input.seeded.run.id)
      return Result.ok(undefined)
    }
    agent.activateRun = () => undefined
    const buildTurnPrompt = vi.fn(async () =>
      Result.err('the model turn was reached'),
    )
    agent.buildTurnPrompt = buildTurnPrompt
    const result = await agent.driveTurn(input.mode, {
      runId: input.seeded.run.id,
      turn: 1,
    })
    return { result, turnReached: buildTurnPrompt.mock.calls.length > 0 }
  }

  it('stops a resume when the run is cancelled after its state was loaded', async () => {
    const seeded = await seedRun('waiting_for_input')

    const { result, turnReached } = await driveTurn({
      mode: 'resume',
      seeded,
      cancelDuringPrepare: true,
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'stopped' })
    expect(turnReached).toBe(false)
    expect(await storedStatus(seeded.run.id)).toBe('cancelled')
  })

  it('stops a start when the run is cancelled after its state was loaded', async () => {
    const seeded = await seedRun('queued')

    const { result, turnReached } = await driveTurn({
      mode: 'start',
      seeded,
      cancelDuringPrepare: true,
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'stopped' })
    expect(turnReached).toBe(false)
    expect(await storedStatus(seeded.run.id)).toBe('cancelled')
  })

  it('keeps going when a retried start finds the run already running', async () => {
    const seeded = await seedRun('running')

    const { turnReached } = await driveTurn({
      mode: 'start',
      seeded,
      cancelDuringPrepare: false,
    })

    expect(turnReached).toBe(true)
    expect(await storedStatus(seeded.run.id)).toBe('running')
  })

  it('ignores a late success or failure after the cancel', async () => {
    const seeded = await seedRun('running')
    await cancel(seeded.run.id)

    const succeeded = await updateRunStatus({
      db: testDb.db,
      run: seeded.runState,
      status: 'succeeded',
      finished: true,
      resultJson: { resolution: 'create_work_product' },
    })
    expect(succeeded.isOk() && succeeded.value).toBe(false)
    expect(await storedStatus(seeded.run.id)).toBe('cancelled')

    const failed = await failIssueRun(
      { HYPERDRIVE: { connectionString: testDb.databaseUrl } },
      { runId: seeded.run.id, failure: runFailure('unknown') },
    )
    expect(failed.isOk() && failed.value).toEqual({ closed: false })
    expect(await storedStatus(seeded.run.id)).toBe('cancelled')
  })
})
