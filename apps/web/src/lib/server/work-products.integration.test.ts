import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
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
  failComment: null as null | 'permission_denied' | 'transient',
}))

vi.mock('@garden/connectors/github/rest-client', async () => {
  const { Layer } = await import('effect')
  return { makeGitHubBaseLayer: () => Layer.empty }
})

vi.mock('./brain-folders', () => ({
  addBrainFolderFile: vi.fn(),
  getOrCreateApprovedFolder: vi.fn(),
}))

vi.mock('./brain-file-upload', () => ({
  overwriteBrainFile: vi.fn(),
  saveBrainFileUpload: vi.fn(),
}))

vi.mock('@garden/connectors/github/tools', async () => {
  const { Effect } = await import('effect')
  return {
    githubNativeTools: [
      {
        name: 'add_issue_comment',
        execute: (input: Record<string, unknown>) => {
          githubCalls.push({ name: 'add_issue_comment', input })
          if (githubState.failComment) {
            return Effect.fail({
              kind: githubState.failComment,
              message: 'comment failed',
            })
          }
          return Effect.succeed({
            id: 7001,
            html_url:
              'https://github.com/Flow-Research/garden/issues/375#issuecomment-7001',
          })
        },
      },
    ],
  }
})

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
})
