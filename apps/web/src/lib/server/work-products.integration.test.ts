import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Result } from 'better-result'
import type { GitHubRequest } from '@garden/connectors/github/rest-client'
import type * as GitHubRestClientModule from '@garden/connectors/github/rest-client'
import { githubNativeTools } from '@garden/connectors/github/tools'
import { wakeAgentsForIssueComment } from '@garden/server/issues/server'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type * as DbModule from './db'
import { reviewWorkProduct } from './work-products'

const state = vi.hoisted(() => ({ db: undefined as unknown }))

vi.mock('./db', async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>()
  return { ...actual, getDb: async () => state.db }
})

vi.mock('@garden/server/issues/server', () => ({
  wakeAgentsForIssueComment: vi.fn(),
}))

const githubCalls = vi.hoisted(
  () => [] as Array<{ name: string; input: Record<string, unknown> }>,
)
const githubState = vi.hoisted(() => ({
  failComment: null as null | 'permission_denied' | 'transient' | 'unknown',
  failMessage: null as string | null,
}))

vi.mock('@garden/connectors/github/rest-client', async (importOriginal) => {
  const actual = await importOriginal<typeof GitHubRestClientModule>()
  const { Effect, Layer } = await import('effect')
  const { ConnectorHttpError, ConnectorPermissionError } =
    await import('@garden/connectors/effect/errors')
  return {
    ...actual,
    makeGitHubBaseLayer: () =>
      Layer.succeed(actual.GitHubRestClient, {
        request: (request: GitHubRequest) => {
          githubCalls.push({
            name: request.operation,
            input: {
              body: request.body,
              method: request.method,
              path: request.path,
            },
          })
          if (githubState.failComment === 'permission_denied') {
            return Effect.fail(
              new ConnectorPermissionError({
                connectorId: 'github',
                operation: request.operation,
                message: 'comment failed',
                status: 403,
              }),
            )
          }
          if (githubState.failComment === 'transient') {
            return Effect.fail(
              new ConnectorHttpError({
                connectorId: 'github',
                operation: request.operation,
                message: 'comment failed',
                status: 504,
              }),
            )
          }
          if (githubState.failComment === 'unknown') {
            return Effect.fail(
              new ConnectorHttpError({
                connectorId: 'github',
                operation: request.operation,
                message: githubState.failMessage ?? 'unexpected server error',
                status: 500,
                cause: { echoed: githubState.failMessage },
              }),
            )
          }
          return Effect.succeed({
            id: 7001,
            html_url:
              'https://github.com/Flow-Research/garden/issues/375#issuecomment-7001',
          })
        },
      }),
  }
})

vi.mock('./brain-folders', () => ({
  addBrainFolderFile: vi.fn(),
  getOrCreateApprovedFolder: vi.fn(),
}))

vi.mock('./brain-file-upload', () => ({
  overwriteBrainFile: vi.fn(),
  saveBrainFileUpload: vi.fn(),
}))

function withoutIssueNumber(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return input
  }
  const copy: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'issueNumber') copy[key] = value
  }
  return copy
}

const TEST_DB_HOOK_TIMEOUT_MS = 120_000
const workspaceId = randomUUID()
const actorUserId = randomUUID()
const agentId = randomUUID()
const issueId = randomUUID()
const runId = randomUUID()
const workProductId = randomUUID()
const bindingId = randomUUID()
const commentUrl =
  'https://github.com/Flow-Research/garden/issues/375#issuecomment-7001'

describe('reviewWorkProduct apply (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
    state.db = testDb.db
    await testDb.db
      .insert(schema.organization)
      .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
    await testDb.db.insert(schema.user).values({
      id: actorUserId,
      email: `actor-${actorUserId}@example.test`,
      name: 'Reviewer',
    })
    await testDb.db.insert(schema.agent).values({
      id: agentId,
      workspaceId,
      ownerUserId: actorUserId,
      name: 'Garden',
      hostName: agentId,
    })
    await testDb.db.insert(schema.issue).values({
      id: issueId,
      workspaceId,
      number: 1,
      title: 'Apply a work product',
      status: 'in_progress',
      assigneeType: 'agent',
      assigneeId: agentId,
      createdBy: actorUserId,
    })
    await testDb.db.insert(schema.issueRun).values({
      id: runId,
      workspaceId,
      issueId,
      agentId,
      hostName: agentId,
      status: 'succeeded',
    })
    await testDb.db.insert(schema.issueSourceBinding).values({
      id: bindingId,
      workspaceId,
      issueId,
      connectorId: 'github',
      sourceKind: 'issue',
      externalId: 'Flow-Research/garden#375',
      externalUrl: 'https://github.com/Flow-Research/garden/issues/375',
      displayRef: 'Flow-Research/garden#375',
      metadata: {},
    })
    await testDb.db.insert(schema.githubAppInstallation).values({
      workspaceId,
      installationId: '1',
      accountLogin: 'Flow-Research',
      status: 'connected',
    })
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  beforeEach(async () => {
    githubCalls.length = 0
    githubState.failComment = null
    githubState.failMessage = null
    vi.mocked(wakeAgentsForIssueComment).mockResolvedValue(
      Result.ok(undefined) as never,
    )
    await testDb.db.delete(schema.issueWorkProduct)
    await testDb.db.insert(schema.issueWorkProduct).values({
      id: workProductId,
      workspaceId,
      issueId,
      runId,
      agentId,
      type: 'connector_reply',
      status: 'approved',
      reviewState: 'approved',
      title: 'Reply',
      body: 'Approved reply text.',
      payload: {},
    })
  })

  const apply = () =>
    reviewWorkProduct({
      actorUserId,
      env: {} as never,
      input: { action: 'apply' },
      workProductId,
      workspaceId,
    })

  it('lets exactly one of several concurrent applies write to GitHub', async () => {
    const results = await Promise.all([apply(), apply(), apply(), apply()])

    expect(results.filter((result) => result.isOk())).toHaveLength(1)
    expect(results.filter((result) => result.isErr())).toHaveLength(3)
    expect(githubCalls).toHaveLength(1)
    expect(githubCalls[0]).toMatchObject({
      name: 'github.addIssueComment',
      input: {
        body: { body: 'Approved reply text.' },
        path: '/repos/Flow-Research/garden/issues/375/comments',
      },
    })

    const [row] = await testDb.db
      .select()
      .from(schema.issueWorkProduct)
      .where(eq(schema.issueWorkProduct.id, workProductId))
    expect(row?.status).toBe('applied')
    expect(row?.appliedExternalUrl).toBe(commentUrl)
    expect(row?.appliedAt).not.toBeNull()
  })

  it('returns the claim to approved when the GitHub write fails', async () => {
    githubState.failComment = 'permission_denied'

    const result = await apply()

    expect(result.isErr()).toBe(true)
    const [row] = await testDb.db
      .select()
      .from(schema.issueWorkProduct)
      .where(eq(schema.issueWorkProduct.id, workProductId))
    expect(row?.status).toBe('approved')
    expect(row?.appliedExternalUrl).toBeNull()
    expect(row?.appliedAt).toBeNull()
  })

  it('keeps the claim when the comment write may have landed and the response was lost', async () => {
    githubState.failComment = 'transient'

    const result = await apply()

    expect(result.isErr()).toBe(true)
    const [row] = await testDb.db
      .select()
      .from(schema.issueWorkProduct)
      .where(eq(schema.issueWorkProduct.id, workProductId))
    expect(row?.status).toBe('applying')
    expect(row?.appliedExternalUrl).toBeNull()
    expect(row?.appliedAt).toBeNull()
  })

  it('refuses to apply after a reviewer requests changes', async () => {
    const changed = await reviewWorkProduct({
      actorUserId,
      env: { HYPERDRIVE: { connectionString: 'postgres://test' } } as never,
      input: { action: 'request_changes', comment: 'Needs a clearer summary.' },
      workProductId,
      workspaceId,
    })
    expect(changed.isOk()).toBe(true)

    const result = await apply()

    expect(result.isErr()).toBe(true)
    expect(githubCalls).toHaveLength(0)
    const [row] = await testDb.db
      .select()
      .from(schema.issueWorkProduct)
      .where(eq(schema.issueWorkProduct.id, workProductId))
    expect(row?.status).toBe('approved')
    expect(row?.reviewState).toBe('changes_requested')
    expect(row?.appliedExternalUrl).toBeNull()
  })

  it('refuses to apply when the linked run is missing', async () => {
    await testDb.db
      .update(schema.issueWorkProduct)
      .set({ runId: null })
      .where(eq(schema.issueWorkProduct.id, workProductId))

    const result = await apply()

    expect(result.isErr()).toBe(true)
    expect(githubCalls).toHaveLength(0)
    const [row] = await testDb.db
      .select()
      .from(schema.issueWorkProduct)
      .where(eq(schema.issueWorkProduct.id, workProductId))
    expect(row?.status).toBe('approved')
    expect(row?.appliedExternalUrl).toBeNull()
  })

  it('releases the claim and keeps work product text out of error logs when tool input fails to decode', async () => {
    const marker = 'PRIVATE WORK PRODUCT BODY MARKER 68372'
    await testDb.db
      .update(schema.issueWorkProduct)
      .set({ body: marker })
      .where(eq(schema.issueWorkProduct.id, workProductId))
    const tool = githubNativeTools.find(
      (candidate) => candidate.name === 'add_issue_comment',
    )
    if (!tool) throw new Error('missing add_issue_comment tool')
    const originalExecute = tool.execute
    const executeSpy = vi
      .spyOn(tool, 'execute')
      .mockImplementation((input) => originalExecute(withoutIssueNumber(input)))
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)

    try {
      const result = await apply()

      expect(result.isErr()).toBe(true)
      if (result.isErr() && 'code' in result.error) {
        expect(result.error.code).toBe('validation_failed')
      }
      expect(githubCalls).toHaveLength(0)
      const [row] = await testDb.db
        .select()
        .from(schema.issueWorkProduct)
        .where(eq(schema.issueWorkProduct.id, workProductId))
      expect(row?.status).toBe('approved')
      expect(row?.appliedExternalUrl).toBeNull()
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(marker)
    } finally {
      executeSpy.mockRestore()
      consoleError.mockRestore()
    }
  })

  it('keeps the claim but logs only safe fields when the write outcome is unknown', async () => {
    const marker = 'PRIVATE WORK PRODUCT BODY MARKER 68372'
    githubState.failComment = 'unknown'
    githubState.failMessage = marker
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined)

    try {
      const result = await apply()

      expect(result.isErr()).toBe(true)
      expect(githubCalls).toHaveLength(1)
      const [row] = await testDb.db
        .select()
        .from(schema.issueWorkProduct)
        .where(eq(schema.issueWorkProduct.id, workProductId))
      expect(row?.status).toBe('applying')
      const logged = JSON.stringify(consoleError.mock.calls)
      expect(logged).toContain('work product apply claim kept after a write')
      expect(logged).not.toContain(marker)
      expect(logged).toContain('"operation":"apply"')
      expect(logged).toContain('"kind":"unknown"')
    } finally {
      consoleError.mockRestore()
    }
  })
})
