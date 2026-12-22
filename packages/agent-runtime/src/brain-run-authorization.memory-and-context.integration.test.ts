import { describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { and, eq } from 'drizzle-orm'
import {
  registerBrainRunHooks,
  agentId,
  allowedMarker,
  assertOrgInjection,
  database,
  deniedMarkers,
  foreignWorkspaceId,
  harness,
  initiatorId,
  issueId,
  joinOwnerToTeam,
  modelRequests,
  ownerId,
  runId,
  scenario,
  seedAutomation,
  seedIssue,
  seededIds,
  teamId,
  teamMarker,
  workspaceId,
} from '../fixtures/brain-run-suite'

/** Uses real services only when explicitly selected; the required QA command enables this suite. */
describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'shared issue-run Brain authorization — real Worker/storage',
  () => {
    registerBrainRunHooks()

    it('keeps a left Team out of the next automation run', async () => {
      await joinOwnerToTeam(teamId)
      scenario.grantScenario = { kind: 'automation', read: true }
      const runAutomation = async () => {
        const input = await seedAutomation()
        const start = modelRequests.length
        expect(
          (
            await harness!.fetch('/automation-start', {
              method: 'POST',
              body: JSON.stringify(input),
            })
          ).status,
        ).toBe(200)
        await expect
          .poll(
            async () =>
              (
                await database!.db
                  .select({ status: schema.automationRun.status })
                  .from(schema.automationRun)
                  .where(eq(schema.automationRun.id, input.runId))
              )[0]?.status,
            { timeout: 60_000 },
          )
          .toBe('completed')
        return JSON.stringify(modelRequests.slice(start))
      }
      expect(await runAutomation()).toContain(teamMarker)
      await database!.db
        .delete(schema.teamMember)
        .where(eq(schema.teamMember.userId, ownerId))
      const next = await runAutomation()
      expect(next).toContain(allowedMarker)
      expect(next).not.toContain(teamMarker)
    }, 90_000)

    it('keeps owner/initiator private, foreign and team memory out of a real shared work product', async () => {
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify({ agentId, issueId, runId }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, runId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toMatch(/^(succeeded|failed|cancelled|blocked)$/)
      const [run] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, runId))
      expect(run?.status, run?.error ?? 'Run did not succeed').toBe('succeeded')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
        .toMatch(
          new RegExp(`agent_do\\.brain_write_back\\.completed[^\n]*${runId}`),
        )
      const products = await database!.db
        .select()
        .from(schema.issueWorkProduct)
        .where(eq(schema.issueWorkProduct.runId, runId))
      expect(products).toHaveLength(1)
      expect(products[0]!.body).toContain(allowedMarker)
      expect(modelRequests.length).toBeGreaterThanOrEqual(2)
      expect(
        modelRequests[0]!.messages.some((message) => message.role === 'tool'),
      ).toBe(false)
      assertOrgInjection(modelRequests[0]!, [allowedMarker])
      const proposals = await database!.db
        .select()
        .from(schema.brainWriteProposal)
        .where(
          eq(
            schema.brainWriteProposal.runId,
            `brain-write-back:issue:${runId}`,
          ),
        )
      expect(proposals).toHaveLength(1)
      expect(proposals[0]!.claim).toContain(allowedMarker)
      for (const marker of deniedMarkers) {
        expect(
          JSON.stringify(modelRequests).includes(marker),
          `model request disclosed ${marker}`,
        ).toBe(false)
        expect(products[0]!.body).not.toContain(marker)
        expect(proposals[0]!.claim).not.toContain(marker)
      }
      const neighborhoods = modelRequests
        .flatMap((request) => request.messages)
        .filter(
          (message) =>
            message.role === 'tool' && typeof message.content === 'string',
        )
        .map(
          (message) =>
            JSON.parse(message.content as string) as {
              items?: Array<{ id: string }>
            },
        )
        .filter((result) => result.items !== undefined)
      expect(
        neighborhoods.some((result) =>
          result.items!.some((item) => item.id === seededIds[0]),
        ),
      ).toBe(true)
      expect(
        modelRequests
          .flatMap((request) => request.messages)
          .some((message) => {
            if (message.role !== 'tool' || typeof message.content !== 'string')
              return false
            const result = JSON.parse(message.content) as {
              ok: boolean
              error?: string
            }
            return !result.ok && result.error === 'brain_neighborhood_failed'
          }),
        'direct private neighborhood must return the unavailable result',
      ).toBe(true)
      for (const result of neighborhoods)
        expect(result.items!.map((item) => item.id)).not.toContain(seededIds[1])
      const comments = await database!.db
        .select()
        .from(schema.issueComment)
        .where(eq(schema.issueComment.issueId, issueId))
      expect(comments).toHaveLength(1)
      expect(comments[0]!.body).toContain(allowedMarker)
      expect(comments[0]!.authorId).toBe(agentId)
      const snapshot = await harness!.fetch('/snapshot', {
        method: 'POST',
        body: JSON.stringify({ workspaceId }),
      })
      expect(snapshot.status, await snapshot.clone().text()).toBe(200)
      const hits = (await snapshot.json()) as Array<{
        item: {
          body: string
          scope: { kind: string }
          origin: { actor: { agentId: string; runId: string } }
        }
      }>
      const written = hits.filter(
        (hit) =>
          hit.item.origin.actor.runId === `brain-write-back:issue:${runId}`,
      )
      expect(written).toHaveLength(1)
      expect(written[0]!.item.scope.kind).toBe('org')
      expect(written[0]!.item.origin.actor.agentId).toBe(agentId)
      expect(written[0]!.item.body).toContain(allowedMarker)
      for (const marker of deniedMarkers) {
        expect(comments[0]!.body).not.toContain(marker)
        expect(written[0]!.item.body).not.toContain(marker)
      }
      const productEvidence = JSON.parse(products[0]!.body!) as {
        itemIds: string[]
      }
      const proposalEvidence = JSON.parse(proposals[0]!.claim) as {
        itemIds: string[]
      }
      expect(productEvidence.itemIds).toContain(seededIds[0])
      expect(proposalEvidence.itemIds).toContain(seededIds[0])
      for (const id of seededIds.slice(1)) {
        expect(productEvidence.itemIds).not.toContain(id)
        expect(proposalEvidence.itemIds).not.toContain(id)
      }
    }, 90_000)

    it('retains owner-private retrieval in a real private chat', async () => {
      scenario.modelMode = 'chat'
      const start = modelRequests.length
      const threadId = crypto.randomUUID()
      await database!.db.insert(schema.chatThread).values({
        id: threadId,
        runtimeKey: threadId,
        workspaceId,
        ownerUserId: ownerId,
        agentId,
        title: 'G06 private control',
      })
      const response = await harness!.fetch('/chat', {
        method: 'POST',
        body: JSON.stringify({ agentId, threadId }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      const outcome = (await response.json()) as {
        result: { status: string }
        messages: unknown[]
      }
      expect(outcome.result.status).toBe('completed')
      const observed = JSON.stringify(modelRequests.slice(start))
      expect(observed).toContain(allowedMarker)
      expect(observed).toContain(deniedMarkers[0])
      expect(JSON.stringify(outcome.messages)).toContain(deniedMarkers[0])
      for (const marker of deniedMarkers.slice(1))
        expect(observed).not.toContain(marker)
      const neighborhood = await harness!.fetch('/brain-tool', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          agentId,
          runId,
          userId: ownerId,
          shared: false,
          name: 'brain_neighborhood',
          args: { itemId: seededIds[1] },
        }),
      })
      expect(neighborhood.status, await neighborhood.clone().text()).toBe(200)
      expect(await neighborhood.text()).toContain(deniedMarkers[0])
      const automationOrigin = await seedAutomation()
      const writebackStart = modelRequests.length
      const writeback = await harness!.fetch('/writeback', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          agentId,
          runId: automationOrigin.runId,
          ownerUserId: ownerId,
        }),
      })
      expect(writeback.status, await writeback.clone().text()).toBe(200)
      expect(await writeback.json()).toEqual({ status: 'completed' })
      const writebackRequests = JSON.stringify(
        modelRequests.slice(writebackStart),
      )
      expect(writebackRequests).toContain(allowedMarker)
      expect(writebackRequests).toContain(deniedMarkers[0])
      for (const marker of deniedMarkers.slice(1))
        expect(writebackRequests).not.toContain(marker)
      scenario.modelMode = 'issue'
    }, 90_000)

    it('starts a fresh agent context for an unproven legacy issue transcript and retains the old history', async () => {
      const input = await seedIssue('G06 legacy transcript')
      const seed = await harness!.fetch('/history', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(seed.status, await seed.clone().text()).toBe(200)
      expect(await seed.text()).toContain('G06_LEGACY_PRIVATE_TRANSCRIPT')
      const start = modelRequests.length
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, input.runId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toMatch(/^(succeeded|failed|cancelled|blocked)$/)
      const [run] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, input.runId))
      expect(run?.status, run?.error ?? 'run did not succeed').toBe('succeeded')
      const [context] = await database!.db
        .select({ generation: schema.issueAgentContext.generation })
        .from(schema.issueAgentContext)
        .where(
          and(
            eq(schema.issueAgentContext.issueId, input.issueId),
            eq(schema.issueAgentContext.agentId, input.agentId),
          ),
        )
      expect(context?.generation).toBe(1)
      const resets = await database!.db
        .select()
        .from(schema.issueRunEvent)
        .where(eq(schema.issueRunEvent.runId, input.runId))
      expect(
        resets.filter((event) => event.eventType === 'issue_run:context_reset'),
      ).toHaveLength(1)
      const fresh = JSON.stringify(modelRequests.slice(start))
      expect(modelRequests.slice(start).length).toBeGreaterThan(0)
      expect(fresh).not.toContain('G06_LEGACY_PRIVATE_TRANSCRIPT')
      const retained = await harness!.fetch('/history-read', {
        method: 'POST',
        body: JSON.stringify({ ...input, facetName: input.issueId }),
      })
      expect(await retained.text()).toContain('G06_LEGACY_PRIVATE_TRANSCRIPT')
    }, 90_000)

    it('validates a delayed issue write-back against the context generation that produced its summary', async () => {
      const input = await seedIssue('G06 write-back origin generation')
      const seed = await harness!.fetch('/history', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(seed.status, await seed.clone().text()).toBe(200)
      await database!.db.insert(schema.issueAgentContext).values({
        issueId: input.issueId,
        agentId: input.agentId,
        generation: 1,
      })
      const response = await harness!.fetch('/writeback-origin', {
        method: 'POST',
        body: JSON.stringify({
          ...input,
          claimedAgentId: agentId,
          runKind: 'issue',
          originObjectId: input.issueId,
          originGeneration: 0,
          workspaceId,
          ownerUserId: ownerId,
        }),
      })
      expect(
        await response.json(),
        'generation 0 produced the summary and cannot verify its history',
      ).toMatchObject({ ok: false })
      expect(
        await database!.db.select().from(schema.brainWriteProposal),
      ).toHaveLength(0)
    }, 90_000)

    it('fails with the specific reason when the fresh agent context is also unverified', async () => {
      const input = await seedIssue('G06 legacy transcript twice')
      for (const facetName of [input.issueId, `${input.issueId}:ctx1`]) {
        const seed = await harness!.fetch('/history', {
          method: 'POST',
          body: JSON.stringify({ ...input, facetName }),
        })
        expect(seed.status, await seed.clone().text()).toBe(200)
      }
      const start = modelRequests.length
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, input.runId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toMatch(/^(succeeded|failed|cancelled|blocked)$/)
      const [run] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, input.runId))
      expect(run?.status).toBe('failed')
      expect(run?.error).toBe(
        'Issue transcript has an unverified Brain audience. Retained history cannot be resumed.',
      )
      const [context] = await database!.db
        .select({ generation: schema.issueAgentContext.generation })
        .from(schema.issueAgentContext)
        .where(
          and(
            eq(schema.issueAgentContext.issueId, input.issueId),
            eq(schema.issueAgentContext.agentId, input.agentId),
          ),
        )
      expect(context?.generation, 'one fresh context per run, no loop').toBe(1)
      const events = await database!.db
        .select()
        .from(schema.issueRunEvent)
        .where(eq(schema.issueRunEvent.runId, input.runId))
      expect(
        events.filter((event) => event.eventType === 'issue_run:context_reset'),
      ).toHaveLength(1)
      const outward = JSON.stringify({ run, events, logs: harness!.getLogs() })
      expect(outward).not.toContain('G06_LEGACY_PRIVATE_TRANSCRIPT')
      expect(modelRequests.slice(start)).toHaveLength(0)
    }, 90_000)

    it('preserves org-only retrieval through a real Workflow wait/resume and a later run on the same issue facet', async () => {
      scenario.modelMode = 'pause'
      const input = await seedIssue('G06 clean resume')
      const start = modelRequests.length
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, input.runId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toBe('waiting_for_input')
      // Local Workflows reports running while waitForEvent is pending. The
      // persisted run state proves the question; native sendEvent below must
      // advance this same Workflow to a successful second turn.
      const resumeMarker = 'G06_RESUME_ALLOWED_MARKER'
      const seed = await harness!.fetch('/seed', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          label: resumeMarker,
          scope: { kind: 'org' },
        }),
      })
      expect(seed.status, await seed.clone().text()).toBe(200)
      scenario.modelMode = 'issue'
      const resumedStart = modelRequests.length
      const resumed = await harness!.fetch('/resume', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(resumed.status, await resumed.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, input.runId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toBe('succeeded')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
        .toMatch(
          new RegExp(
            `agent_do\\.brain_write_back\\.completed[^\n]*${input.runId}`,
          ),
        )
      expect(JSON.stringify(modelRequests.slice(resumedStart))).toContain(
        resumeMarker,
      )
      assertOrgInjection(modelRequests[resumedStart]!, [
        allowedMarker,
        resumeMarker,
      ])
      // Preserve this live facet and history while local Hyperdrive clients close.
      const readinessStarted = Date.now()
      const connectionSamples: number[] = []
      await expect
        .poll(
          async () => {
            const result = await database!.pool.query<{ count: string }>(
              "select count(*) from pg_stat_activity where backend_type = 'client backend'",
            )
            const count = Number(result.rows[0]!.count)
            connectionSamples.push(count)
            return count
          },
          { timeout: 15_000 },
        )
        .toBeLessThanOrEqual(10)
      console.info(
        'G06 same-facet connection readiness',
        JSON.stringify({
          runId: input.runId,
          elapsedMs: Date.now() - readinessStarted,
          connectionSamples,
        }),
      )
      const nextRunId = crypto.randomUUID()
      await database!.db.insert(schema.issueRun).values({
        id: nextRunId,
        workspaceId,
        issueId: input.issueId,
        agentId,
        hostName: agentId,
        workflowInstanceId: nextRunId,
      })
      await database!.db
        .update(schema.issue)
        .set({ activeRunId: nextRunId })
        .where(eq(schema.issue.id, input.issueId))
      const next = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify({ ...input, runId: nextRunId }),
      })
      expect(next.status, await next.clone().text()).toBe(200)
      await expect
        .poll(
          async () => {
            const [run] = await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, nextRunId))
            return run?.status
          },
          { timeout: 60_000 },
        )
        .toBe('succeeded')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
        .toMatch(
          new RegExp(
            `agent_do\\.brain_write_back\\.completed[^\n]*${nextRunId}`,
          ),
        )
      const observed = JSON.stringify(modelRequests.slice(start))
      expect(observed).toContain(allowedMarker)
      for (const marker of deniedMarkers)
        expect(
          observed.includes(marker),
          `resumed run disclosed ${marker}`,
        ).toBe(false)
      const [context] = await database!.db
        .select({ generation: schema.issueAgentContext.generation })
        .from(schema.issueAgentContext)
        .where(
          and(
            eq(schema.issueAgentContext.issueId, input.issueId),
            eq(schema.issueAgentContext.agentId, input.agentId),
          ),
        )
      expect(context, 'a stamped facet keeps its context').toBeUndefined()
      const resets = await database!.db
        .select()
        .from(schema.issueRunEvent)
        .where(eq(schema.issueRunEvent.issueId, input.issueId))
      expect(
        resets.filter((event) => event.eventType === 'issue_run:context_reset'),
      ).toHaveLength(0)
    }, 120_000)

    it('denies private mutation targets without metadata or edge changes while allowing org mutations', async () => {
      const inspect = async () => {
        const snapshots: unknown[] = []
        for (const [index, itemId] of seededIds.entries()) {
          const response = await harness!.fetch('/inspect', {
            method: 'POST',
            body: JSON.stringify({
              workspaceId: index === 3 ? foreignWorkspaceId : workspaceId,
              itemId,
              userId: index === 2 ? initiatorId : ownerId,
              teamIds: [teamId],
            }),
          })
          expect(response.status, await response.clone().text()).toBe(200)
          const snapshot = (await response.json()) as { item: unknown }
          expect(snapshot.item).not.toBeNull()
          snapshots.push(snapshot)
        }
        return snapshots
      }
      const before = await inspect()
      const execute = async (name: string, args: unknown, shared = true) => {
        const response = await harness!.fetch('/brain-tool', {
          method: 'POST',
          body: JSON.stringify({
            workspaceId,
            agentId,
            runId,
            userId: ownerId,
            name,
            args,
            shared,
          }),
        })
        expect(response.status, await response.clone().text()).toBe(200)
        return (await response.json()) as {
          ok: boolean
          error?: string
          id?: string
        }
      }
      const denial = {
        ok: false,
        error: 'The Brain item is unavailable for this run.',
      }
      for (const target of [
        seededIds[1],
        seededIds[2],
        seededIds[3],
        seededIds[4],
        '999999999',
      ]) {
        expect(
          await execute('add_to_brain', {
            mode: 'update',
            itemId: target,
            kind: 'note',
            summary: 'G06_DENIED_MUTATION',
          }),
        ).toEqual(denial)
        expect(
          await execute('brain_observe_mention', {
            itemId: target,
            text: 'G06_DENIED_MENTION',
          }),
        ).toEqual(denial)
        expect(
          await execute('brain_link', {
            from: seededIds[0],
            to: target,
            edge: 'G06_DENIED_EDGE',
          }),
        ).toEqual(denial)
        expect(
          await execute('brain_link', {
            from: target,
            to: seededIds[0],
            edge: 'G06_DENIED_REVERSE',
          }),
        ).toEqual(denial)
      }
      expect(await inspect()).toEqual(before)
      for (const target of [
        seededIds[2],
        seededIds[3],
        seededIds[4],
        '999999999',
      ]) {
        expect(
          await execute(
            'add_to_brain',
            {
              mode: 'update',
              itemId: target,
              kind: 'note',
              summary: 'G06_DENIED_MUTATION',
            },
            false,
          ),
        ).toEqual(denial)
        expect(
          await execute(
            'brain_observe_mention',
            { itemId: target, text: 'G06_DENIED_MENTION' },
            false,
          ),
        ).toEqual(denial)
        expect(
          await execute(
            'brain_link',
            { from: seededIds[1], to: target, edge: 'G06_DENIED_EDGE' },
            false,
          ),
        ).toEqual(denial)
        expect(
          await execute(
            'brain_link',
            { from: target, to: seededIds[1], edge: 'G06_DENIED_REVERSE' },
            false,
          ),
        ).toEqual(denial)
      }
      expect(await inspect()).toEqual(before)
      expect(
        await execute(
          'add_to_brain',
          {
            mode: 'update',
            itemId: seededIds[1],
            kind: 'note',
            summary: 'G06_OWNER_UPDATED',
          },
          false,
        ),
      ).toMatchObject({ ok: true, id: seededIds[1] })
      expect(
        await execute(
          'brain_observe_mention',
          { itemId: seededIds[1], text: deniedMarkers[0] },
          false,
        ),
      ).toMatchObject({ ok: true, itemId: seededIds[1] })
      expect(
        await execute(
          'brain_link',
          { from: seededIds[1], to: seededIds[0], edge: 'G06_OWNER_EDGE' },
          false,
        ),
      ).toMatchObject({ ok: true })
      expect(
        await execute(
          'brain_link',
          { from: seededIds[0], to: seededIds[1], edge: 'G06_OWNER_REVERSE' },
          false,
        ),
      ).toMatchObject({ ok: true })
      const ownerSnapshot = (await inspect())[1] as {
        item: { summary: string }
        neighborhood: { edges: Array<{ edge: string }> }
      }
      expect(ownerSnapshot.item.summary).toBe('G06_OWNER_UPDATED')
      expect(ownerSnapshot.neighborhood.edges.map((edge) => edge.edge)).toEqual(
        expect.arrayContaining(['G06_OWNER_EDGE', 'G06_OWNER_REVERSE']),
      )
      const authored = await execute('add_to_brain', {
        mode: 'create',
        label: 'G06_AUTHORED_PRIVATE',
        content: 'G06_AUTHORED_PRIVATE',
        scope: 'user',
      })
      expect(authored.ok).toBe(true)
      const authoredResponse = await harness!.fetch('/inspect', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          itemId: authored.id,
          userId: ownerId,
        }),
      })
      const authoredSnapshot = (await authoredResponse.json()) as {
        item: {
          scope: { kind: string; userId: string }
          origin: { actor: { agentId: string; runId: string } }
        }
      }
      expect(authoredSnapshot.item.scope).toEqual({
        kind: 'user',
        userId: ownerId,
      })
      expect(authoredSnapshot.item.origin.actor).toMatchObject({
        agentId,
        runId,
      })

      const created = await execute('add_to_brain', {
        mode: 'create',
        label: 'G06_ORG_TARGET',
        content: 'G06_ORG_TARGET',
      })
      expect(created.ok).toBe(true)
      expect(created.id).toBeTypeOf('string')
      expect(
        await execute('add_to_brain', {
          mode: 'update',
          itemId: created.id,
          kind: 'decision',
          summary: 'G06_ORG_UPDATED',
        }),
      ).toMatchObject({ ok: true, id: created.id, kind: 'decision' })
      expect(
        await execute('brain_observe_mention', {
          itemId: created.id,
          text: 'G06_ORG_TARGET',
        }),
      ).toMatchObject({ ok: true, itemId: created.id })
      expect(
        await execute('brain_link', {
          from: seededIds[0],
          to: created.id,
          edge: 'G06_ORG_EDGE',
        }),
      ).toMatchObject({ ok: true, from: seededIds[0], to: created.id })
      const positive = await harness!.fetch('/inspect', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          itemId: created.id,
          userId: ownerId,
        }),
      })
      const persisted = (await positive.json()) as {
        item: { summary: string }
        neighborhood: { edges: Array<{ edge: string }> }
      }
      expect(persisted.item.summary).toBe('G06_ORG_UPDATED')
      expect(
        persisted.neighborhood.edges.some(
          (edge) => edge.edge === 'G06_ORG_EDGE',
        ),
      ).toBe(true)
    }, 90_000)

    it('uses the real issue guard durable-history reader when hydration is empty or storage fails', async () => {
      for (const { failRead, failPersist, beforeTurn = false } of [
        { failRead: false, failPersist: false },
        { failRead: true, failPersist: false },
        { failRead: false, failPersist: true },
        { failRead: false, failPersist: false, beforeTurn: true },
      ]) {
        const response = await harness!.fetch('/audience-fault', {
          method: 'POST',
          body: JSON.stringify({
            workspaceId,
            agentId,
            issueId,
            runId,
            failRead,
            failPersist,
            beforeTurn,
          }),
        })
        expect(response.status, await response.clone().text()).toBe(200)
        expect(await response.json()).toEqual({
          denied: true,
          code:
            failRead || failPersist ? 'runtime_failed' : 'history_unverified',
          durableReads: 1,
          cacheReads: 0,
          stamps: [],
        })
      }
      expect(modelRequests).toHaveLength(0)
    })
  },
)
