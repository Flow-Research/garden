import { randomUUID } from 'node:crypto'
import { brainWriteProposal } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { submitMeetingProposal } from '@garden/agent-runtime/src/meeting-proposal'
import { getDashboardActivitySnapshot } from '@/features/dashboard/dashboard.server'
import { createAppRequestContext } from '@/lib/server/context'
import type { AppEnv } from '@/lib/server/env'
import { bindAppEnv } from '@/lib/server/env'
import { invokeRouteHandler } from '@/test/route-handler'
import { setup, helixUrl } from '@/test/meeting-notes'
import {
  authTestOrigin,
  seedWorkspaceActor,
  workspaceTestEnv,
} from './-agent-recovery-fixture'
import { Route as InboxRoute } from './inbox'
import { Route as UnreadCountRoute } from './inbox/unread-count'

const TEST_DB_HOOK_TIMEOUT_MS = 120_000
const originalFetch = globalThis.fetch
let countHelixRequests = false
let helixRequests = 0
let helixMs = 0

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Inbox Helix request baseline',
  () => {
    let testDb: TestDb
    let env: AppEnv
    let reviewer: Awaited<ReturnType<typeof seedWorkspaceActor>>
    let secondActor: Awaited<ReturnType<typeof seedWorkspaceActor>>
    let source: Awaited<ReturnType<typeof setup>>

    beforeAll(async () => {
      testDb = await startTestDb()
      env = { ...workspaceTestEnv(testDb.databaseUrl), HELIX_URL: helixUrl }
      bindAppEnv(env)
      reviewer = await seedWorkspaceActor(testDb.db, env)
      secondActor = await seedWorkspaceActor(testDb.db, env)
      globalThis.fetch = async (input, init) => {
        const url =
          input instanceof Request
            ? input.url
            : input instanceof URL
              ? input.href
              : input
        if (
          countHelixRequests &&
          typeof url === 'string' &&
          url.startsWith(helixUrl)
        ) {
          helixRequests += 1
          const startedAt = performance.now()
          const response = await originalFetch(input, init)
          helixMs += performance.now() - startedAt
          return response
        }
        return originalFetch(input, init)
      }
      source = await setup(testDb.db, {
        ada: reviewer.userId,
        tunde: secondActor.userId,
      })
      await source.write(reviewer.userId)
      await source.save()
    }, TEST_DB_HOOK_TIMEOUT_MS)

    afterAll(async () => {
      globalThis.fetch = originalFetch
      await testDb?.cleanup()
    }, TEST_DB_HOOK_TIMEOUT_MS)

    async function addDecisionProposal(index: number) {
      const document = await source.document()
      const meeting = await source.meeting()
      if (!document?.revision || !document.canonical || !meeting)
        throw new Error('Expected saved meeting notes and Meeting')
      const id = randomUUID()
      const result = await submitMeetingProposal({
        db: testDb.db,
        brain: source.brain,
        workspaceId: source.workspaceId,
        confidence: 1,
        producer: {
          type: 'extraction',
          extractionId: id,
          proposalKey: `measurement-${index}`,
          reviewerId: reviewer.userId,
        },
        proposal: {
          proposalType: 'decision',
          kind: 'decision',
          claim: `Baseline decision ${index}`,
          sourceMeetingItemId: meeting.id,
          sourceDocumentKey: document.canonical.value,
          sourceDocumentRevision: document.revision,
          supportingPassage: 'Decisions',
          links: { decidedByItemId: null, aboutProjectItemId: null },
        },
      })
      const submission = result.unwrap()
      if (submission.status !== 'created')
        throw new Error('Expected a new decision proposal')
    }

    async function invokeInboxSurface(
      surface: 'list' | 'unread' | 'home',
      operation: () => Promise<unknown>,
    ) {
      helixRequests = 0
      helixMs = 0
      countHelixRequests = true
      await operation()
      countHelixRequests = false
      return `HELIX_MEASURE ${surface} ${proposalCount} requests=${helixRequests} ms=${Math.round(helixMs)}`
    }

    let proposalCount = 0

    async function invoke(surface: 'list' | 'unread' | 'home') {
      const request = new Request(`${authTestOrigin}/api/inbox`, {
        method: 'GET',
        headers: {
          cookie: reviewer.cookie,
          'X-Workspace-ID': source.workspaceId,
          origin: authTestOrigin,
        },
      })
      const context = createAppRequestContext(env, request)
      const operation = async () => {
        if (surface === 'home') {
          await getDashboardActivitySnapshot(context, source.workspaceId)
          return
        }
        const response = await invokeRouteHandler(
          surface === 'list' ? InboxRoute : UnreadCountRoute,
          'GET',
          { context, request },
        )
        expect(response.status).toBe(200)
        const body: unknown = await response.json()
        if (surface === 'list') {
          const serialized = JSON.stringify(body)
          expect(serialized).not.toContain('Baseline decision')
          expect(serialized).not.toContain('Decisions')
          expect(serialized).not.toContain('Planning')
          expect(serialized).not.toContain('source_meeting_title')
          expect(
            (body as Array<{ id: string }>).filter((item) =>
              item.id.startsWith('brain_proposal:'),
            ),
          ).toHaveLength(proposalCount)
        }
      }
      const measurement = await invokeInboxSurface(surface, operation)
      await context.close()
      return measurement
    }

    it('makes no Helix requests for each surface with zero and ten decisions', async () => {
      for (const surface of ['list', 'unread', 'home'] as const) {
        const measurement = await invoke(surface)
        console.log(measurement)
        expect(measurement).toMatch(
          new RegExp(`^HELIX_MEASURE ${surface} 0 requests=0 ms=\\d+$`),
        )
      }

      for (let index = 0; index < 10; index += 1) {
        await addDecisionProposal(index)
        proposalCount += 1
      }

      for (const surface of ['list', 'unread', 'home'] as const) {
        const measurement = await invoke(surface)
        console.log(measurement)
        expect(measurement).toMatch(
          new RegExp(`^HELIX_MEASURE ${surface} 10 requests=0 ms=\\d+$`),
        )
      }

      const proposals = await testDb.db
        .select({ id: brainWriteProposal.id })
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, source.workspaceId))
      expect(proposals).toHaveLength(10)

      env.HELIX_URL = 'http://127.0.0.1:1'
      bindAppEnv(env)
      expect(await invoke('list')).toMatch(
        /^HELIX_MEASURE list 10 requests=0 ms=\d+$/,
      )
      env.HELIX_URL = helixUrl
      bindAppEnv(env)
    })
  },
)
