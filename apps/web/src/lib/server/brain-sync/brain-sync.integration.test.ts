import { randomUUID } from 'node:crypto'
import {
  WorkspaceId,
  type BrainItem,
  type BrainItemType,
} from '@garden/brain/domain'
import { LABELS } from '@garden/brain/helix'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import {
  brainSyncOutbox,
  issue,
  member,
  organization,
  project,
  team,
  teamMember,
  user,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq, sql } from 'drizzle-orm'
import { Effect, Exit } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { drainBrainSync } from './drain'
import { brainSyncKey, writeBrainSyncPerson, writeBrainTeam } from './writers'

const helixUrl = 'http://localhost:6968'
const EMBEDDING_DIM = 384

const makeBrain = (baseUrl: string) =>
  Effect.runPromise(
    Brain.pipe(
      Effect.provide(
        makeWorkerBrainLive({
          baseUrl,
          ai: {
            run: (_model: string, input: unknown) =>
              Promise.resolve({
                data: (input as { text: readonly string[] }).text.map(() =>
                  Array.from({ length: EMBEDDING_DIM }, () => 0.1),
                ),
              }),
          },
          files: { get: () => Promise.reject(new Error('unused files')) },
        }),
      ),
    ),
  )

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Brain sync against Postgres and Helix',
  () => {
    let testDb: TestDb
    let brain: BrainShape

    beforeAll(async () => {
      testDb = await startTestDb()
      brain = await makeBrain(helixUrl)
      await Effect.runPromise(brain.ensureIndexes())
    })

    afterAll(async () => {
      await testDb?.cleanup()
    })

    const drain = (
      options: {
        brain?: BrainShape
        workspaceId?: string
        batchSize?: number
        writerConcurrency?: number
        budgetMs?: number
      } = {},
    ) =>
      Effect.runPromise(
        drainBrainSync({
          db: testDb.db,
          brain: options.brain ?? brain,
          ...(options.workspaceId === undefined
            ? {}
            : { workspaceId: options.workspaceId }),
          options: {
            // One batch per call unless a test asks for the drain loop.
            budgetMs: options.budgetMs ?? 0,
            ...(options.batchSize === undefined
              ? {}
              : { batchSize: options.batchSize }),
            ...(options.writerConcurrency === undefined
              ? {}
              : { writerConcurrency: options.writerConcurrency }),
          },
        }),
      )

    /** Drains one workspace until its outbox is empty. */
    const drainAll = async (workspaceId: string) => {
      for (let round = 0; round < 10; round += 1) {
        await drain({ workspaceId })
        if ((await outbox(workspaceId)).length === 0) return
      }
      throw new Error('Brain sync outbox did not empty')
    }

    const outbox = (workspaceId: string) =>
      testDb.db
        .select()
        .from(brainSyncOutbox)
        .where(eq(brainSyncOutbox.workspaceId, workspaceId))

    const copy = (workspaceId: string, key: string, type: BrainItemType) =>
      Effect.runPromise(
        brain.readNoteByCanonicalKey({
          tenantId: WorkspaceId.make(workspaceId),
          key,
          type,
        }),
      )

    const linkLabels = async (item: BrainItem, edge: string) => {
      const neighborhood = await Effect.runPromise(
        brain.neighborhood({
          tenantId: item.tenantId,
          itemId: item.id,
          edge,
          direction: 'outgoing',
          viewer: null,
        }),
      )
      const targets = new Set(
        neighborhood.edges
          .filter((link) => link.from === item.id && link.edge === edge)
          .map((link) => link.to),
      )
      return neighborhood.items
        .filter((target) => targets.has(target.id))
        .map((target) => target.label)
        .sort()
    }

    const incomingCount = async (item: BrainItem, edge: string) => {
      const neighborhood = await Effect.runPromise(
        brain.neighborhood({
          tenantId: item.tenantId,
          itemId: item.id,
          edge,
          direction: 'incoming',
          viewer: null,
        }),
      )
      return neighborhood.edges.filter((link) => link.to === item.id).length
    }

    /** Counts every Note with this key, so duplicates show up. */
    const countNotes = async (workspaceId: string, key: string) => {
      const equals = (property: string, value: string) => ({
        eq: { left: { property }, right: { constant: { string: value } } },
      })
      const response = await fetch(`${helixUrl}/v2/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          request_type: 'read',
          query_name: 'brain.test_sync_source_key',
          query: {
            read: {
              entries: [
                {
                  query: {
                    name: 'notes',
                    root: {
                      value_map: {
                        input: {
                          nodes_where: {
                            predicate: {
                              and: {
                                predicates: [
                                  equals('$label', LABELS.Note),
                                  equals('workspace_id', workspaceId),
                                  equals('source_key', key),
                                ],
                              },
                            },
                          },
                        },
                        properties: ['label'],
                      },
                    },
                  },
                },
              ],
              returns: ['notes'],
            },
          },
        }),
      })
      expect(response.ok).toBe(true)
      const body = (await response.json()) as { notes: unknown[] }
      return body.notes.length
    }

    let issueNumber = 0
    async function seed() {
      const workspaceId = randomUUID()
      const ada = randomUUID()
      const bola = randomUUID()
      const payments = randomUUID()
      const billing = randomUUID()
      const q1 = randomUUID()
      const parent = randomUUID()
      const task = randomUUID()
      const { db } = testDb
      await db
        .insert(organization)
        .values({ id: workspaceId, name: 'Workspace', slug: workspaceId })
      await db.insert(user).values([
        { id: ada, name: 'Ada', email: `${ada}@example.test` },
        { id: bola, name: 'Bola', email: `${bola}@example.test` },
      ])
      await db.insert(member).values([
        { organizationId: workspaceId, userId: ada, role: 'owner' },
        { organizationId: workspaceId, userId: bola, role: 'member' },
      ])
      await db.insert(team).values([
        {
          id: payments,
          workspaceId,
          name: 'Payments',
          ownerUserId: ada,
          createdBy: ada,
        },
        {
          id: billing,
          workspaceId,
          name: 'Billing',
          description: 'Invoices',
          ownerUserId: ada,
          createdBy: ada,
        },
      ])
      await db.insert(teamMember).values([
        { workspaceId, teamId: payments, userId: ada, createdBy: ada },
        { workspaceId, teamId: payments, userId: bola, createdBy: ada },
      ])
      await db
        .insert(project)
        .values({ id: q1, workspaceId, title: 'Q1', description: 'Quarter' })
      issueNumber += 2
      await db.insert(issue).values([
        {
          id: parent,
          workspaceId,
          number: issueNumber - 1,
          title: 'Invoices',
          createdBy: ada,
        },
        {
          id: task,
          workspaceId,
          number: issueNumber,
          title: 'Ship invoice export',
          description: 'Export zorblaxian invoices as CSV',
          createdBy: ada,
          teamId: payments,
          parentId: parent,
          projectId: q1,
          assigneeType: 'user',
          assigneeId: bola,
        },
      ])
      return { workspaceId, ada, bola, payments, billing, q1, parent, task }
    }

    it('copies a task with its fields, scope and links, and finds it by body', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)

      const task = await copy(
        ids.workspaceId,
        brainSyncKey.task(ids.task),
        'task',
      )
      expect(task).toMatchObject({
        label: 'Ship invoice export',
        body: 'Export zorblaxian invoices as CSV',
        taskStatus: 'todo',
        scope: { kind: 'team', teamId: ids.payments },
      })
      if (task === null) throw new Error('missing task copy')
      expect(await linkLabels(task, 'BELONGS_TO')).toEqual(['Payments'])
      expect(await linkLabels(task, 'ASSIGNED_TO')).toEqual(['Bola'])
      expect(await linkLabels(task, 'SUBTASK_OF')).toEqual(['Invoices'])
      expect(await linkLabels(task, 'PART_OF')).toEqual(['Q1'])

      const bola = await copy(
        ids.workspaceId,
        personSourceKey(ids.bola),
        'person',
      )
      if (bola === null) throw new Error('missing person copy')
      expect(await linkLabels(bola, 'MEMBER_OF')).toEqual(['Payments'])
      expect(
        await copy(ids.workspaceId, brainSyncKey.team(ids.billing), 'team'),
      ).toMatchObject({ label: 'Billing', body: 'Invoices' })
      expect(
        await copy(ids.workspaceId, brainSyncKey.project(ids.q1), 'project'),
      ).toMatchObject({ label: 'Q1', body: 'Quarter', scope: { kind: 'org' } })

      const hits = await Effect.runPromise(
        brain.search({
          tenantId: WorkspaceId.make(ids.workspaceId),
          query: 'zorblaxian',
          k: 5,
          viewer: { teamIds: new Set([ids.payments]), userId: ids.bola },
        }),
      )
      expect(hits.map((hit) => hit.item.label)).toContain('Ship invoice export')
    })

    it('moves, reassigns, renames and deletes a task', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)
      const { db } = testDb
      const taskKey = brainSyncKey.task(ids.task)

      const nextProject = randomUUID()
      await db.insert(project).values({
        id: nextProject,
        workspaceId: ids.workspaceId,
        title: 'Q2',
        description: 'Next quarter',
      })
      await db
        .update(issue)
        .set({ projectId: nextProject })
        .where(eq(issue.id, ids.task))
      await drainAll(ids.workspaceId)
      const movedTask = await copy(ids.workspaceId, taskKey, 'task')
      if (movedTask === null) throw new Error('missing task copy')
      expect(await linkLabels(movedTask, 'PART_OF')).toEqual(['Q2'])

      await db
        .update(issue)
        .set({
          teamId: ids.billing,
          title: 'Ship CSV export',
          assigneeType: 'agent',
          assigneeId: randomUUID(),
          projectId: null,
          status: 'in_progress',
        })
        .where(eq(issue.id, ids.task))
      await drainAll(ids.workspaceId)
      let task = await copy(ids.workspaceId, taskKey, 'task')
      if (task === null) throw new Error('missing task copy')
      expect(task).toMatchObject({
        label: 'Ship CSV export',
        taskStatus: 'in_progress',
        scope: { kind: 'team', teamId: ids.billing },
        assigneeAgentId: expect.any(String),
      })
      expect(await linkLabels(task, 'BELONGS_TO')).toEqual(['Billing'])
      expect(await linkLabels(task, 'ASSIGNED_TO')).toEqual([])
      expect(await linkLabels(task, 'PART_OF')).toEqual([])

      await db
        .update(issue)
        .set({ teamId: null, assigneeType: 'user', assigneeId: ids.ada })
        .where(eq(issue.id, ids.task))
      await drainAll(ids.workspaceId)
      task = await copy(ids.workspaceId, taskKey, 'task')
      if (task === null) throw new Error('missing task copy')
      expect(task.scope).toEqual({ kind: 'org' })
      expect(task.assigneeAgentId).toBeUndefined()
      expect(await linkLabels(task, 'BELONGS_TO')).toEqual([])
      expect(await linkLabels(task, 'ASSIGNED_TO')).toEqual(['Ada'])

      // Deleting the parent clears the child's parent_id by cascade.
      await db.delete(issue).where(eq(issue.id, ids.parent))
      await drainAll(ids.workspaceId)
      expect(
        await copy(ids.workspaceId, brainSyncKey.task(ids.parent), 'task'),
      ).toBeNull()
      task = await copy(ids.workspaceId, taskKey, 'task')
      if (task === null) throw new Error('missing task copy')
      expect(await linkLabels(task, 'SUBTASK_OF')).toEqual([])

      await db.delete(issue).where(eq(issue.id, ids.task))
      await drainAll(ids.workspaceId)
      expect(await copy(ids.workspaceId, taskKey, 'task')).toBeNull()
      expect(await countNotes(ids.workspaceId, taskKey)).toBe(0)
    })

    it('records held time when a database transaction rejects', async () => {
      const ids = await seed()
      const failingDb = new Proxy(testDb.db, {
        get(target, property, receiver) {
          if (property === 'transaction') {
            return () => Promise.reject(new Error('transaction failed'))
          }
          return Reflect.get(target, property, receiver)
        },
      })
      const teamTimings = { pgHoldMs: 0, helixMs: 0 }
      const teamExit = await Effect.runPromiseExit(
        writeBrainTeam({
          db: failingDb,
          brain,
          workspaceId: WorkspaceId.make(ids.workspaceId),
          entityId: ids.payments,
          timings: teamTimings,
        }),
      )
      expect(Exit.isFailure(teamExit)).toBe(true)
      expect(teamTimings.pgHoldMs).toBeGreaterThan(0)

      const personTimings = { pgHoldMs: 0, helixMs: 0 }
      const personExit = await Effect.runPromiseExit(
        writeBrainSyncPerson({
          db: failingDb,
          brain,
          workspaceId: WorkspaceId.make(ids.workspaceId),
          entityId: ids.ada,
          timings: personTimings,
        }),
      )
      expect(Exit.isFailure(personExit)).toBe(true)
      expect(personTimings.pgHoldMs).toBeGreaterThan(0)
    })

    it('renames a person, removes them from a team and from the workspace', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)
      const { db } = testDb
      const bolaKey = personSourceKey(ids.bola)

      await db
        .update(user)
        .set({ name: 'Bola Ade' })
        .where(eq(user.id, ids.bola))
      await db.insert(teamMember).values({
        workspaceId: ids.workspaceId,
        teamId: ids.billing,
        userId: ids.bola,
        createdBy: ids.ada,
      })
      await drainAll(ids.workspaceId)
      let bola = await copy(ids.workspaceId, bolaKey, 'person')
      if (bola === null) throw new Error('missing person copy')
      expect(bola.label).toBe('Bola Ade')
      expect(await linkLabels(bola, 'MEMBER_OF')).toEqual([
        'Billing',
        'Payments',
      ])

      await db
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, ids.payments),
            eq(teamMember.userId, ids.bola),
          ),
        )
      await drainAll(ids.workspaceId)
      bola = await copy(ids.workspaceId, bolaKey, 'person')
      if (bola === null) throw new Error('missing person copy')
      expect(await linkLabels(bola, 'MEMBER_OF')).toEqual(['Billing'])

      // Leaving the workspace keeps the Person and removes every MEMBER_OF,
      // even though the team_member row stays until the separate fix.
      await db
        .delete(member)
        .where(
          and(
            eq(member.organizationId, ids.workspaceId),
            eq(member.userId, ids.bola),
          ),
        )
      await drainAll(ids.workspaceId)
      bola = await copy(ids.workspaceId, bolaKey, 'person')
      if (bola === null) throw new Error('missing person copy')
      expect(await linkLabels(bola, 'MEMBER_OF')).toEqual([])
      expect(await countNotes(ids.workspaceId, bolaKey)).toBe(1)

      // The task still names Bola. Its next write skips ASSIGNED_TO once,
      // logs it with a type and code, and completes the note.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await db
        .update(issue)
        .set({ title: 'Still assigned to Bola' })
        .where(eq(issue.id, ids.task))
      await drainAll(ids.workspaceId)
      const skipped = warn.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter((record) => record.event === 'brain_sync.link_skipped')
      warn.mockRestore()
      expect(skipped).toEqual([
        expect.objectContaining({
          error_type: 'MissingLinkTarget',
          code: 'assignee_not_member',
          edge: 'ASSIGNED_TO',
          target: ids.bola,
        }),
      ])
      const task = await copy(
        ids.workspaceId,
        brainSyncKey.task(ids.task),
        'task',
      )
      if (task === null) throw new Error('missing task copy')
      expect(await linkLabels(task, 'ASSIGNED_TO')).toEqual([])
      expect(await outbox(ids.workspaceId)).toEqual([])
    })

    it('renames and deletes a team and a project with their incoming links', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)
      const { db } = testDb
      const paymentsKey = brainSyncKey.team(ids.payments)
      const q1Key = brainSyncKey.project(ids.q1)

      await db
        .update(team)
        .set({ name: 'Payments Core' })
        .where(eq(team.id, ids.payments))
      await db
        .update(project)
        .set({ title: 'Q1 2027' })
        .where(eq(project.id, ids.q1))
      await drainAll(ids.workspaceId)
      expect((await copy(ids.workspaceId, paymentsKey, 'team'))?.label).toBe(
        'Payments Core',
      )
      const q1 = await copy(ids.workspaceId, q1Key, 'project')
      expect(q1?.label).toBe('Q1 2027')
      if (q1 === null) throw new Error('missing project copy')
      expect(await incomingCount(q1, 'PART_OF')).toBe(1)

      // deleteProject clears project_id first, as RESTRICT requires.
      await db.transaction(async (tx) => {
        await tx
          .update(issue)
          .set({ projectId: null })
          .where(eq(issue.projectId, ids.q1))
        await tx.delete(project).where(eq(project.id, ids.q1))
      })
      await db
        .update(issue)
        .set({ teamId: ids.billing })
        .where(eq(issue.teamId, ids.payments))
      await db.delete(team).where(eq(team.id, ids.payments))
      await drainAll(ids.workspaceId)

      expect(await countNotes(ids.workspaceId, q1Key)).toBe(0)
      expect(await countNotes(ids.workspaceId, paymentsKey)).toBe(0)
      const ada = await copy(
        ids.workspaceId,
        personSourceKey(ids.ada),
        'person',
      )
      if (ada === null) throw new Error('missing person copy')
      expect(await linkLabels(ada, 'MEMBER_OF')).toEqual([])
      const task = await copy(
        ids.workspaceId,
        brainSyncKey.task(ids.task),
        'task',
      )
      if (task === null) throw new Error('missing task copy')
      expect(await linkLabels(task, 'PART_OF')).toEqual([])
      expect(await linkLabels(task, 'BELONGS_TO')).toEqual(['Billing'])
    })

    it('writes the same graph and one node when a note drains twice', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)
      const key = brainSyncKey.task(ids.task)
      const before = await copy(ids.workspaceId, key, 'task')
      await testDb.db.execute(
        sql`insert into brain_sync_outbox (workspace_id, kind, entity_id) values (${ids.workspaceId}, 'task', ${ids.task}), (${ids.workspaceId}, 'person', ${ids.bola}), (${ids.workspaceId}, 'team', ${ids.payments})`,
      )
      await drainAll(ids.workspaceId)
      const after = await copy(ids.workspaceId, key, 'task')
      expect(after?.id).toBe(before?.id)
      if (after === null) throw new Error('missing task copy')
      for (const edge of [
        'BELONGS_TO',
        'ASSIGNED_TO',
        'SUBTASK_OF',
        'PART_OF',
      ]) {
        expect(await linkLabels(after, edge)).toHaveLength(1)
      }
      for (const countedKey of [
        key,
        personSourceKey(ids.bola),
        brainSyncKey.team(ids.payments),
        brainSyncKey.project(ids.q1),
      ]) {
        expect(await countNotes(ids.workspaceId, countedKey)).toBe(1)
      }
    })

    it('never touches another workspace', async () => {
      const first = await seed()
      const second = await seed()
      await drainAll(first.workspaceId)
      expect((await outbox(second.workspaceId)).length).toBeGreaterThan(0)
      expect(
        await copy(second.workspaceId, brainSyncKey.task(second.task), 'task'),
      ).toBeNull()
      expect(
        await countNotes(second.workspaceId, personSourceKey(second.ada)),
      ).toBe(0)
      await drainAll(second.workspaceId)
    })

    it('keeps every note while Helix is down and drains them when it returns', async () => {
      const ids = await seed()
      const downBrain = await makeBrain('http://localhost:1')
      const before = await outbox(ids.workspaceId)
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const summary = await drain({
        brain: downBrain,
        workspaceId: ids.workspaceId,
      })
      const failures = error.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter((record) => record.event === 'brain_sync.write')
      error.mockRestore()
      expect(summary).toMatchObject({
        claimed: before.length,
        done: 0,
        retried: before.length,
      })
      expect(failures[0]).toMatchObject({
        outcome: 'failed',
        error_type: 'HelixError',
        code: expect.stringMatching(/^helix_/),
      })

      const after = await outbox(ids.workspaceId)
      expect(after).toHaveLength(before.length)
      for (const note of after) {
        expect(note).toMatchObject({
          attempts: 1,
          leaseUntil: null,
          leaseToken: null,
          lastError: expect.stringMatching(/^HelixError helix_/),
        })
        const delayMinutes =
          (note.nextAttemptAt.getTime() - Date.now()) / 60_000
        expect(delayMinutes).toBeGreaterThan(1.5)
        expect(delayMinutes).toBeLessThanOrEqual(2)
      }

      // The save path never touches Helix.
      await testDb.db
        .update(issue)
        .set({ title: 'Saved while Helix was down' })
        .where(eq(issue.id, ids.task))
      await testDb.db
        .update(brainSyncOutbox)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(brainSyncOutbox.workspaceId, ids.workspaceId))
      await drainAll(ids.workspaceId)
      expect(
        (await copy(ids.workspaceId, brainSyncKey.task(ids.task), 'task'))
          ?.label,
      ).toBe('Saved while Helix was down')
    })

    it('keeps a note whose entity changes during its Brain write', async () => {
      const ids = await seed()
      await drainAll(ids.workspaceId)
      await testDb.db
        .update(team)
        .set({ name: 'Payments v2' })
        .where(eq(team.id, ids.payments))
      const editingBrain: BrainShape = {
        ...brain,
        addItem: (input, onExisting) =>
          Effect.promise(() =>
            testDb.db
              .update(team)
              .set({ name: 'Payments v3' })
              .where(eq(team.id, ids.payments)),
          ).pipe(Effect.andThen(() => brain.addItem(input, onExisting))),
      }
      await drain({ brain: editingBrain, workspaceId: ids.workspaceId })
      const [note] = await outbox(ids.workspaceId)
      expect(note).toMatchObject({
        kind: 'team',
        version: 2,
        leaseUntil: null,
        leaseToken: null,
      })
      await drainAll(ids.workspaceId)
      expect(
        (await copy(ids.workspaceId, brainSyncKey.team(ids.payments), 'team'))
          ?.label,
      ).toBe('Payments v3')
    })

    it('runs at most the writer cap at once and never claims a note twice', async () => {
      const ids = await seed()
      const active = { now: 0, max: 0 }
      const slowBrain: BrainShape = {
        ...brain,
        addItem: (input, onExisting) =>
          Effect.gen(function* () {
            active.now += 1
            active.max = Math.max(active.max, active.now)
            yield* Effect.sleep('30 millis')
            active.now -= 1
            return yield* brain.addItem(input, onExisting)
          }),
      }
      const pending = (await outbox(ids.workspaceId)).length
      const claimed = await Promise.all([
        drain({
          brain: slowBrain,
          workspaceId: ids.workspaceId,
          writerConcurrency: 2,
        }),
        drain({
          brain: slowBrain,
          workspaceId: ids.workspaceId,
          writerConcurrency: 2,
        }),
      ])
      expect(active.max).toBeLessThanOrEqual(4)
      const total = claimed[0].claimed + claimed[1].claimed
      // Nothing re-enqueues during the drain, so a note claimed by both runs
      // would push the total past the pending count.
      expect(total).toBe(pending)
      expect(await outbox(ids.workspaceId)).toEqual([])

      // An unexpired lease is not claimed again; an expired one is.
      const task = randomUUID()
      await testDb.db.execute(
        sql`insert into brain_sync_outbox (workspace_id, kind, entity_id, lease_until, lease_token) values (${ids.workspaceId}, 'task', ${task}, now() + interval '1 minute', ${randomUUID()})`,
      )
      expect((await drain({ workspaceId: ids.workspaceId })).claimed).toBe(0)
      await testDb.db
        .update(brainSyncOutbox)
        .set({ leaseUntil: new Date(Date.now() - 1_000) })
        .where(eq(brainSyncOutbox.entityId, task))
      expect(await drain({ workspaceId: ids.workspaceId })).toMatchObject({
        claimed: 1,
        done: 1,
      })
    })

    it('drains batch after batch until nothing is due, with one summary log', async () => {
      const ids = await seed()
      const pending = (await outbox(ids.workspaceId)).length
      expect(pending).toBeGreaterThan(2)
      const info = vi.spyOn(console, 'info').mockImplementation(() => {})
      const summary = await drain({
        workspaceId: ids.workspaceId,
        batchSize: 2,
        budgetMs: 60_000,
      })
      const drains = info.mock.calls
        .map(([record]) => record as Record<string, unknown>)
        .filter((record) => record.event === 'brain_sync.drain')
      info.mockRestore()
      expect(summary).toMatchObject({
        batches: Math.ceil(pending / 2),
        claimed: pending,
        done: pending,
      })
      expect(drains).toHaveLength(1)
      expect(drains[0]).toMatchObject({ batches: summary.batches })
      expect(await outbox(ids.workspaceId)).toEqual([])
    })

    it('locks shared teams in one order, so two person writers never deadlock', async () => {
      const ids = await seed()
      const { db } = testDb
      // Re-adding Bola to Payments after Billing makes the unsorted membership
      // read return the two teams in the opposite order to Ada's.
      await db
        .delete(teamMember)
        .where(
          and(
            eq(teamMember.teamId, ids.payments),
            eq(teamMember.userId, ids.bola),
          ),
        )
      await db.insert(teamMember).values([
        {
          workspaceId: ids.workspaceId,
          teamId: ids.billing,
          userId: ids.bola,
          createdBy: ids.ada,
        },
        {
          workspaceId: ids.workspaceId,
          teamId: ids.billing,
          userId: ids.ada,
          createdBy: ids.ada,
        },
        {
          workspaceId: ids.workspaceId,
          teamId: ids.payments,
          userId: ids.bola,
          createdBy: ids.ada,
        },
      ])
      // Each writer holds its first team lock long enough for the other to ask.
      const slowBrain: BrainShape = {
        ...brain,
        addItem: (input, onExisting) =>
          Effect.sleep(
            onExisting === 'return' ? '200 millis' : '0 millis',
          ).pipe(Effect.andThen(() => brain.addItem(input, onExisting))),
      }
      const write = (userId: string) =>
        Effect.runPromiseExit(
          writeBrainSyncPerson({
            db,
            brain: slowBrain,
            workspaceId: WorkspaceId.make(ids.workspaceId),
            entityId: userId,
            timings: { pgHoldMs: 0, helixMs: 0 },
          }),
        )
      const exits = await Promise.all([write(ids.ada), write(ids.bola)])
      expect(exits.map(Exit.isSuccess)).toEqual([true, true])
      for (const userId of [ids.ada, ids.bola]) {
        const person = await copy(
          ids.workspaceId,
          personSourceKey(userId),
          'person',
        )
        if (person === null) throw new Error('missing person copy')
        expect(await linkLabels(person, 'MEMBER_OF')).toEqual([
          'Billing',
          'Payments',
        ])
      }
    })

    it('removes leftover notes of a deleted workspace without writing the Brain', async () => {
      const ids = await seed()
      await testDb.db
        .delete(organization)
        .where(eq(organization.id, ids.workspaceId))
      const leftovers = await outbox(ids.workspaceId)
      expect(leftovers.length).toBeGreaterThan(0)
      expect(await drain({ workspaceId: ids.workspaceId })).toMatchObject({
        claimed: leftovers.length,
        skipped: leftovers.length,
      })
      expect(await outbox(ids.workspaceId)).toEqual([])
      expect(
        await countNotes(ids.workspaceId, brainSyncKey.task(ids.task)),
      ).toBe(0)
    })
  },
)
