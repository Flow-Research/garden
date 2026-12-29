import { NodeFileSystem } from '@effect/platform-node'
import { DateTime, Effect, Layer } from 'effect'
import { FileSystem } from 'effect/FileSystem'
import { expect, layer } from '@effect/vitest'
import { g, Predicate, readBatch, writeBatch } from '@helix-db/helix-db'
import { Brain } from '../src/services/Brain.ts'
import { Kind, WorkspaceId } from '../src/domain/items.ts'
import { orgScope } from '../src/domain/scope.ts'
import { LABELS, PROPS, VECTOR_PROP } from '../src/helix/constants.ts'
import { BrainLive } from '../src/layers.ts'
import {
  HelixClient,
  makeHelixClientLayer,
} from '../src/services/HelixClient.ts'
import { EMBEDDING_DIM } from '../src/services/Embeddings.ts'
import { withTestConfig } from './helpers.ts'

const skipHelixIntegration = process.env.GARDEN_ITEST_HELIX !== '1'

const TestLive = Layer.mergeAll(
  withTestConfig(BrainLive),
  NodeFileSystem.layer,
  makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
)

const countNode = (id: number, tenantId: string) =>
  readBatch()
    .varAs(
      'node',
      g().n([id]).where(Predicate.eq(PROPS.tenantId, tenantId)).count(),
    )
    .returning(['node'])
    .toQueryRequest()

// Helix issue #1327: dropping an indexed node failed with "V2 index catalog
// corruption: active vector document has no tenant partition mapping".
layer(TestLive, { excludeTestServices: true })('helix', (it) => {
  for (const withVector of [true, false]) {
    it.effect.skipIf(skipHelixIntegration)(
      `drops a note ${withVector ? 'with' : 'without'} a vector after ensureIndexes`,
      () =>
        Effect.gen(function* () {
          const brain = yield* Brain
          const helix = yield* HelixClient
          yield* brain.ensureIndexes()
          const tenantId = `ws-delete-${crypto.randomUUID()}`
          const props = {
            [PROPS.tenantId]: tenantId,
            [PROPS.body]: 'a note to delete',
            [PROPS.label]: 'Deletable note',
            ...(withVector
              ? {
                  [VECTOR_PROP]: Array.from(
                    { length: EMBEDDING_DIM },
                    () => 0.1,
                  ),
                }
              : {}),
          }
          const created = yield* helix.run(
            writeBatch()
              .varAs('created', g().addN(LABELS.Note, props))
              .returning(['created'])
              .toQueryRequest(),
            { awaitDurability: true },
          )
          const [row] = created.created as ReadonlyArray<{ $id: number }>
          expect(row).toBeDefined()
          const id = Number(row?.$id)
          expect(
            (yield* helix.run(countNode(id, tenantId))).node,
          ).toStrictEqual(1)

          yield* helix.run(
            writeBatch()
              .varAs(
                'dropped',
                g()
                  .n([id])
                  .where(Predicate.eq(PROPS.tenantId, tenantId))
                  .drop(),
              )
              .returning(['dropped'])
              .toQueryRequest(),
            { awaitDurability: true },
          )
          expect(
            (yield* helix.run(countNode(id, tenantId))).node,
          ).toStrictEqual(0)
        }),
    )
  }

  it.effect.skipIf(skipHelixIntegration)(
    'round-trips occurredAt and updatedAt through Brain writes',
    () =>
      Effect.gen(function* () {
        const brain = yield* Brain
        const tenantId = WorkspaceId.make(`ws-dates-${crypto.randomUUID()}`)
        const occurredAt = DateTime.makeUnsafe(
          new Date('2026-12-01T10:20:30.000Z'),
        )
        const updatedAt = DateTime.makeUnsafe(
          new Date('2026-12-02T11:21:31.000Z'),
        )
        const item = yield* brain.addItem({
          tenantId,
          kind: Kind.make('note'),
          label: 'Date round-trip',
          occurredAt,
          updatedAt,
          origin: {
            actor: { _tag: 'Human' as const, userId: 'test' },
            at: DateTime.makeUnsafe(new Date()),
          },
        })
        const loaded = yield* brain.read(item.id, tenantId)
        expect(loaded?.occurredAt?.pipe(DateTime.toEpochMillis)).toBe(
          DateTime.toEpochMillis(occurredAt),
        )
        expect(loaded?.updatedAt?.pipe(DateTime.toEpochMillis)).toBe(
          DateTime.toEpochMillis(updatedAt),
        )
      }),
  )

  it.effect.skipIf(skipHelixIntegration)(
    'deletes an indexed file and its sections through deleteFile',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const brain = yield* Brain
          const fs = yield* FileSystem
          yield* brain.ensureIndexes()
          const tenantId = WorkspaceId.make(`ws-delete-${crypto.randomUUID()}`)
          const path = yield* fs.makeTempFileScoped({ suffix: '.md' })
          yield* fs.writeFileString(path, '## One\nFirst.\n## Two\nSecond.')
          const file = yield* brain.addItem({
            tenantId,
            kind: Kind.make('file'),
            label: 'Deletable file',
            body: 'file body',
            canonical: { type: 'file', value: path },
            scope: orgScope(),
            origin: {
              actor: { _tag: 'Human' as const, userId: 'test' },
              at: DateTime.makeUnsafe(new Date()),
            },
          })
          yield* brain.index(file.id, tenantId)
          const helix = yield* HelixClient
          const sectionIds = (yield* brain.sectionsOf(file.id, tenantId)).map(
            (section) => Number(section.id),
          )
          expect(sectionIds.length).toBeGreaterThan(0)

          const deleted = yield* brain.deleteFile(file.id, tenantId)
          expect(deleted?.id).toBe(file.id)
          expect(yield* brain.read(file.id, tenantId)).toBeNull()
          expect(yield* brain.sectionsOf(file.id, tenantId)).toStrictEqual([])
          for (const id of sectionIds) {
            expect((yield* helix.run(countNode(id, tenantId))).node).toBe(0)
          }
        }),
      ),
  )
})
