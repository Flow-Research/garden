import { describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { eq, sql } from 'drizzle-orm'
import {
  registerBrainRunHooks,
  agentId,
  allowedMarker,
  automationRecord,
  brainAuthorizationHeaders,
  brainRequests,
  database,
  deniedMarkers,
  externalEffects,
  harness,
  issueId,
  modelRequests,
  ownerId,
  revokedAtBrainRequest,
  runErrorRequests,
  runId,
  scenario,
  seedAutomation,
  seedIssue,
  workspaceId,
} from '../fixtures/brain-run-suite'

/** Uses real services only when explicitly selected; the required QA command enables this suite. */
describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'shared issue-run Brain authorization — real Worker/storage',
  () => {
    registerBrainRunHooks()

    it('allows a new run on the same issue after failure before preparation', async () => {
      scenario.grantScenario = { kind: 'issue', read: true }
      const failed = await harness!.fetch('/entry-mutation', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'issue',
          agentId,
          objectId: issueId,
          runId,
          method: 'fail',
        }),
      })
      expect(failed.status, await failed.clone().text()).toBe(200)
      expect(await failed.json()).toEqual({ ok: true })
      expect(modelRequests).toHaveLength(0)
      const nextRunId = crypto.randomUUID()
      await database!.db.insert(schema.issueRun).values({
        id: nextRunId,
        workspaceId,
        issueId,
        agentId,
        hostName: agentId,
        workflowInstanceId: nextRunId,
      })
      await database!.db
        .update(schema.issue)
        .set({ activeRunId: nextRunId })
        .where(eq(schema.issue.id, issueId))
      const response = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify({ agentId, issueId, runId: nextRunId }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      await expect
        .poll(
          async () =>
            (
              await database!.db
                .select()
                .from(schema.issueRun)
                .where(eq(schema.issueRun.id, nextRunId))
            )[0]?.status,
          { timeout: 60_000 },
        )
        .toMatch(/^(succeeded|failed|blocked|cancelled)$/)
      const [result] = await database!.db
        .select()
        .from(schema.issueRun)
        .where(eq(schema.issueRun.id, nextRunId))
      expect(result?.status, result?.error ?? 'Missing run').toBe('succeeded')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60_000 })
        .toMatch(
          new RegExp(
            `agent_do\\.brain_write_back\\.completed[^\n]*${nextRunId}`,
          ),
        )
      expect(modelRequests.length).toBeGreaterThan(0)
    }, 90_000)

    for (const kind of ['issue', 'automation'] as const) {
      for (const policy of [
        'denied',
        'read-only',
        'allowed',
        'revoked-tool',
        'revoked-completion',
        'revoked-read-only',
        'default',
        'empty-list',
        'configured-key',
        'write-only',
      ] as const) {
        it(`enforces ${policy} grants in real ${kind} workflow`, async () => {
          const read = policy !== 'denied' && policy !== 'write-only'
          const mayWrite = [
            'allowed',
            'default',
            'empty-list',
            'configured-key',
          ].includes(policy)
          scenario.grantScenario = {
            kind,
            read,
            ...(policy === 'revoked-tool'
              ? { revoke: 'tool' as const }
              : policy === 'revoked-completion' ||
                  policy === 'revoked-read-only'
                ? {
                    revoke: 'completion' as const,
                    retainWrite: policy === 'revoked-read-only',
                  }
                : {}),
          }
          await database!.db
            .update(schema.agent)
            .set({
              permissions:
                policy === 'default'
                  ? {}
                  : policy === 'empty-list'
                    ? { full_access: false, allowed_tools: [] }
                    : policy === 'allowed' ||
                        policy === 'configured-key' ||
                        policy.startsWith('revoked')
                      ? { full_access: true }
                      : {
                          full_access: false,
                          allowed_tools: [
                            'create_work_product',
                            'complete_automation',
                            'ask_question',
                            ...(read ? ['brain_search'] : []),
                            ...(policy === 'write-only'
                              ? ['add_to_brain']
                              : []),
                          ],
                        },
            })
            .where(eq(schema.agent.id, agentId))
          const input =
            kind === 'issue'
              ? await seedIssue('G08 grant matrix')
              : await seedAutomation()
          const baselineReads = brainRequests.length
          const response = await harness!.fetch(
            kind === 'issue' ? '/start' : '/automation-start',
            { method: 'POST', body: JSON.stringify(input) },
          )
          expect(response.status, await response.clone().text()).toBe(200)
          await expect
            .poll(
              async () => {
                const table =
                  kind === 'issue' ? schema.issueRun : schema.automationRun
                const [row] = await database!.db
                  .select({ status: table.status })
                  .from(table)
                  .where(eq(table.id, input.runId))
                return row?.status
              },
              { timeout: 60_000 },
            )
            .toMatch(/^(succeeded|completed|failed|cancelled|blocked)$/)
          const resultTable =
            kind === 'issue' ? schema.issueRun : schema.automationRun
          const [result] = await database!.db
            .select({ status: resultTable.status, error: resultTable.error })
            .from(resultTable)
            .where(eq(resultTable.id, input.runId))
          expect(result?.status, result?.error ?? 'Missing run').toBe(
            policy.startsWith('revoked')
              ? 'failed'
              : kind === 'issue'
                ? 'succeeded'
                : 'completed',
          )
          if (!read) expect(brainRequests.length).toBe(baselineReads)
          if (policy.startsWith('revoked'))
            await expect
              .poll(() => JSON.stringify(harness!.getLogs()), {
                timeout: 60_000,
              })
              .toContain('agent_runtime.brain_output_denied')
          else
            await expect
              .poll(() => JSON.stringify(harness!.getLogs()), {
                timeout: 60_000,
              })
              .toMatch(
                new RegExp(
                  `agent_do\\.brain_write_back\\.(?:completed|failed)[^\n]*${input.runId}`,
                ),
              )
          const writebackCalls = modelRequests.filter((request) =>
            request.tools?.some(
              (tool) => tool.function.name === 'propose_brain_item',
            ),
          )
          const proposals = await database!.db
            .select()
            .from(schema.brainWriteProposal)
          if (policy.startsWith('revoked')) {
            expect(revokedAtBrainRequest).toBeTypeOf('number')
            expect(brainRequests.length).toBe(revokedAtBrainRequest)
            expect(
              await database!.db.select().from(schema.issueWorkProduct),
            ).toHaveLength(0)
            const outward = await database!.db
              .select()
              .from(schema.automationRun)
            expect(
              JSON.stringify(outward.map((row) => row.resultJson)),
            ).not.toContain(allowedMarker)
            expect(
              JSON.stringify(outward.map((row) => row.resultJson)),
            ).not.toContain(deniedMarkers[0])
            expect(externalEffects).toHaveLength(0)
          }
          if (!read) {
            expect(brainRequests.length).toBe(baselineReads)
            expect(JSON.stringify(modelRequests)).not.toContain(allowedMarker)
          } else {
            expect(JSON.stringify(modelRequests[0])).toContain(
              'Org Brain memory for this turn.',
            )
            expect(JSON.stringify(modelRequests[0])).toContain(allowedMarker)
          }
          if (mayWrite) {
            expect(writebackCalls.length).toBeGreaterThan(0)
            expect(proposals).toHaveLength(1)
            expect(proposals[0]!.claim).toContain('G08 durable review')
          } else {
            expect(writebackCalls).toHaveLength(0)
            expect(proposals).toHaveLength(0)
          }
          expect(JSON.stringify(harness!.getLogs())).not.toContain(
            'G08_UNEXPECTED_BROWSER_CALL',
          )
          // This fixture proves credential propagation, not Helix authentication enforcement.
          if (policy === 'configured-key') {
            const observed = brainAuthorizationHeaders.slice(baselineReads)
            expect(observed.length).toBeGreaterThan(0)
            expect(
              observed.every(
                (value) => value === 'Bearer g08-synthetic-helix-key',
              ),
            ).toBe(true)
          }
          const snapshot = await harness!.fetch('/snapshot', {
            method: 'POST',
            body: JSON.stringify({ workspaceId }),
          })
          expect(snapshot.status, await snapshot.clone().text()).toBe(200)
          const persisted = await snapshot.text()
          if (mayWrite) expect(persisted).toContain('G08 durable direct')
          else expect(persisted).not.toContain('G08 durable')
        }, 90_000)
      }
    }

    for (const kind of ['issue', 'automation'] as const)
      it(`blocks ${kind} Brain injection revoked-before-injection`, async () => {
        scenario.grantScenario = {
          kind,
          read: true,
          revokeBeforeInjection: true,
        }
        const input =
          kind === 'issue'
            ? await seedIssue('G08 injection boundary')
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
          .poll(
            async () => {
              const table =
                kind === 'issue' ? schema.issueRun : schema.automationRun
              const [row] = await database!.db
                .select({ status: table.status })
                .from(table)
                .where(eq(table.id, input.runId))
              return row?.status
            },
            { timeout: 60_000 },
          )
          .toMatch(/^(succeeded|completed|failed|cancelled|blocked)$/)
        expect(revokedAtBrainRequest).toBeTypeOf('number')
        expect(
          brainRequests.length,
          'revocation before injection must prevent the Brain read',
        ).toBe(revokedAtBrainRequest)
        expect(JSON.stringify(modelRequests)).not.toContain(allowedMarker)
        expect(
          await database!.db.select().from(schema.brainWriteProposal),
        ).toHaveLength(0)
      }, 90_000)

    for (const mode of ['denied', 'allowed'] as const)
      it(`guards failure records mode=${mode}`, async () => {
        for (const path of [
          'response',
          'inspection',
          'inspection-read',
          'event',
          'status',
        ]) {
          const response = await harness!.fetch('/failure-observation', {
            method: 'POST',
            body: JSON.stringify({ mode, path }),
          })
          expect(response.status).toBe(200)
          const record = await response.text()
          if (mode === 'denied' || path === 'status') {
            expect(record).not.toContain('G08_PRIVATE_FAILURE_CANARY')
            expect(record).toContain(
              path === 'status'
                ? 'Cannot inspect submitted run status.'
                : 'brain_output_authority_denied',
            )
          } else expect(record).toContain('G08_PRIVATE_FAILURE_CANARY')
        }
      }, 90000)

    for (const kind of ['issue', 'automation'] as const)
      for (const revoked of [false, true])
        it(`guards ${kind} run error revoked=${revoked}`, async () => {
          scenario.grantScenario = {
            kind,
            read: true,
            ...(revoked ? { revoke: 'completion' as const } : {}),
          }
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: [
                  'brain_search',
                  'create_work_product',
                  'complete_automation',
                ],
              },
            })
            .where(eq(schema.agent.id, agentId))
          const input =
            kind === 'issue'
              ? await seedIssue('G08 provider error')
              : await seedAutomation()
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
            .toBe('failed')
          const records = await database!.db
            .select()
            .from(table)
            .where(eq(table.id, input.runId))
          const events = await database!.db.select().from(schema.issueRunEvent)
          const outward = JSON.stringify({ records, events })
          expect(JSON.stringify(runErrorRequests)).toContain(allowedMarker)
          if (revoked) {
            expect(outward).not.toContain('G08_PRIVATE_FAILURE_CANARY')
            expect(JSON.stringify(harness!.getLogs())).not.toContain(
              'G08_PRIVATE_FAILURE_CANARY',
            )
            expect(outward).toContain('brain_output_authority_denied')
            expect(
              await database!.db.select().from(schema.issueWorkProduct),
            ).toHaveLength(0)
          } else expect(outward).toContain('G08_PRIVATE_FAILURE_CANARY')
        }, 90000)

    for (const mode of ['denied', 'allowed', 'default'] as const)
      it(`guards final observation mode=${mode}`, async () => {
        const response = await harness!.fetch('/final-observation', {
          method: 'POST',
          body: JSON.stringify({ mode }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
          finished: mode === 'denied' ? 0 : 1,
          discarded: mode === 'denied' ? 1 : 0,
          cleared: true,
          settled: true,
        })
      }, 90000)

    for (const kind of ['issue', 'automation'] as const)
      for (const revoked of [false, true])
        it(`guards ${kind} external effects revoked=${revoked}`, async () => {
          scenario.grantScenario = {
            kind,
            read: true,
            outward: 'external',
            ...(revoked ? { revoke: 'completion' as const } : {}),
          }
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: [
                  'brain_search',
                  'g08_external_publish',
                  'create_work_product',
                  'complete_automation',
                ],
              },
            })
            .where(eq(schema.agent.id, agentId))
          const input =
            kind === 'issue'
              ? await seedIssue('G08 external effect')
              : await seedAutomation()
          expect(
            (
              await harness!.fetch(
                kind === 'issue' ? '/start' : '/automation-start',
                {
                  method: 'POST',
                  body: JSON.stringify(input),
                },
              )
            ).status,
          ).toBe(200)
          await expect
            .poll(() => externalEffects.length, { timeout: 60000 })
            .toBe(revoked ? 0 : 1)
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
            .toMatch(/^(succeeded|completed|failed|blocked)$/)
          expect(JSON.stringify(modelRequests)).toContain(allowedMarker)
          expect(externalEffects).toHaveLength(revoked ? 0 : 1)
          if (revoked) {
            expect(JSON.stringify(harness!.getLogs())).toContain(
              'agent_runtime.brain_output_denied',
            )
            expect(
              await database!.db.select().from(schema.issueWorkProduct),
            ).toHaveLength(0)
            const records = await database!.db
              .select()
              .from(schema.automationRun)
            expect(
              JSON.stringify(records.map((row) => row.resultJson)),
            ).not.toContain(allowedMarker)
          } else expect(externalEffects[0]).toContain(allowedMarker)
        }, 90000)

    for (const revoked of [false, true])
      it(`guards automation assistant-only output revoked=${revoked}`, async () => {
        scenario.grantScenario = {
          kind: 'automation',
          read: true,
          outward: 'assistant',
          ...(revoked ? { revoke: 'completion' as const } : {}),
        }
        await database!.db
          .update(schema.agent)
          .set({
            permissions: {
              full_access: false,
              allowed_tools: ['brain_search', 'complete_automation'],
            },
          })
          .where(eq(schema.agent.id, agentId))
        const input = await seedAutomation()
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
                  .select()
                  .from(schema.automationRun)
                  .where(eq(schema.automationRun.id, input.runId))
              )[0]?.status,
            { timeout: 60000 },
          )
          .toBe(revoked ? 'failed' : 'completed')
        const [record] = await database!.db
          .select()
          .from(schema.automationRun)
          .where(eq(schema.automationRun.id, input.runId))
        expect(JSON.stringify(modelRequests)).toContain(allowedMarker)
        if (revoked) {
          expect(JSON.stringify(record!.resultJson)).not.toContain(
            allowedMarker,
          )
          expect(JSON.stringify(record!.resultJson)).not.toContain(
            deniedMarkers[0],
          )
          expect(JSON.stringify(harness!.getLogs())).toContain(
            'agent_runtime.brain_output_denied',
          )
        } else {
          expect(JSON.stringify(record!.resultJson)).toContain(allowedMarker)
          expect((await automationRecord(input.runId)).trace).toContainEqual(
            expect.objectContaining({ kind: 'turn_started' }),
          )
        }
        expect(externalEffects).toHaveLength(0)
      }, 90000)

    for (const kind of ['issue', 'automation'] as const)
      for (const revoked of [false, true]) {
        it(`protects neighborhood-only ${kind} completion revoked=${revoked}`, async () => {
          scenario.grantScenario = {
            kind,
            read: true,
            neighborhood: true,
            ...(revoked ? { revoke: 'completion' as const } : {}),
          }
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: [
                  'brain_neighborhood',
                  'add_to_brain',
                  'create_work_product',
                  'complete_automation',
                ],
              },
            })
            .where(eq(schema.agent.id, agentId))
          const input =
            kind === 'issue'
              ? await seedIssue('G08 neighborhood')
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
            .toContain(
              revoked
                ? 'agent_runtime.brain_output_denied'
                : 'agent_do.brain_write_back.failed',
            )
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
              { timeout: 60_000 },
            )
            .toBe(
              revoked ? 'failed' : kind === 'issue' ? 'succeeded' : 'completed',
            )
          expect(JSON.stringify(modelRequests[0])).not.toContain(allowedMarker)
          expect(JSON.stringify(modelRequests.slice(1))).toContain(
            allowedMarker,
          )
          expect(
            modelRequests.filter((request) =>
              request.tools?.some(
                (tool) => tool.function.name === 'propose_brain_item',
              ),
            ),
          ).toHaveLength(0)
          if (revoked) {
            expect(
              await database!.db.select().from(schema.issueWorkProduct),
            ).toHaveLength(0)
            const outward = await database!.db
              .select()
              .from(schema.automationRun)
            expect(
              JSON.stringify(outward.map((row) => row.resultJson)),
            ).not.toContain(allowedMarker)
          }
          expect(
            await database!.db.select().from(schema.brainWriteProposal),
          ).toHaveLength(0)
          if (revoked) expect(brainRequests.length).toBe(revokedAtBrainRequest)
        }, 90_000)
      }

    it('closes native authority connections after repeated allowed and denied checks', async () => {
      const connections = async () =>
        Number(
          (
            await database!.db.execute(
              sql`select count(*)::int as count from pg_stat_activity where datname=current_database() and backend_type='client backend'`,
            )
          ).rows[0]!.count,
        )
      const baseline = await connections()
      const probe = async (expected: boolean, queriedRunId: string = runId) => {
        const response = await harness!.fetch('/summary-probe', {
          method: 'POST',
          body: JSON.stringify({
            agentId,
            issueId,
            runId: queriedRunId,
            count: 30,
          }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
          outcomes: Array.from({ length: 30 }, () => expected),
        })
        expect(await connections()).toBeLessThanOrEqual(baseline + 1)
      }
      await probe(true)
      await database!.db
        .update(schema.agent)
        .set({ permissions: null })
        .where(eq(schema.agent.id, agentId))
      await probe(false)
      await database!.db
        .update(schema.agent)
        .set({ permissions: { full_access: true } })
        .where(eq(schema.agent.id, agentId))
      await probe(true)
      await probe(false, 'not-a-postgres-uuid')
      await probe(true)
      expect(modelRequests).toHaveLength(0)
      expect(
        await database!.db.select().from(schema.brainWriteProposal),
      ).toHaveLength(0)
    }, 90_000)

    for (const kind of ['issue', 'automation'] as const)
      it(`fails closed on ${kind} grant provenance storage faults`, async () => {
        const run =
          kind === 'issue'
            ? await seedIssue('G08 storage faults')
            : await seedAutomation()
        const base = {
          kind,
          ...run,
          objectId: 'issueId' in run ? String(run.issueId) : run.runId,
          workspaceId,
          ownerUserId: ownerId,
        }
        const beforeBrain = brainRequests.length
        for (const fault of [
          {
            failRead: true,
            message: 'Cannot verify retained Brain access.',
            reads: 1,
          },
          {
            failPersist: true,
            message: 'Cannot persist Brain access provenance.',
            reads: 1,
          },
          {
            retained: true,
            message: 'Retained Brain history has no verified provenance.',
            reads: 1,
          },
          {
            marker: { identity: 'another principal', tools: [], teamIds: [] },
            message: 'Retained Brain provenance is invalid',
            reads: 0,
          },
          {
            marker: {
              identity: `${kind}:${workspaceId}:${agentId}:${ownerId}`,
              tools: ['invented'],
              teamIds: [],
            },
            message: 'Retained Brain provenance is invalid',
            reads: 0,
          },
          {
            // A record saved before Teams were recorded cannot prove which
            // Teams its history was read with.
            marker: {
              identity: `${kind}:${workspaceId}:${agentId}:${ownerId}`,
              tools: ['brain_search'],
            },
            retained: true,
            message: 'Retained Brain provenance is invalid',
            reads: 0,
          },
        ]) {
          const response = await harness!.fetch('/grant-fault', {
            method: 'POST',
            body: JSON.stringify({ ...base, ...fault }),
          })
          expect(response.status).toBe(200)
          const result = (await response.json()) as {
            denied: boolean
            message: string
            reads: number
            persisted: unknown[]
          }
          expect(result.denied).toBe(true)
          expect(result.message).toContain(fault.message)
          expect(result.reads).toBe(fault.reads)
          expect(result.persisted).toEqual([])
        }
        const positive = await harness!.fetch('/grant-fault', {
          method: 'POST',
          body: JSON.stringify({ ...base, exposeTool: 'brain_search' }),
        })
        expect(await positive.json()).toEqual({
          denied: false,
          reads: 1,
          persisted: [
            {
              brainGrantHistory: {
                identity: `${kind}:${workspaceId}:${agentId}:${ownerId}`,
                tools: ['brain_search'],
                teamIds: [],
              },
            },
          ],
        })
        expect(brainRequests.length).toBe(beforeBrain)
        expect(modelRequests).toHaveLength(0)
        expect(
          await database!.db.select().from(schema.brainWriteProposal),
        ).toHaveLength(0)
      }, 90_000)
  },
)
