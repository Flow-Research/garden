import { describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { eq } from 'drizzle-orm'
import {
  registerBrainRunHooks,
  agentId,
  allowedMarker,
  assertOrgInjection,
  brainRequests,
  database,
  dedupeRevocationRequest,
  deniedMarkers,
  fixtureToolResult,
  foreignWorkspaceId,
  handoffCount,
  harness,
  initiatorId,
  issueId,
  modelBrainCounts,
  modelRequests,
  mutationBoundary,
  ownerId,
  readInjection,
  revokedAtBrainRequest,
  runId,
  scenario,
  seedAutomation,
  seedIssue,
  seededIds,
  workspaceId,
} from '../fixtures/brain-run-suite'

/** Uses real services only when explicitly selected; the required QA command enables this suite. */
describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'shared issue-run Brain authorization — real Worker/storage',
  () => {
    registerBrainRunHooks()

    for (const kind of ['issue', 'automation'] as const)
      for (const revoked of [false, true]) {
        it(`revalidates ${kind} summary handoff revoked=${revoked}`, async () => {
          scenario.grantScenario = {
            kind,
            read: true,
            neighborhood: true,
            handoffRevoke: revoked,
          }
          const input =
            kind === 'issue'
              ? await seedIssue('G08 handoff')
              : await seedAutomation()
          expect(
            (
              await harness!.fetch(
                kind === 'issue' ? '/start' : '/automation-start',
                { method: 'POST', body: JSON.stringify(input) },
              )
            ).status,
          ).toBe(200)
          await expect
            .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
            .toMatch(/agent_do\.brain_write_back\.(completed|failed)/)
          expect(handoffCount).toBe(1)
          const neighborhoodResults = modelRequests
            .filter(
              (request) =>
                !request.tools?.some(
                  (tool) => tool.function.name === 'propose_brain_item',
                ),
            )
            .flatMap((request) => request.messages)
            .filter((message) => message.role === 'tool')
            .map(
              (message) =>
                fixtureToolResult(message.content) as {
                  ok?: boolean
                  items?: Array<{ id: string }>
                },
            )
            .filter((result) => result.items !== undefined)
          expect(neighborhoodResults).toContainEqual(
            expect.objectContaining({
              ok: true,
              items: expect.arrayContaining([
                expect.objectContaining({ id: seededIds[0] }),
              ]),
            }),
          )
          expect(JSON.stringify(neighborhoodResults)).toContain(allowedMarker)
          expect(JSON.stringify(modelRequests)).toContain(allowedMarker)
          const calls = modelRequests.filter((request) =>
            request.tools?.some(
              (tool) => tool.function.name === 'propose_brain_item',
            ),
          )
          if (revoked) {
            expect(
              calls,
              'a new writeback model must not receive a summary after its originating neighborhood grant is revoked',
            ).toHaveLength(0)
            expect(brainRequests.length).toBe(revokedAtBrainRequest)
            expect(
              await database!.db.select().from(schema.brainWriteProposal),
            ).toHaveLength(0)
          } else {
            expect(calls.length).toBeGreaterThan(0)
            expect(
              await database!.db.select().from(schema.brainWriteProposal),
            ).toHaveLength(1)
          }
          const table =
            kind === 'issue' ? schema.issueRun : schema.automationRun
          expect(
            (
              await database!.db
                .select({ status: table.status })
                .from(table)
                .where(eq(table.id, input.runId))
            )[0]?.status,
          ).toBe(kind === 'issue' ? 'succeeded' : 'completed')
        }, 90_000)
      }

    for (const label of [
      'issue-owner',
      'issue-org',
      'automation-owner',
      'automation-other',
      'automation-foreign',
      'private-proposal-oracle',
      'issue-override',
    ] as const) {
      it(`checks native dedupe and policy ${label}`, async () => {
        const kind = label.startsWith('automation') ? 'automation' : 'issue'
        scenario.grantScenario = {
          kind,
          read: false,
          confidence: 0.5,
          scope: 'user',
        }
        const input =
          kind === 'issue'
            ? await seedIssue('G08 dedupe')
            : await seedAutomation()
        const claim = `G08 durable review knowledge ${runId}`
        const base = {
          ...input,
          claimedAgentId: agentId,
          runKind: kind,
          originObjectId:
            'issueId' in input ? String(input.issueId) : input.runId,
          workspaceId,
          ownerUserId: ownerId,
        }
        if (!['private-proposal-oracle', 'issue-override'].includes(label)) {
          const seed = await harness!.fetch('/seed', {
            method: 'POST',
            body: JSON.stringify({
              workspaceId:
                label === 'automation-foreign'
                  ? foreignWorkspaceId
                  : workspaceId,
              label: claim,
              body: claim,
              scope:
                label === 'issue-org'
                  ? { kind: 'org' }
                  : {
                      kind: 'user',
                      userId:
                        label === 'automation-other' ? initiatorId : ownerId,
                    },
            }),
          })
          expect(seed.status).toBe(200)
        }
        if (label === 'issue-override') {
          await database!.db
            .update(schema.issue)
            .set({
              permissionsOverride: {
                full_access: false,
                allowed_tools: ['post_comment'],
              },
            })
            .where(eq(schema.issue.id, base.originObjectId))
          const denied = await harness!.fetch('/writeback-origin', {
            method: 'POST',
            body: JSON.stringify({ ...base, expectOriginValidation: false }),
          })
          expect(await denied.json()).toMatchObject({ ok: false })
          expect(modelRequests).toHaveLength(0)
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: ['post_comment'],
              },
            })
            .where(eq(schema.agent.id, agentId))
          await database!.db
            .update(schema.issue)
            .set({ permissionsOverride: { full_access: true } })
            .where(eq(schema.issue.id, base.originObjectId))
        }
        const response = await harness!.fetch('/writeback-origin', {
          method: 'POST',
          body: JSON.stringify(base),
        })
        expect(await response.json()).toMatchObject({ ok: true })
        const toolResults = modelRequests
          .flatMap((request) => request.messages)
          .filter((message) => message.role === 'tool')
          .map(
            (message) =>
              fixtureToolResult(message.content) as Record<string, unknown>,
          )
        const duplicate = label === 'issue-org' || label === 'automation-owner'
        expect(toolResults).toContainEqual(
          duplicate
            ? { ok: true, action: 'skipped', reason: 'duplicate' }
            : kind === 'issue'
              ? { ok: true, action: 'submitted' }
              : expect.objectContaining({ ok: true, action: 'proposed' }),
        )
        const rows = await database!.db.select().from(schema.brainWriteProposal)
        expect(rows).toHaveLength(duplicate ? 0 : 1)
        if (label === 'private-proposal-oracle') {
          const before = modelRequests.length
          const repeated = await harness!.fetch('/writeback-origin', {
            method: 'POST',
            body: JSON.stringify(base),
          })
          expect(await repeated.json()).toMatchObject({ ok: true })
          const secondResults = modelRequests
            .slice(before)
            .flatMap((request) => request.messages)
            .filter((message) => message.role === 'tool')
            .map((message) => fixtureToolResult(message.content))
          expect(secondResults).toContainEqual({
            ok: true,
            action: 'submitted',
          })
          expect(JSON.stringify(secondResults)).not.toContain('duplicate')
          expect(JSON.stringify(secondResults)).not.toContain(rows[0]!.id)
          expect(
            await database!.db.select().from(schema.brainWriteProposal),
          ).toEqual(rows)
          const thirdStart = modelRequests.length
          const another = await seedIssue('G08 cross-run private duplicate')
          const crossRun = await harness!.fetch('/writeback-origin', {
            method: 'POST',
            body: JSON.stringify({
              ...base,
              ...another,
              originObjectId: another.issueId,
            }),
          })
          expect(await crossRun.json()).toMatchObject({ ok: true })
          const thirdResults = modelRequests
            .slice(thirdStart)
            .flatMap((request) => request.messages)
            .filter((message) => message.role === 'tool')
            .map((message) => fixtureToolResult(message.content))
          expect(thirdResults).toContainEqual({
            ok: true,
            action: 'submitted',
          })
          expect(JSON.stringify(thirdResults)).not.toContain('duplicate')
          expect(JSON.stringify(thirdResults)).not.toContain(rows[0]!.id)
          expect(
            await database!.db.select().from(schema.brainWriteProposal),
          ).toEqual(rows)
        }
      }, 90_000)
    }

    it('rejects mismatched or missing authoritative writeback origins and invalid policies', async () => {
      const initialReads = brainRequests.length
      const base = {
        agentId,
        claimedAgentId: agentId,
        runKind: 'issue',
        runId,
        originObjectId: issueId,
        workspaceId,
        ownerUserId: ownerId,
      }
      for (const changes of [
        { runId: crypto.randomUUID() },
        { originObjectId: crypto.randomUUID() },
        { workspaceId: foreignWorkspaceId },
        { ownerUserId: initiatorId },
        { claimedAgentId: crypto.randomUUID() },
        { runKind: 'automation' },
      ]) {
        const response = await harness!.fetch('/writeback-origin', {
          method: 'POST',
          body: JSON.stringify({ ...base, ...changes }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ ok: false })
      }
      const automation = await seedAutomation()
      const missingAutomation = await harness!.fetch('/writeback-origin', {
        method: 'POST',
        body: JSON.stringify({
          ...base,
          runKind: 'automation',
          runId: automation.runId,
          originObjectId: crypto.randomUUID(),
        }),
      })
      expect(await missingAutomation.json()).toMatchObject({ ok: false })
      for (const permissions of [null, { full_access: 'yes' }]) {
        await database!.db
          .update(schema.agent)
          .set({ permissions })
          .where(eq(schema.agent.id, agentId))
        const response = await harness!.fetch('/writeback-origin', {
          method: 'POST',
          body: JSON.stringify(base),
        })
        expect(await response.json()).toMatchObject({ ok: false })
      }
      expect(modelRequests).toHaveLength(0)
      expect(brainRequests.length).toBe(initialReads)
      expect(
        await database!.db.select().from(schema.brainWriteProposal),
      ).toHaveLength(0)
    }, 90_000)

    for (const kind of ['issue', 'automation'] as const)
      for (const phase of ['before-turn', 'injection', 'tool'] as const)
        it(`simulates ${kind} ${phase} provenance persistence failure`, async () => {
          scenario.grantScenario = { kind, read: true }
          const input =
            kind === 'issue'
              ? await seedIssue('G08 storage failure simulation')
              : await seedAutomation()
          const before = brainRequests.length
          expect(
            (
              await harness!.fetch(
                kind === 'issue' ? '/start' : '/automation-start',
                { method: 'POST', body: JSON.stringify(input) },
              )
            ).status,
          ).toBe(200)
          const table =
            kind === 'issue' ? schema.issueRun : schema.automationRun
          await expect
            .poll(
              async () =>
                (
                  await database!.db
                    .select({ status: table.status })
                    .from(table)
                    .where(eq(table.id, input.runId))
                )[0]?.status,
              { timeout: 60000 },
            )
            .toBe(
              phase === 'tool'
                ? kind === 'issue'
                  ? 'succeeded'
                  : 'completed'
                : 'failed',
            )
          const logs = JSON.stringify(harness!.getLogs())
          if (phase !== 'before-turn')
            expect(logs).toContain('G08_CONFIG_PERSISTED')
          expect(logs).toContain('G08_CONFIG_FAULT')
          const faults = harness!
            .getLogs()
            .filter((log) => String(log.message).startsWith('G08_CONFIG_FAULT'))
          expect(faults).toHaveLength(1)
          expect(
            JSON.parse(
              String(faults[0]!.message)
                .slice('G08_CONFIG_FAULT'.length)
                .trim(),
            ),
          ).toMatchObject({
            kind,
            phase,
            provenance: {
              identity: `${kind}:${workspaceId}:${agentId}:${ownerId}`,
              tools: phase === 'before-turn' ? [] : ['brain_search'],
            },
          })
          const persisted = harness!
            .getLogs()
            .filter((log) =>
              String(log.message).startsWith('G08_CONFIG_PERSISTED'),
            )
            .map((log) =>
              JSON.parse(
                String(log.message).slice('G08_CONFIG_PERSISTED'.length).trim(),
              ),
            )
          if (phase === 'before-turn')
            expect(
              persisted.every((record) => record.provenance.tools.length === 0),
            ).toBe(true)
          else
            expect(persisted).toContainEqual({
              kind,
              ordinal: 1,
              provenance: {
                identity: `${kind}:${workspaceId}:${agentId}:${ownerId}`,
                tools: [],
                teamIds: [],
              },
            })
          if (phase === 'tool') {
            if (kind === 'issue') {
              assertOrgInjection(modelRequests[0]!, [allowedMarker])
            } else {
              const { injected, ids } = readInjection(modelRequests[0]!)
              expect(injected).toContain(allowedMarker)
              expect(injected).toContain(deniedMarkers[0])
              for (const marker of deniedMarkers.slice(1))
                expect(injected).not.toContain(marker)
              for (const id of seededIds.slice(0, 2)) expect(ids).toContain(id)
              for (const id of seededIds.slice(2)) expect(ids).not.toContain(id)
            }
            const result = modelRequests[1]!.messages
              .filter((m) => m.role === 'tool')
              .map((m) => fixtureToolResult(m.content))
            expect(result).toContainEqual({
              ok: false,
              error: 'Brain output authority is unavailable.',
            })
            expect(modelBrainCounts[1]).toBe(modelBrainCounts[0])
            await expect
              .poll(() => JSON.stringify(harness!.getLogs()), {
                timeout: 60000,
              })
              .toContain('agent_do.brain_write_back.completed')
          } else {
            expect(modelRequests).toHaveLength(0)
            expect(brainRequests.length).toBe(before)
            expect(
              await database!.db.select().from(schema.brainWriteProposal),
            ).toHaveLength(0)
          }
        }, 90000)

    for (const kind of ['issue', 'automation'] as const)
      for (const phase of ['before-proposal', 'during-dedupe'] as const)
        for (const confidence of [0.5, 0.9]) {
          it(`revokes ${kind} writeback ${phase} at confidence ${confidence}`, async () => {
            scenario.grantScenario = {
              kind,
              read: true,
              writebackRevoke: phase,
              confidence,
            }
            const input =
              kind === 'issue'
                ? await seedIssue('G08 writeback revoke')
                : await seedAutomation(
                    phase === 'before-proposal' && confidence === 0.5
                      ? 'a93f5417-cfa3-4f11-960e-b4a77d55a56e'
                      : undefined,
                  )
            expect(
              (
                await harness!.fetch(
                  kind === 'issue' ? '/start' : '/automation-start',
                  { method: 'POST', body: JSON.stringify(input) },
                )
              ).status,
            ).toBe(200)
            await expect
              .poll(() => JSON.stringify(harness!.getLogs()), {
                timeout: 60_000,
              })
              .toMatch(
                new RegExp(
                  `agent_do\\.brain_write_back\\.completed[^\n]*${input.runId}`,
                ),
              )
            expect(revokedAtBrainRequest).toBeTypeOf('number')
            expect(
              await database!.db.select().from(schema.brainWriteProposal),
            ).toHaveLength(0)
            const writebackCalls = modelRequests.filter((request) =>
              request.tools?.some(
                (tool) => tool.function.name === 'propose_brain_item',
              ),
            )
            expect(writebackCalls.length).toBeGreaterThan(1)
            expect(JSON.stringify(writebackCalls)).toContain(
              phase === 'before-proposal'
                ? 'No active run context.'
                : 'Brain write is not permitted.',
            )
            if (phase === 'during-dedupe')
              expect(dedupeRevocationRequest).toContain('G08 durable')
            const snapshot = await harness!.fetch('/snapshot', {
              method: 'POST',
              body: JSON.stringify({ workspaceId }),
            })
            expect(snapshot.status, await snapshot.clone().text()).toBe(200)
            expect(await snapshot.text()).not.toContain('G08 durable')
          }, 90_000)
        }

    for (const kind of ['issue', 'automation'] as const)
      for (const phase of ['before-proposal', 'during-dedupe'] as const)
        it(`rechecks retained ${kind} grants ${phase} during writeback`, async () => {
          scenario.grantScenario = {
            kind,
            read: true,
            neighborhood: true,
            writebackRevoke: phase,
            revokeRetainedGrant: true,
          }
          const input =
            kind === 'issue'
              ? await seedIssue('G08 retained writeback grant')
              : await seedAutomation()
          const response = await harness!.fetch(
            kind === 'issue' ? '/start' : '/automation-start',
            {
              method: 'POST',
              body: JSON.stringify(input),
            },
          )
          expect(response.status, await response.clone().text()).toBe(200)
          await expect
            .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
            .toMatch(
              new RegExp(
                `agent_do\\.brain_write_back\\.completed[^\n]*${input.runId}`,
              ),
            )
          expect(revokedAtBrainRequest).toBeTypeOf('number')
          expect(brainRequests.length).toBe(revokedAtBrainRequest)
          expect(
            await database!.db.select().from(schema.brainWriteProposal),
          ).toHaveLength(0)
          const requests = modelRequests.filter((request) =>
            request.tools?.some(
              (tool) => tool.function.name === 'propose_brain_item',
            ),
          )
          const results = requests
            .flatMap((request) => request.messages)
            .filter((message) => message.role === 'tool')
            .map((message) => fixtureToolResult(message.content))
          expect(results).toContainEqual({
            ok: false,
            error:
              phase === 'before-proposal'
                ? 'No active run context.'
                : 'Brain write is not permitted.',
          })
          const snapshot = await harness!.fetch('/snapshot', {
            method: 'POST',
            body: JSON.stringify({ workspaceId }),
          })
          expect(snapshot.status, await snapshot.clone().text()).toBe(200)
          expect(await snapshot.text()).not.toContain('G08 durable')
        }, 90_000)

    for (const kind of ['issue', 'automation'] as const)
      it(`denies ${kind} proposal dedupe after read-only revocation`, async () => {
        scenario.grantScenario = {
          kind,
          read: true,
          writebackRevoke: 'before-dedupe-read',
          confidence: 0.5,
        }
        const input =
          kind === 'issue'
            ? await seedIssue('G08 dedupe read revoke')
            : await seedAutomation()
        expect(
          (
            await harness!.fetch(
              kind === 'issue' ? '/start' : '/automation-start',
              { method: 'POST', body: JSON.stringify(input) },
            )
          ).status,
        ).toBe(200)
        await expect
          .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60000 })
          .toContain('agent_do.brain_write_back.completed')
        expect(revokedAtBrainRequest).toBeTypeOf('number')
        expect(brainRequests.length).toBe(revokedAtBrainRequest)
        const calls = modelRequests.filter((r) =>
          r.tools?.some((t) => t.function.name === 'propose_brain_item'),
        )
        expect(calls.length).toBeGreaterThan(1)
        const results = calls
          .flatMap((request) => request.messages)
          .filter((message) => message.role === 'tool')
          .map((message) => fixtureToolResult(message.content))
        expect(results).toContainEqual({
          ok: false,
          error: 'No active run context.',
        })
        expect(
          await database!.db.select().from(schema.brainWriteProposal),
        ).toHaveLength(0)
      }, 90000)

    for (const operation of ['create', 'update', 'mention', 'link'] as const)
      for (const revoked of [false, true])
        it(`rechecks ${operation} grant after native preflight revoked=${revoked}`, async () => {
          scenario.grantScenario = {
            kind: 'issue',
            read: true,
            mutation: operation,
            mutationRevoke: revoked,
          }
          const inspect = async () => {
            const response = await harness!.fetch('/inspect', {
              method: 'POST',
              body: JSON.stringify({
                workspaceId,
                itemId: seededIds[0],
                userId: ownerId,
              }),
            })
            expect(response.status).toBe(200)
            return await response.json()
          }
          const before = await inspect()
          const input = await seedIssue('G08 mutation boundary')
          expect(
            (
              await harness!.fetch('/start', {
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
                    .select()
                    .from(schema.issueRun)
                    .where(eq(schema.issueRun.id, input.runId))
                )[0]?.status,
              { timeout: 60000 },
            )
            .toBe(revoked ? 'failed' : 'succeeded')
          await expect
            .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60000 })
            .toContain(
              revoked
                ? 'agent_runtime.brain_output_denied'
                : 'agent_do.brain_write_back.completed',
            )
          const results = modelRequests
            .flatMap((r) => r.messages)
            .filter((m) => m.role === 'tool')
            .map(
              (m) =>
                fixtureToolResult(m.content) as {
                  ok: boolean
                  error?: string
                },
            )
          expect(results.length).toBeGreaterThan(0)
          if (revoked) {
            expect(results[0]).toEqual({
              ok: false,
              error:
                'No active run context; the brain tools need a workspace and agent.',
            })
            expect(mutationBoundary).toContain(
              operation === 'create' ? 'brain.ensure_indexes' : 'brain.read',
            )
            const after = brainRequests.slice(revokedAtBrainRequest!)
            for (const name of [
              'brain.index',
              'brain.update_item_metadata',
              'brain.observe_mention',
              'brain.link_items',
            ])
              expect(after.some((body) => body.includes(`"${name}"`))).toBe(
                false,
              )
            expect(await inspect()).toEqual(before)
            expect(
              await database!.db.select().from(schema.brainWriteProposal),
            ).toHaveLength(0)
          } else {
            expect(results[0]?.ok).toBe(true)
            expect(mutationBoundary).toBeUndefined()
            const persisted = JSON.stringify(await inspect())
            if (operation !== 'create')
              expect(persisted).toContain(
                operation === 'update'
                  ? 'G06_MUTATION_UPDATED'
                  : operation === 'mention'
                    ? 'G06_MUTATION_MENTION'
                    : 'G06_MUTATION_EDGE',
              )
          }
          const snapshot = await harness!.fetch('/snapshot', {
            method: 'POST',
            body: JSON.stringify({ workspaceId }),
          })
          expect(snapshot.status, await snapshot.clone().text()).toBe(200)
          if (operation === 'create')
            expect(
              (await snapshot.text()).includes('G06_MUTATION_CREATED'),
            ).toBe(!revoked)
        }, 90000)

    it('retries a failed write-back turn on a fresh submission and files the claim once', async () => {
      scenario.failWriteBackModelRequests = 1
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify({ agentId, issueId, runId }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      const logPattern = (event: string) =>
        new RegExp(`${event.replaceAll('.', '\\.')}[^\n]*${runId}`, 'g')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 90_000 })
        .toMatch(logPattern('agent_do.brain_write_back.completed'))
      const logs = JSON.stringify(harness!.getLogs())
      expect(scenario.failWriteBackModelRequests).toBe(0)
      expect(logs).toMatch(logPattern('run_workflow.brain_write_back_retrying'))
      expect(
        logs.match(logPattern('agent_do.brain_write_back.completed')),
      ).toHaveLength(1)
      const [run] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, runId))
      expect(run?.status, run?.error ?? 'Run did not succeed').toBe('succeeded')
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
    }, 120_000)

    it('records exhausted write-back retries on the run without changing its status', async () => {
      scenario.failWriteBackModelRequests = 10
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
            return run?.resultJson
          },
          { timeout: 120_000 },
        )
        .toMatchObject({
          brainWriteBack: {
            status: 'failed',
            attempts: 3,
            reason: 'failed',
          },
        })
      const [run] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, runId))
      expect(run?.status).toBe('succeeded')
      expect(JSON.stringify(run?.resultJson)).not.toContain(
        'G523_WRITE_BACK_FAILURE',
      )
      const logs = JSON.stringify(harness!.getLogs())
      expect(logs).toMatch(/run_workflow\.brain_write_back_failed/)
    }, 150_000)
  },
)
