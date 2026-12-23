import { describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { HISTORY_UNVERIFIED_MESSAGES } from './brain-run-authority'
import { and, eq } from 'drizzle-orm'
import {
  registerBrainRunHooks,
  agentId,
  allowedMarker,
  assertOrgInjection,
  automationRecord,
  brainRequests,
  database,
  deniedMarkers,
  externalEffects,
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
  teamId,
  teamMarker,
  workspaceId,
} from '../fixtures/brain-run-suite'

/** Uses real services only when explicitly selected; the required QA command enables this suite. */
describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'shared issue-run Brain authorization — real Worker/storage',
  () => {
    registerBrainRunHooks()

    for (const form of ['legacy', 'uuid'] as const)
      it(`resolves ${form} runtime aliases without accepting missing principals`, async () => {
        const alias =
          form === 'legacy' ? 'legacy-runtime-host' : crypto.randomUUID()
        const phase = (name: string) =>
          console.info(
            'G08_ALIAS_PHASE',
            JSON.stringify({ form, name, time: Date.now() }),
          )
        phase('node-update-start')
        await database!.db
          .update(schema.agent)
          .set({ hostName: alias })
          .where(eq(schema.agent.id, agentId))
        phase('node-update-end')
        phase('binding-request-start')
        const denied = await harness!.fetch('/binding-fault', {
          method: 'POST',
          body: JSON.stringify({
            kind: 'issue',
            agentId: 'missing-runtime-host',
            objectId: issueId,
            runId,
            method: 'validateBrainSummaryAccess',
            missingParent: false,
          }),
        })
        phase('binding-response-headers')
        const deniedBody = await denied.json()
        phase('binding-response-body')
        console.info(
          'G08_ALIAS_WORKER_PHASES',
          JSON.stringify(
            harness!
              .getLogs()
              .filter((log) =>
                String(log.message).includes('G08_BINDING_PHASE'),
              ),
          ),
        )
        expect(deniedBody).toMatchObject({
          denied: true,
          message: expect.stringContaining(
            'Brain runtime principal is missing or ambiguous.',
          ),
        })
        expect(modelRequests).toHaveLength(0)
        scenario.grantScenario = { kind: 'issue', read: true }
        phase('start-request-begin')
        const started = await harness!.fetch('/start', {
          method: 'POST',
          body: JSON.stringify({ agentId: alias, issueId, runId }),
        })
        phase('start-request-end')
        expect(started.status).toBe(200)
        phase('writeback-wait-begin')
        await expect
          .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60000 })
          .toContain('agent_do.brain_write_back.completed')
        phase('writeback-wait-end')
        phase('ledger-read-begin')
        expect(
          (
            await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, runId))
          )[0]?.status,
        ).toBe('succeeded')
        assertOrgInjection(modelRequests[0]!, [allowedMarker])
        expect(
          await database!.db
            .select()
            .from(schema.issueWorkProduct)
            .where(eq(schema.issueWorkProduct.runId, runId)),
        ).toHaveLength(1)
        phase('ledger-read-end')
      }, 90000)

    it('rejects issue RPC run and principal substitution without ledger mutations', async () => {
      const otherIssue = await seedIssue('Other issue')
      const otherAgent = crypto.randomUUID()
      await database!.db
        .update(schema.agent)
        .set({ hostName: 'original-host' })
        .where(eq(schema.agent.id, agentId))
      await database!.db.insert(schema.agent).values({
        id: otherAgent,
        workspaceId,
        ownerUserId: ownerId,
        name: 'Other principal',
        hostName: agentId,
        permissions: { full_access: true },
      })
      const otherRun = crypto.randomUUID()
      await database!.db.insert(schema.issueRun).values({
        id: otherRun,
        workspaceId,
        issueId,
        agentId: otherAgent,
        hostName: agentId,
      })
      // The old base cancellation shortcut ran before loadTurnContext.
      for (const foreignId of [otherIssue.runId, otherRun])
        await database!.db
          .update(schema.issueRun)
          .set({ cancelRequestedAt: new Date() })
          .where(eq(schema.issueRun.id, foreignId))
      const initialReads = brainRequests.length
      for (const target of [otherIssue.runId, otherRun, crypto.randomUUID()]) {
        const response = await harness!.fetch('/issue-turn', {
          method: 'POST',
          body: JSON.stringify({
            agentId,
            issueId,
            runId: target,
            mode: 'start',
            turn: 0,
            expectCompletion: false,
          }),
        })
        expect(await response.json()).toMatchObject({ ok: false })
      }
      const rows = await database!.db.select().from(schema.issueRun)
      expect(
        rows
          .map((row) => ({ id: row.id, status: row.status }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ).toEqual(
        [runId, otherIssue.runId, otherRun]
          .sort()
          .map((id) => ({ id, status: 'queued' })),
      )
      expect(modelRequests).toHaveLength(0)
      expect(brainRequests.length).toBe(initialReads)
      scenario.grantScenario = { kind: 'issue', read: false }
      const positive = await harness!.fetch('/start', {
        method: 'POST',
        body: JSON.stringify({ agentId, issueId, runId }),
      })
      expect(positive.status).toBe(200)
      await expect
        .poll(
          async () =>
            (
              await database!.db
                .select()
                .from(schema.issueRun)
                .where(eq(schema.issueRun.id, runId))
            )[0]?.status,
          { timeout: 60000 },
        )
        .toBe('succeeded')
      await expect
        .poll(() => JSON.stringify(harness!.getLogs()), { timeout: 60000 })
        .toContain('agent_do.brain_write_back.completed')
      expect(
        await database!.db
          .select()
          .from(schema.issueWorkProduct)
          .where(eq(schema.issueWorkProduct.runId, runId)),
      ).toHaveLength(1)
      for (const untouched of [otherIssue.runId, otherRun])
        expect(
          (
            await database!.db
              .select()
              .from(schema.issueRun)
              .where(eq(schema.issueRun.id, untouched))
          )[0]?.status,
        ).toBe('queued')
    }, 90_000)

    for (const kind of ['issue', 'automation'] as const)
      it(`guards ${kind} failure and cancellation entry`, async () => {
        const origin =
          kind === 'issue'
            ? await seedIssue('Originating issue')
            : await seedAutomation()
        const originId =
          'issueId' in origin && typeof origin.issueId === 'string'
            ? origin.issueId
            : origin.runId
        for (const method of ['fail', 'cancel']) {
          const target =
            kind === 'issue'
              ? await seedIssue('Foreign issue run')
              : await seedAutomation()
          const table =
            kind === 'issue' ? schema.issueRun : schema.automationRun
          const before = await database!.db
            .select()
            .from(table)
            .where(eq(table.id, target.runId))
          const call = (objectId: string) =>
            harness!.fetch('/entry-mutation', {
              method: 'POST',
              body: JSON.stringify({
                kind,
                agentId,
                objectId,
                runId: target.runId,
                method,
              }),
            })
          expect(await (await call(originId)).json()).toEqual({ ok: false })
          expect(
            await database!.db
              .select()
              .from(table)
              .where(eq(table.id, target.runId)),
          ).toEqual(before)
          const targetId =
            'issueId' in target && typeof target.issueId === 'string'
              ? target.issueId
              : target.runId
          expect(await (await call(targetId)).json()).toEqual({ ok: true })
          const [after] = await database!.db
            .select()
            .from(table)
            .where(eq(table.id, target.runId))
          if (method === 'fail') expect(after?.status).toBe('failed')
          else expect(after?.cancelRequestedAt).toBeInstanceOf(Date)
        }
        expect(modelRequests).toHaveLength(0)
      }, 90000)

    it('rejects automation cancellation substitution without ledger mutations', async () => {
      const input = await seedAutomation()
      const otherAgent = crypto.randomUUID()
      await database!.db.insert(schema.agent).values({
        id: otherAgent,
        workspaceId,
        ownerUserId: ownerId,
        name: 'Other cancellation principal',
        hostName: otherAgent,
        permissions: { full_access: true },
      })
      await database!.db
        .update(schema.automationRun)
        .set({ agentId: otherAgent, cancelRequestedAt: new Date() })
        .where(eq(schema.automationRun.id, input.runId))
      const initialReads = brainRequests.length
      for (const [principal, allowed] of [
        [agentId, false],
        [otherAgent, true],
      ] as const) {
        const response = await harness!.fetch('/automation-turn', {
          method: 'POST',
          body: JSON.stringify({
            ...input,
            agentId: principal,
            mode: 'start',
            turn: 0,
            expectCompletion: false,
          }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ ok: allowed })
        const [run] = await database!.db
          .select()
          .from(schema.automationRun)
          .where(eq(schema.automationRun.id, input.runId))
        expect(run?.status).toBe(allowed ? 'cancelled' : 'queued')
      }
      expect(modelRequests).toHaveLength(0)
      expect(brainRequests.length).toBe(initialReads)
    }, 90000)

    it('closes an automation run whose Workflow uses up its retries', async () => {
      const input = await seedAutomation()
      const otherAgent = crypto.randomUUID()
      await database!.db.insert(schema.agent).values({
        id: otherAgent,
        workspaceId,
        ownerUserId: ownerId,
        name: 'Other crash-close principal',
        hostName: otherAgent,
        permissions: { full_access: true },
      })
      await database!.db
        .update(schema.automationRun)
        .set({ agentId: otherAgent, hostName: otherAgent, status: 'running' })
        .where(eq(schema.automationRun.id, input.runId))

      const started = await harness!.fetch('/automation-crash', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      expect(started.status).toBe(200)
      await expect
        .poll(
          async () =>
            (
              await database!.db
                .select({
                  status: schema.automationRun.status,
                  failureReason: schema.automationRun.failureReason,
                })
                .from(schema.automationRun)
                .where(eq(schema.automationRun.id, input.runId))
            )[0],
          { timeout: 90_000 },
        )
        .toMatchObject({ status: 'failed', failureReason: 'unknown' })
      await expect
        .poll(
          async () => {
            const response = await harness!.fetch(
              `/workflow-status?runId=${input.runId}`,
            )
            const status = (await response.json()) as { status: string }
            return status.status
          },
          { timeout: 90_000 },
        )
        .toBe('errored')
    }, 90_000)

    it('closes an automation run whose Workflow cannot reach its agent', async () => {
      const input = await seedAutomation()
      await database!.db
        .update(schema.automationRun)
        .set({ status: 'running' })
        .where(eq(schema.automationRun.id, input.runId))

      const started = await harness!.fetch('/automation-crash', {
        method: 'POST',
        body: JSON.stringify({ ...input, agentBinding: 'MissingAgent' }),
      })
      expect(started.status).toBe(200)
      await expect
        .poll(
          async () =>
            (
              await database!.db
                .select({
                  status: schema.automationRun.status,
                  failureReason: schema.automationRun.failureReason,
                })
                .from(schema.automationRun)
                .where(eq(schema.automationRun.id, input.runId))
            )[0],
          { timeout: 60_000 },
        )
        .toMatchObject({ status: 'failed', failureReason: 'unknown' })
      await expect
        .poll(
          async () => {
            const response = await harness!.fetch(
              `/workflow-status?runId=${input.runId}`,
            )
            const status = (await response.json()) as { status: string }
            return status.status
          },
          { timeout: 30_000 },
        )
        .toBe('errored')
    }, 90_000)

    for (const crash of [
      'uses up its retries',
      'cannot reach its agent',
    ] as const)
      it(`closes an issue run whose Workflow ${crash}`, async () => {
        const input = await seedIssue('Crash close')
        if (crash === 'uses up its retries')
          await database!.db
            .update(schema.agent)
            .set({ permissions: null })
            .where(eq(schema.agent.id, agentId))

        const started = await harness!.fetch('/issue-crash', {
          method: 'POST',
          body: JSON.stringify(
            crash === 'cannot reach its agent'
              ? { ...input, agentBinding: 'MissingAgent' }
              : input,
          ),
        })
        expect(started.status).toBe(200)
        await expect
          .poll(
            async () =>
              (
                await database!.db
                  .select({
                    status: schema.issueRun.status,
                    activeRunId: schema.issue.activeRunId,
                  })
                  .from(schema.issueRun)
                  .innerJoin(
                    schema.issue,
                    eq(schema.issue.id, schema.issueRun.issueId),
                  )
                  .where(eq(schema.issueRun.id, input.runId))
              )[0],
            { timeout: 60_000 },
          )
          .toEqual({ status: 'failed', activeRunId: null })
        expect(
          await database!.db
            .select()
            .from(schema.issueRunEvent)
            .where(
              and(
                eq(schema.issueRunEvent.runId, input.runId),
                eq(schema.issueRunEvent.eventType, 'issue_run:failed'),
              ),
            ),
        ).toHaveLength(1)
        await expect
          .poll(
            async () => {
              const response = await harness!.fetch(
                `/workflow-status?runId=${input.runId}`,
              )
              const status = (await response.json()) as { status: string }
              return status.status
            },
            { timeout: 25_000 },
          )
          .toBe('errored')
      }, 90_000)

    for (const kind of ['issue', 'automation'] as const)
      for (const state of kind === 'automation'
        ? ([
            'revoked',
            'revoked-before-exposure',
            'always-denied',
            'owner-changed',
            'team-left',
            'team-kept',
            'team-joined',
          ] as const)
        : (['revoked', 'always-denied'] as const)) {
        it(`protects ${state} retained ${kind} history on resume`, async () => {
          const read = state !== 'always-denied'
          const teamState = state.startsWith('team-')
          const resumes =
            state === 'always-denied' ||
            state === 'team-kept' ||
            state === 'team-joined'
          if (teamState) await joinOwnerToTeam(teamId)
          const nonBrainTools = [
            'create_work_product',
            'complete_automation',
            'ask_question',
          ]
          scenario.grantScenario = { kind, read, pause: kind === 'issue' }
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: [
                  ...nonBrainTools,
                  ...(read ? ['brain_search'] : []),
                ],
              },
            })
            .where(eq(schema.agent.id, agentId))
          const input =
            kind === 'issue'
              ? await seedIssue('G08 resume')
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
              { timeout: 60_000 },
            )
            .toBe(kind === 'issue' ? 'waiting_for_input' : 'completed')
          // The waiting row is written before final observation and summary
          // checks finish. Revoke only after turn zero actually closes, so this
          // case proves the resumed entry instead of racing initial completion.
          await expect
            .poll(
              () =>
                harness!.getLogs().some((log) => {
                  const encoded = JSON.stringify(log).match(
                    /__G06_COV__:([A-Za-z0-9+/=]+)/,
                  )?.[1]
                  if (!encoded) return false
                  const receipt = JSON.parse(
                    Buffer.from(encoded, 'base64').toString('utf8'),
                  )
                  return (
                    receipt.role ===
                      `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn` &&
                    receipt.runId === input.runId &&
                    receipt.invocation === `${kind}-run:${input.runId}:0:start`
                  )
                }),
              { timeout: 60_000 },
            )
            .toBe(true)
          if (kind === 'automation') {
            await expect
              .poll(() => JSON.stringify(harness!.getLogs()), {
                timeout: 60_000,
              })
              .toContain('agent_do.brain_write_back.failed')
            // The product has no automation wait state. Exercise its actual resume
            // RPC against a persisted running ledger, without claiming Workflow wait.
            await database!.db
              .update(schema.automationRun)
              .set({ status: 'running', completedAt: null })
              .where(eq(schema.automationRun.id, input.runId))
          }
          if (read)
            expect(JSON.stringify(modelRequests)).toContain(allowedMarker)
          else
            expect(JSON.stringify(modelRequests)).not.toContain(allowedMarker)
          if (state === 'owner-changed')
            expect(JSON.stringify(modelRequests)).toContain(deniedMarkers[0])
          if (teamState)
            expect(JSON.stringify(modelRequests)).toContain(teamMarker)
          const beforeEffects = externalEffects.length
          const beforeRecord = await automationRecord(input.runId)
          if (state === 'revoked-before-exposure')
            scenario.grantScenario.revokeBeforeExposure = true
          else if (state === 'team-left')
            await database!.db
              .delete(schema.teamMember)
              .where(eq(schema.teamMember.userId, ownerId))
          else if (state === 'team-joined') await joinOwnerToTeam()
          else if (state !== 'team-kept')
            await database!.db
              .update(schema.agent)
              .set(
                state === 'owner-changed'
                  ? {
                      ownerUserId: initiatorId,
                      permissions: { full_access: true },
                    }
                  : {
                      permissions: {
                        full_access: false,
                        allowed_tools: nonBrainTools,
                      },
                    },
              )
              .where(eq(schema.agent.id, agentId))
          scenario.grantScenario.pause = false
          scenario.grantScenario.read = false
          const beforeModel = modelRequests.length
          const beforeBrain = brainRequests.length
          const response = await harness!.fetch(
            kind === 'issue' ? '/resume' : '/automation-turn',
            {
              method: 'POST',
              body: JSON.stringify({
                ...input,
                mode: 'resume',
                turn: 1,
                expectCompletion: kind === 'issue' && state === 'always-denied',
              }),
            },
          )
          expect(response.status).toBe(200)
          if (state === 'revoked-before-exposure')
            expect(scenario.grantScenario.revokeBeforeExposure).toBe(false)
          if (kind === 'automation' && !resumes)
            expect(await response.json()).toMatchObject({ ok: false })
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
              !resumes
                ? 'failed'
                : kind === 'issue'
                  ? 'succeeded'
                  : 'completed',
            )
          if (!resumes) expect(modelRequests.length).toBe(beforeModel)
          else expect(modelRequests.length).toBeGreaterThan(beforeModel)
          // A resume that keeps its read grant injects Brain context again.
          if (!(teamState && resumes))
            expect(brainRequests.length).toBe(beforeBrain)
          if (state === 'team-left') {
            // History refusals record cause `unknown` and log the fixed
            // refusal message as the diagnostic.
            expect(JSON.stringify(harness!.getLogs())).toContain(
              HISTORY_UNVERIFIED_MESSAGES.teamUnavailable,
            )
            expect(externalEffects.length).toBe(beforeEffects)
            // The first run's trace can hold the marker (#540). Nothing
            // written after the refused resume may.
            const afterRecord = await automationRecord(input.runId)
            expect(
              JSON.stringify(
                afterRecord.trace.slice(beforeRecord.trace.length),
              ),
            ).not.toContain(teamMarker)
            if (afterRecord.output !== beforeRecord.output)
              expect(afterRecord.output).not.toContain(teamMarker)
            expect(afterRecord.error ?? '').not.toContain(teamMarker)
          }
          expect(
            await database!.db.select().from(schema.brainWriteProposal),
          ).toHaveLength(0)
        }, 90_000)
      }

    for (const kind of ['issue', 'automation'] as const)
      it(`rejects absent trusted ${kind} principals at every entry boundary`, async () => {
        const run =
          kind === 'issue'
            ? await seedIssue('G08 missing principal')
            : await seedAutomation()
        const objectId = 'issueId' in run ? String(run.issueId) : run.runId
        const table = kind === 'issue' ? schema.issueRun : schema.automationRun
        const before = await database!.db
          .select({ id: table.id, status: table.status })
          .from(table)
          .where(eq(table.id, run.runId))
        expect(before).toHaveLength(1)
        for (const method of [
          'beforeTurn',
          'executeWorkflowTurn',
          'completeWorkflowTurn',
          'validateBrainSummaryAccess',
        ]) {
          const response = await harness!.fetch('/binding-fault', {
            method: 'POST',
            body: JSON.stringify({
              ...run,
              kind,
              objectId,
              method,
              missingParent: true,
            }),
          })
          expect(response.status).toBe(200)
          const result = (await response.json()) as {
            denied: boolean
            message: string
          }
          expect(result.denied).toBe(true)
          expect(result.message).toMatch(
            /Brain runtime principal is unavailable\.|brain_output_authority_denied/,
          )
        }
        for (const method of ['verifyRunEntry', 'validateBrainSummaryAccess']) {
          const probe = await harness!.fetch('/binding-fault', {
            method: 'POST',
            body: JSON.stringify({
              ...run,
              kind,
              objectId,
              method,
              missingParent: false,
              diagnosticProbe: true,
              runId: 'G08_PRIVATE_DENIAL_CANARY',
            }),
          })
          expect(probe.status).toBe(200)
          const result = (await probe.json()) as {
            denied: boolean
            messages: string[]
          }
          expect(result.denied).toBe(true)
          expect(result.messages.length).toBeGreaterThan(0)
          expect(JSON.stringify(result)).not.toContain(
            'G08_PRIVATE_DENIAL_CANARY',
          )
        }
        const positive = await harness!.fetch('/binding-fault', {
          method: 'POST',
          body: JSON.stringify({
            ...run,
            kind,
            objectId,
            method: 'validateBrainSummaryAccess',
            missingParent: false,
          }),
        })
        expect(await positive.json()).toEqual({ denied: false })
        expect(
          await database!.db
            .select({ id: table.id, status: table.status })
            .from(table)
            .where(eq(table.id, run.runId)),
        ).toEqual(before)
        expect(modelRequests).toHaveLength(0)
        expect(
          await database!.db.select().from(schema.brainWriteProposal),
        ).toHaveLength(0)
      }, 90_000)
  },
)
