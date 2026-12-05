import { NodeFileSystem } from '@effect/platform-node'
import { DateTime, Effect, Layer } from 'effect'
import { FileSystem } from 'effect/FileSystem'
import { expect, layer } from '@effect/vitest'
import { g, Predicate, readBatch } from '@helix-db/helix-db'
import { Brain, RRF_K } from '../src/services/Brain.ts'
import { Kind, WorkspaceId } from '../src/domain/items.ts'
import type { NewBrainItem } from '../src/domain/items.ts'
import {
  membersScope,
  orgScope,
  teamScope,
  userScope,
} from '../src/domain/scope.ts'
import { PROPS } from '../src/helix/constants.ts'
import { BrainLive } from '../src/layers.ts'
import {
  HelixClient,
  makeHelixClientLayer,
} from '../src/services/HelixClient.ts'
import { upsertPerson } from '../src/services/person.ts'
import { withTestConfig } from './helpers.ts'

const workspaceId = WorkspaceId.make(`ws-brain-${crypto.randomUUID()}`)

const at = DateTime.makeUnsafe(new Date())

const note = (overrides: Partial<NewBrainItem> = {}): NewBrainItem => ({
  tenantId: workspaceId,
  kind: Kind.make('file'),
  label: 'hello',
  body: 'hello world',
  origin: { actor: { _tag: 'Human' as const, userId: 'test' }, at },
  ...overrides,
})

const BrainTestLive = Layer.merge(
  withTestConfig(BrainLive),
  NodeFileSystem.layer,
)
const skipHelixIntegration = process.env.GARDEN_ITEST_HELIX !== '1'

layer(BrainTestLive, { excludeTestServices: true })('brain', (it) => {
  it.effect.skipIf(skipHelixIntegration)('adds and reads a brain item', () =>
    Effect.gen(function* () {
      const brain = yield* Brain
      const added = yield* brain.addItem(note())
      expect(added.indexed).toBe(false)
      expect(added.label).toBe('hello')
      expect(added.tenantId).toBe(workspaceId)

      const loaded = yield* brain.read(added.id, workspaceId)
      expect(loaded?.body).toBe('hello world')
      expect(loaded?.kind).toBe(Kind.make('file'))
    }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'returns an existing file without changing its owner or stored metadata',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        const canonical = {
          type: 'file',
          value: `one-file-${crypto.randomUUID()}`,
        }
        const first = yield* brain.addItem(
          note({
            canonical,
            label: 'Original',
            sizeBytes: 12,
            r2Key: 'original',
          }),
        )
        const other = yield* brain.addItem(
          note({
            canonical,
            label: 'Revision',
            sizeBytes: 25,
            r2Key: 'revision',
            origin: { actor: { _tag: 'Human', userId: 'second-member' }, at },
          }),
          'return',
        )
        expect(other.id).toBe(first.id)
        expect(other.origin).toEqual(first.origin)
        expect(other.label).toBe('Original')
        expect(other.sizeBytes).toBe(12)
        expect(other.r2Key).toBe('original')
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'treats canonical duplicates as the same item',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        const first = yield* brain.addItem(
          note({ canonical: { type: 'file', value: 'shared.md' } }),
        )
        const second = yield* brain.addItem(
          note({ canonical: { type: 'file', value: 'shared.md' } }),
        )
        expect(second.id).toBe(first.id)
        expect(second.tenantId).toBe(first.tenantId)
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'upserts one workspace-visible Person and updates its name in place',
    () =>
      Effect.gen(function* () {
        const input = {
          workspaceId: WorkspaceId.make(`ws-person-${crypto.randomUUID()}`),
          userId: crypto.randomUUID(),
        }
        const first = yield* upsertPerson({ ...input, name: 'Ada' })
        expect(first).toMatchObject({
          tenantId: input.workspaceId,
          kind: 'note',
          type: 'person',
          label: 'Ada',
          canonical: { type: 'user', value: `user:${input.userId}` },
          scope: { kind: 'org' },
          origin: { actor: { _tag: 'Human', userId: input.userId } },
        })
        expect(first.body).toBeUndefined()

        const renamed = yield* upsertPerson({ ...input, name: 'Ada Lovelace' })
        expect(renamed.id).toBe(first.id)
        expect(renamed.label).toBe('Ada Lovelace')
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'rejects reads from a different tenant',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        const added = yield* brain.addItem(note())
        const other = yield* brain.read(added.id, WorkspaceId.make('ws-other'))
        expect(other).toBeNull()
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'addText items are searchable regardless of the free-text kind',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        yield* brain.ensureIndexes()
        const added = yield* brain.addText({
          tenantId: workspaceId,
          label: 'Solarpunk decision',
          body: 'the team agreed on unified brand messaging for the solarpunk line',
          kind: Kind.make('decision'),
          summary: 'brand decision',
          actor: {
            _tag: 'Agent' as const,
            agentId: 'test-agent',
            runId: 'test-run',
          },
        })
        expect(added.kind).toBe(Kind.make('decision'))
        expect(added.indexed).toBe(true)

        const hits = yield* brain.search({
          tenantId: workspaceId,
          query: 'solarpunk brand messaging',
          k: 5,
        })
        expect(hits.some((hit) => hit.item.id === added.id)).toBe(true)
        const hit = hits.find((h) => h.item.id === added.id)
        expect(hit?.item.kind).toBe(Kind.make('decision'))
        expect(hit?.score).toBeGreaterThan(0)
        expect(hit?.score).toBeLessThanOrEqual(6 * (1 / (RRF_K + 1)))
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'converges concurrent canonical text writes on one item',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        yield* brain.ensureIndexes()
        const input = {
          tenantId: workspaceId,
          label: 'Canonical write-back',
          body: 'Use D1 for durable workflow state.',
          kind: Kind.make('decision'),
          canonical: {
            type: 'brain-write-back-claim',
            value: `write-back-${crypto.randomUUID()}`,
          },
          actor: {
            _tag: 'Agent' as const,
            agentId: 'test-agent',
            runId: 'test-run',
          },
        }
        const [first, retry] = yield* Effect.all(
          [brain.addText(input), brain.addText(input)],
          { concurrency: 'unbounded' },
        )

        expect(retry.id).toBe(first.id)
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'invalidates changed content and removes stale sections on re-index',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const brain = yield* Brain
          const fs = yield* FileSystem
          yield* brain.ensureIndexes()

          const path = yield* fs.makeTempFileScoped({
            prefix: 'garden-brain-reindex-',
            suffix: '.md',
          })
          yield* fs.writeFileString(
            path,
            [
              '## Alpha',
              'shared reindex marker alpha',
              '## Beta',
              'shared reindex marker beta',
              '## Gamma',
              'shared reindex marker gamma',
            ].join('\n'),
          )

          const item: NewBrainItem = {
            tenantId: workspaceId,
            kind: Kind.make('file'),
            label: 'reindex.md',
            canonical: { type: 'file', value: path },
            origin: {
              actor: { _tag: 'Human' as const, userId: 'test' },
              at,
            },
          }
          const added = yield* brain.addItem(item)
          const firstIndex = yield* brain.index(added.id, workspaceId)
          expect(firstIndex.indexed).toBe(true)
          expect(
            (yield* brain.sectionsOf(added.id, workspaceId))
              .map((section) => section.label)
              .sort(),
          ).toEqual(['Alpha', 'Beta', 'Gamma'])

          yield* fs.writeFileString(
            path,
            [
              '## Alpha',
              'shared reindex marker updated alpha',
              '## Beta',
              'shared reindex marker updated beta',
            ].join('\n'),
          )
          const updated = yield* brain.addItem({
            ...item,
            body: 'content changed before deferred indexing',
          })
          expect(updated.id).toBe(added.id)
          expect(updated.indexed).toBe(false)

          yield* brain.index(updated.id, workspaceId)
          const sections = yield* brain.sectionsOf(updated.id, workspaceId)
          expect(sections.map((section) => section.label).sort()).toEqual([
            'Alpha',
            'Beta',
          ])

          const hits = yield* brain.search({
            tenantId: workspaceId,
            query: 'shared reindex marker updated',
            k: 10,
          })
          expect(
            hits
              .filter((hit) => hit.item.kind === Kind.make('section'))
              .map((hit) => hit.item.label)
              .sort(),
          ).toEqual(['Alpha', 'Beta'])
        }),
      ),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'keeps a user scoped note out of another viewer results',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        yield* brain.ensureIndexes()
        const owner = { teamIds: new Set<string>(), userId: 'owner-user' }
        const stranger = { teamIds: new Set<string>(), userId: 'other-user' }
        const added = yield* brain.addText({
          tenantId: workspaceId,
          label: 'Private note',
          body: 'the secret solarpunk roadmap stays with the owner',
          scope: { kind: 'user', userId: 'owner-user' },
          actor: { _tag: 'Agent' as const, agentId: 'agent', runId: 'run' },
        })
        expect(added.scope).toEqual({ kind: 'user', userId: 'owner-user' })

        const ownerHits = yield* brain.search({
          tenantId: workspaceId,
          query: 'secret solarpunk roadmap',
          k: 5,
          viewer: owner,
        })
        expect(ownerHits.some((hit) => hit.item.id === added.id)).toBe(true)

        const strangerHits = yield* brain.search({
          tenantId: workspaceId,
          query: 'secret solarpunk roadmap',
          k: 5,
          viewer: stranger,
        })
        expect(strangerHits.some((hit) => hit.item.id === added.id)).toBe(false)

        expect(yield* brain.read(added.id, workspaceId, stranger)).toBeNull()
        expect((yield* brain.read(added.id, workspaceId, owner))?.id).toBe(
          added.id,
        )
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'limits note search and graph reads to listed members and updates access in place',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        const helix = yield* HelixClient
        yield* brain.ensureIndexes()
        const tenantId = WorkspaceId.make(`ws-members-${crypto.randomUUID()}`)
        const actor = { _tag: 'Human' as const, userId: 'u1' }
        const viewer = (userId: string | undefined) => ({
          teamIds: new Set<string>(),
          userId,
        })
        const fields = {
          tenantId,
          kind: Kind.make('note'),
          label: 'Kestrel',
          body: 'The solarpunk roadmap includes a rooftop garden.',
          canonical: { type: 'note', value: 'scope-test-note' },
        }
        const scope = membersScope([
          'u1',
          'u2',
          ...Array.from({ length: 498 }, (_, index) => `member-${index}`),
        ])
        const added = yield* brain.addText({ ...fields, actor, scope })
        expect(added.scope).toEqual(scope)

        for (const userId of ['u1', 'u2', 'u3', undefined]) {
          const findHit = (query: string) =>
            brain
              .search({ tenantId, query, k: 5, viewer: viewer(userId) })
              .pipe(
                Effect.map((hits) =>
                  hits.find((hit) => hit.item.id === added.id),
                ),
              )
          const bodyHit = yield* findHit('solarpunk roadmap')
          const labelHit = yield* findHit('Kestrel')
          const isMember = userId === 'u1' || userId === 'u2'
          const expectedId = isMember ? added.id : undefined
          expect(bodyHit?.item.id).toBe(expectedId)
          expect(labelHit?.item.id).toBe(expectedId)
          // The label-only term matches both the semantic and label lists.
          expect(labelHit?.score ?? 0).toBeCloseTo(
            isMember ? 2 / (RRF_K + 1) : 0,
            8,
          )
        }
        expect(yield* brain.read(added.id, tenantId, viewer('u3'))).toBeNull()

        const orgItem = yield* brain.addItem(
          note({ tenantId, scope: orgScope() }),
        )
        const edge = 'RELATED_TO'
        yield* brain.linkItems({
          tenantId,
          from: orgItem.id,
          to: added.id,
          edge,
          actor,
        })
        const readNeighborhood = (userId: string) =>
          brain.neighborhood({
            tenantId,
            itemId: orgItem.id,
            viewer: viewer(userId),
          })
        const memberGraph = yield* readNeighborhood('u1')
        expect(memberGraph.items.map((item) => item.id)).toEqual([
          orgItem.id,
          added.id,
        ])
        expect(memberGraph.edges).toMatchObject([
          { from: orgItem.id, to: added.id, edge },
        ])
        const otherGraph = yield* readNeighborhood('u3')
        expect(otherGraph.items.map((item) => item.id)).toEqual([orgItem.id])
        expect(otherGraph.edges).toEqual([])

        const narrowed = yield* brain.addItem({
          ...fields,
          origin: { actor, at },
          scope: membersScope(['u2']),
        })
        expect(narrowed.id).toBe(added.id)
        expect(yield* brain.read(added.id, tenantId, viewer('u1'))).toBeNull()
        expect((yield* brain.read(added.id, tenantId, viewer('u2')))?.id).toBe(
          added.id,
        )

        const shared = yield* brain.addItem({
          ...fields,
          origin: { actor, at },
          scope: orgScope(),
        })
        expect(shared.id).toBe(added.id)
        for (const userId of ['u1', 'u2', 'u3', undefined]) {
          expect(
            (yield* brain.read(added.id, tenantId, viewer(userId)))?.id,
          ).toBe(added.id)
        }

        const raw = yield* helix.run(
          readBatch()
            .varAs(
              'note',
              g()
                .n([Number(added.id)])
                .where(Predicate.eq(PROPS.tenantId, tenantId))
                .valueMap([PROPS.scopeKind, PROPS.scopeUserIds]),
            )
            .returning(['note'])
            .toQueryRequest(),
        )
        expect(raw.note).toStrictEqual([{ scope_kind: 'org' }])
      }).pipe(
        Effect.provide(
          makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
        ),
      ),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'applies file scope changes to every indexed section without reindexing',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const brain = yield* Brain
          const fs = yield* FileSystem
          yield* brain.ensureIndexes()
          const tenantId = WorkspaceId.make(
            `ws-file-scope-${crypto.randomUUID()}`,
          )
          const path = yield* fs.makeTempFileScoped({
            prefix: 'garden-brain-members-',
            suffix: '.md',
          })
          yield* fs.writeFileString(
            path,
            '## First section\nShared project notes.\n## Second section\nShared project decisions.',
          )
          const item = note({
            tenantId,
            label: 'Scoped file',
            canonical: { type: 'file', value: path },
            scope: membersScope(['u1', 'u2']),
          })
          const file = yield* brain.addItem(item)
          yield* brain.index(file.id, tenantId)
          const viewers = [
            { teamIds: new Set<string>(), userId: 'u1' },
            { teamIds: new Set<string>(), userId: 'u2' },
            { teamIds: new Set(['t1']), userId: 'u3' },
          ]
          const sections = yield* brain.sectionsOf(
            file.id,
            tenantId,
            viewers[0],
          )
          expect(sections.map((section) => section.scope)).toEqual([
            item.scope,
            item.scope,
          ])
          const ids = sections.map((section) => section.id)
          const transitions = [
            { scope: teamScope('t1'), allowed: ['u3'] },
            { scope: userScope('u1'), allowed: ['u1'] },
            { scope: orgScope(), allowed: ['u1', 'u2', 'u3'] },
            { scope: membersScope(['u2']), allowed: ['u2'] },
          ]
          for (const { scope, allowed } of transitions) {
            const updated = yield* brain.addItem({ ...item, scope })
            expect(updated).toMatchObject({ id: file.id, scope })
            for (const viewer of viewers) {
              const canRead = allowed.includes(viewer.userId)
              const linked = yield* brain.sectionsOf(file.id, tenantId, viewer)
              expect(linked.map((section) => section.id).sort()).toEqual(
                canRead ? [...ids].sort() : [],
              )
              expect(linked.map((section) => section.scope)).toEqual(
                canRead ? ids.map(() => scope) : [],
              )
              const hits = yield* brain.search({
                tenantId,
                viewer,
                query: 'shared project',
                k: 5,
              })
              expect(
                hits
                  .filter((hit) => ids.includes(hit.item.id))
                  .map((hit) => hit.item.id)
                  .sort(),
              ).toEqual(canRead ? [...ids].sort() : [])
            }
          }
        }),
      ),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'shows an org note to every viewer',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        yield* brain.ensureIndexes()
        const added = yield* brain.addText({
          tenantId: workspaceId,
          label: 'Shared note',
          body: 'the quixotic harbor manifest belongs to the whole org',
          actor: { _tag: 'Agent' as const, agentId: 'agent', runId: 'run' },
        })
        expect(added.scope).toEqual({ kind: 'org' })

        for (const userId of ['owner-user', 'other-user', undefined] as const) {
          const hits = yield* brain.search({
            tenantId: workspaceId,
            query: 'quixotic harbor manifest',
            k: 5,
            viewer: { teamIds: new Set<string>(), userId },
          })
          expect(hits.some((hit) => hit.item.id === added.id)).toBe(true)
        }
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'returns k visible notes when a higher-ranked invisible note matches',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        yield* brain.ensureIndexes()
        const token = `zephyrous-quokka-${crypto.randomUUID()}`
        const stranger = { teamIds: new Set<string>(), userId: 'other-user' }

        const hidden = yield* brain.addText({
          tenantId: workspaceId,
          label: 'Private protocol',
          body: `the ${token} protocol ${token} ${token} ${token} ${token}`,
          scope: { kind: 'user', userId: 'owner-user' },
          actor: { _tag: 'Agent' as const, agentId: 'agent', runId: 'run' },
        })
        for (let index = 0; index < 5; index += 1) {
          yield* brain.addText({
            tenantId: workspaceId,
            label: `Shared protocol ${index}`,
            body: `quarterly planning notes and travel receipts while mentioning the ${token} protocol once`,
            actor: { _tag: 'Agent' as const, agentId: 'agent', runId: 'run' },
          })
        }

        const strangerHits = yield* brain.search({
          tenantId: workspaceId,
          query: `the ${token} protocol`,
          k: 5,
          viewer: stranger,
        })

        expect(strangerHits).toHaveLength(5)
        expect(strangerHits.some((hit) => hit.item.id === hidden.id)).toBe(
          false,
        )
        expect(
          strangerHits.every((hit) => hit.item.scope?.kind !== 'user'),
        ).toBe(true)
      }),
  )
})
