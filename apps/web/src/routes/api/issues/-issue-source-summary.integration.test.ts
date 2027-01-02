import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Route as IssuesRoute } from '../issues'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedWorkspace,
} from '../teams/-fixtures'
import { Route as IssueRoute } from './$id'
import { Route as IssueSearchRoute } from './search'

vi.mock('@/lib/server/env', () => ({
  appEnv: { HYPERDRIVE: { connectionString: '' } },
}))

type IssueBody = { id: string; source_summary: unknown }
type Binding = Pick<
  typeof schema.issueSourceBinding.$inferInsert,
  'id' | 'connectorId' | 'sourceKind' | 'externalUrl' | 'updatedAt'
>

const older = new Date('2026-01-01T00:00:00.000Z')
const newer = new Date('2026-01-02T00:00:00.000Z')
const github = {
  connectorId: 'github',
  sourceKind: 'issue',
  externalUrl: 'https://github.com/o/r/issues/1',
} as const
const slack = {
  connectorId: 'slack',
  sourceKind: 'thread',
  externalUrl: 'https://example.slack.com/archives/C1/p1',
} as const

function summaryOf(source: typeof github | typeof slack) {
  return {
    connector_id: source.connectorId,
    display_ref: source.externalUrl,
    external_url: source.externalUrl,
  }
}

describe('issue source_summary (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  /** Reads one issue from every route that returns it. */
  async function readEverywhere(bindings: Binding[]) {
    const { workspaceId, ownerId } = await seedWorkspace(testDb)
    const issueId = await seedTeamIssue(testDb, {
      workspaceId,
      teamId: null,
      number: 1,
      createdBy: ownerId,
    })
    // A second issue with its own source catches one leaking into another.
    const otherIssueId = await seedTeamIssue(testDb, {
      workspaceId,
      teamId: null,
      number: 2,
      createdBy: ownerId,
    })
    await testDb.db.insert(schema.issueSourceBinding).values([
      ...bindings.map((binding) => ({
        ...binding,
        workspaceId,
        issueId,
        externalId: randomUUID(),
        displayRef: binding.externalUrl,
      })),
      {
        id: randomUUID(),
        workspaceId,
        issueId: otherIssueId,
        connectorId: 'gmail' as const,
        sourceKind: 'thread' as const,
        externalId: randomUUID(),
      },
    ])

    const call = async (
      route: unknown,
      url: string,
      method = 'GET',
      body?: unknown,
    ) => {
      const request = jsonRequest(
        `https://garden.test${url}`,
        workspaceId,
        method,
        body,
      )
      const response = await handlerFor(
        route,
        method,
      )(
        invocation(
          makeContext({ testDb, userId: ownerId, role: 'owner', request }),
          request,
          { id: issueId },
          new URL(request.url).pathname,
        ),
      )
      expect(response.status).toBe(200)
      return await response.json()
    }
    const fromPage = (page: unknown) => {
      const { issues } = page as { issues: IssueBody[] }
      expect(issues).toHaveLength(2)
      return issues.find((issue) => issue.id === issueId)?.source_summary
    }

    return {
      list: fromPage(await call(IssuesRoute, '/api/issues')),
      search: fromPage(
        await call(IssueSearchRoute, '/api/issues/search?q=issue'),
      ),
      detail: ((await call(IssueRoute, `/api/issues/${issueId}`)) as IssueBody)
        .source_summary,
      update: (
        (await call(IssueRoute, `/api/issues/${issueId}`, 'PUT', {
          title: 'Team issue renamed',
        })) as IssueBody
      ).source_summary,
    }
  }

  function everywhere(summary: unknown) {
    return { list: summary, search: summary, detail: summary, update: summary }
  }

  it('returns the connector and link of the source', async () => {
    expect(
      await readEverywhere([{ id: randomUUID(), ...github, updatedAt: older }]),
    ).toEqual(everywhere(summaryOf(github)))
  })

  it('returns null for an issue without a source', async () => {
    expect(await readEverywhere([])).toEqual(everywhere(null))
  })

  it('takes every field from the most recently updated source', async () => {
    expect(
      await readEverywhere([
        { id: randomUUID(), ...slack, updatedAt: newer },
        { id: randomUUID(), ...github, updatedAt: older },
      ]),
    ).toEqual(everywhere(summaryOf(slack)))
  })

  it('picks the same source everywhere when two were updated together', async () => {
    const [lowId, highId] = [randomUUID(), randomUUID()].sort()
    expect(
      await readEverywhere([
        { id: highId!, ...github, updatedAt: newer },
        { id: lowId!, ...slack, updatedAt: newer },
      ]),
    ).toEqual(everywhere(summaryOf(github)))
  })
})
