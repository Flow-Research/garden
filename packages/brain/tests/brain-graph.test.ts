import type { QueryRequest } from '@helix-db/helix-db'
import { DateTime, Effect, Exit } from 'effect'
import { expect, it } from '@effect/vitest'
import {
  g,
  Predicate,
  PropertyProjection,
  PropertyValue,
  readBatch,
  writeBatch,
} from '@helix-db/helix-db'
import {
  EDGES,
  LABELS,
  PROPS,
  QUERY,
  SOURCE_KEY_PROP,
} from '../src/helix/constants.ts'
import {
  CORE_ITEM_TYPES,
  ItemId,
  Kind,
  WorkspaceId,
  type BrainItemType,
} from '../src/domain/items.ts'
import { CORE_RELATIONSHIPS } from '../src/domain/relationships.ts'
import { membersScope, orgScope } from '../src/domain/scope.ts'
import { HelixError, MeetingNotesTooLarge } from '../src/errors.ts'
import { Brain, makeBrain } from '../src/services/Brain.ts'
import type { BrainShape } from '../src/services/Brain.ts'
import { Chunker, type Chunk } from '../src/services/Chunker.ts'
import { Embeddings } from '../src/services/Embeddings.ts'
import { Extractor } from '../src/services/ExtractorService.ts'
import {
  HelixClient,
  makeHelixClientLayer,
  type HelixClientShape,
  type QueryResponse,
  type RunOptions,
} from '../src/services/HelixClient.ts'
import { RawFileStore } from '../src/services/RawFileStore.ts'
import { upsertPerson } from '../src/services/person.ts'

const tenantId = WorkspaceId.make('ws-graph')
const storedOrigin = JSON.stringify({
  actor: { _tag: 'Human', userId: 'test-user' },
  at: '2026-01-01T00:00:00.000Z',
})
const skipHelixIntegration = process.env.GARDEN_ITEST_HELIX !== '1'

const itemRow = (
  id: number,
  label: string,
  kind = 'decision',
  type?: string,
) => ({
  $id: id,
  workspace_id: tenantId,
  kind,
  label,
  indexed: false,
  origin: storedOrigin,
  ...(type === undefined ? {} : { type }),
})

type HelixCall = {
  readonly request: QueryRequest
  readonly options?: RunOptions
}

type IndexFixture = {
  readonly title: string
  readonly body: string
  readonly chunks?: readonly Chunk[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const atPath = (
  value: unknown,
  path: readonly (number | string)[],
): unknown => {
  let current = value
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
      continue
    }
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

const writtenPropertyNames = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(writtenPropertyNames)
  if (!isRecord(value)) return []
  const setProperty = value.set_property
  const currentName =
    isRecord(setProperty) && typeof setProperty.name === 'string'
      ? [setProperty.name]
      : []
  return [...currentName, ...Object.values(value).flatMap(writtenPropertyNames)]
}

const parseRequest = (request: QueryRequest): unknown => {
  const parsed: unknown = JSON.parse(request.toJsonString())
  return parsed
}

/** Provides unused services so graph tests can use a supplied Helix client. */
const testBrainWithClient = (
  helix: HelixClientShape,
  indexFixture?: IndexFixture,
  duringEmbed?: () => Effect.Effect<void, unknown>,
) =>
  makeBrain.pipe(
    Effect.provideService(HelixClient, HelixClient.of(helix)),
    Effect.provideService(
      Embeddings,
      Embeddings.of({
        dim: 384,
        embed: (texts) =>
          Effect.gen(function* () {
            if (duringEmbed !== undefined) {
              yield* duringEmbed().pipe(Effect.orDie)
            }
            return indexFixture === undefined
              ? []
              : texts.map(() =>
                  Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
                )
          }),
      }),
    ),
    Effect.provideService(
      Chunker,
      Chunker.of({ chunk: () => Effect.succeed(indexFixture?.chunks ?? []) }),
    ),
    Effect.provideService(
      Extractor,
      Extractor.of({
        extract: () => Effect.die('unused extractor'),
        extractFromBytes: () =>
          indexFixture === undefined
            ? Effect.die('unused extractor')
            : Effect.succeed({
                path: 'source.txt',
                title: indexFixture.title,
                body: indexFixture.body,
                format: 'text' as const,
              }),
      }),
    ),
    Effect.provideService(
      RawFileStore,
      RawFileStore.of({
        read: () =>
          indexFixture === undefined
            ? Effect.die('unused file store')
            : Effect.succeed(new Uint8Array()),
      }),
    ),
  )

const testBrain = (
  respond: (request: QueryRequest) => QueryResponse,
  calls: HelixCall[],
  indexFixture?: IndexFixture,
  duringEmbed?: () => Effect.Effect<void, unknown>,
) =>
  testBrainWithClient(
    {
      run: (request, options) => {
        calls.push({
          request,
          ...(options === undefined ? {} : { options }),
        })
        return Effect.succeed(respond(request))
      },
    },
    indexFixture,
    duringEmbed,
  )

for (const character of ['\n', 'é']) {
  it.effect(
    'rejects oversized serialized Drive notes before writing to Helix',
    () =>
      Effect.gen(function* () {
        const calls: HelixCall[] = []
        const brain = yield* testBrain(() => ({}), calls)
        const body = character.repeat(9 * 1024 * 1024)
        expect(body.length).toBeLessThan(16 * 1024 * 1024)
        const error = yield* Effect.flip(
          brain.addItem(
            {
              tenantId,
              kind: Kind.make('note'),
              type: 'document',
              label: 'Notes',
              body,
              canonical: { type: 'gdrive', value: 'gdrive:oversized' },
              scope: membersScope(['reader']),
              origin: {
                actor: { _tag: 'Human', userId: 'reader' },
                at: yield* DateTime.now,
              },
            },
            { ifRevision: 'last-saved' },
          ),
        )
        expect(error).toBeInstanceOf(MeetingNotesTooLarge)
        if (!(error instanceof MeetingNotesTooLarge)) return
        expect(error.limitBytes).toBe(16 * 1024 * 1024)
        expect(error.requestBytes).toBeGreaterThan(error.limitBytes)
        expect(calls).toEqual([])
      }),
  )
}

it.effect.skipIf(skipHelixIntegration)(
  'reads and deletes only workspace Drive notes at the current revision',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-notes-${crypto.randomUUID()}`)
      const at = yield* DateTime.now
      const input = {
        tenantId,
        kind: Kind.make('note'),
        type: 'document' as const,
        label: 'Meeting notes',
        body: 'Line one\nLine two',
        canonical: { type: 'gdrive', value: `gdrive:${crypto.randomUUID()}` },
        scope: membersScope(['reader', 'guest']),
        origin: { actor: { _tag: 'Human' as const, userId: 'reader' }, at },
      }
      const created = yield* brain.addItem(input, { ifRevision: null })
      expect(created.revision).toBeDefined()
      expect(
        yield* brain.readNoteByCanonicalKey({
          tenantId: tenantId,
          key: input.canonical.value,
          type: 'document',
          canonicalType: 'gdrive',
        }),
      ).toEqual(created)
      expect(
        yield* brain.readNoteByCanonicalKey({
          tenantId: WorkspaceId.make('another-workspace'),
          key: input.canonical.value,
          type: 'document',
          canonicalType: 'gdrive',
        }),
      ).toBeNull()
      expect(
        yield* brain.readNoteByCanonicalKey({
          tenantId: tenantId,
          key: 'user:reader',
          type: 'document',
          canonicalType: 'gdrive',
        }),
      ).toBeNull()

      const uploaded = yield* brain.addItem(
        { ...input, kind: Kind.make('file'), r2Key: 'brain/uploaded.txt' },
        { ifRevision: null },
      )
      const otherDocument = yield* brain.addItem(
        { ...input, canonical: { type: 'file', value: 'upload:notes' } },
        { ifRevision: null },
      )
      const person = yield* brain.addItem(
        {
          ...input,
          type: 'person',
          canonical: { type: 'gdrive', value: `gdrive:${crypto.randomUUID()}` },
        },
        { ifRevision: null },
      )
      const reservedKey = yield* Effect.flip(
        brain.addItem(
          {
            ...input,
            canonical: { type: 'file', value: `gdrive:${crypto.randomUUID()}` },
          },
          { ifRevision: null },
        ),
      )
      expect(reservedKey).toMatchObject({
        _tag: 'HelixError',
        message: 'invalid brain item',
      })
      expect(String(reservedKey.cause)).toContain(
        'canonical value prefix gdrive: is reserved for canonical types gdrive, gdrive_approved',
      )
      const differentSource = yield* brain.addItem(
        {
          ...input,
          canonical: { type: 'file', value: `upload:${crypto.randomUUID()}` },
        },
        { ifRevision: null },
      )
      const legacyKey = `gdrive:${crypto.randomUUID()}`
      const legacyRevision = crypto.randomUUID()
      yield* helix.run(
        writeBatch()
          .varAs(
            'created',
            g().addN(LABELS.Note, {
              [PROPS.tenantId]: tenantId,
              [PROPS.kind]: 'note',
              [PROPS.type]: 'document',
              [PROPS.label]: 'Legacy Drive file',
              [PROPS.body]: 'legacy body',
              [PROPS.origin]: storedOrigin,
              [PROPS.canonicalType]: 'file',
              [PROPS.canonicalValue]: legacyKey,
              [SOURCE_KEY_PROP]: legacyKey,
              [PROPS.revision]: legacyRevision,
              [PROPS.scopeKind]: 'members',
              [PROPS.scopeUserIds]: PropertyValue.stringArray([
                'reader',
                'guest',
              ]),
            }),
          )
          .returning(['created'])
          .toQueryRequest(),
        { awaitDurability: true },
      )
      const legacyDriveFile = yield* brain.readNoteByCanonicalKey({
        tenantId,
        key: legacyKey,
        type: 'document',
      })
      expect(legacyDriveFile).not.toBeNull()
      if (legacyDriveFile === null) return
      const conflict = expect.objectContaining({ _tag: 'WriteConflict' })
      for (const item of [
        uploaded,
        otherDocument,
        person,
        differentSource,
        legacyDriveFile,
      ]) {
        expect(
          yield* Effect.flip(
            brain.deleteMeetingNotes({
              tenantId,
              itemId: item.id,
              ifRevision: item.revision ?? '',
            }),
          ),
        ).toEqual(conflict)
        expect(yield* brain.read(item.id, tenantId, null)).toEqual(item)
      }
      expect(
        yield* brain.readNoteByCanonicalKey({
          tenantId,
          key: differentSource.canonical?.value ?? '',
          type: 'document',
        }),
      ).toEqual(differentSource)
      for (const item of [
        otherDocument,
        person,
        differentSource,
        legacyDriveFile,
      ]) {
        expect(
          yield* brain.readNoteByCanonicalKey({
            tenantId: tenantId,
            key: item.canonical?.value ?? '',
            type: 'document',
            canonicalType: 'gdrive',
          }),
        ).toBeNull()
      }
      const meeting = yield* brain.addItem({
        ...input,
        type: 'meeting',
        canonical: { type: 'gcal', value: `gcal:${crypto.randomUUID()}` },
      })
      yield* brain.linkItems({
        tenantId,
        from: meeting.id,
        to: created.id,
        edge: 'HAS_NOTES',
        actor: { _tag: 'Human', userId: 'reader' },
      })
      // neighborhood() drops edges to missing items, so read the raw edges.
      const notesEdges = () =>
        helix
          .run(
            readBatch()
              .varAs(
                'edges',
                g()
                  .n([Number(meeting.id)])
                  .outE('HAS_NOTES')
                  .project([PropertyProjection.renamed('$id', 'id')]),
              )
              .returning(['edges'])
              .toQueryRequest(),
          )
          .pipe(Effect.map((result) => result.edges))
      expect(yield* notesEdges()).toHaveLength(1)
      const updated = yield* brain.addItem(
        { ...input, body: 'Edited notes', scope: membersScope(['reader']) },
        { ifRevision: created.revision ?? '' },
      )
      expect(updated.id).toBe(created.id)
      const deletion = { tenantId, itemId: created.id }
      expect(
        yield* Effect.flip(
          brain.deleteMeetingNotes({
            ...deletion,
            ifRevision: created.revision ?? '',
          }),
        ),
      ).toEqual(conflict)
      expect(
        yield* Effect.flip(
          brain.deleteMeetingNotes({
            ...deletion,
            tenantId: WorkspaceId.make('another-workspace'),
            ifRevision: updated.revision ?? '',
          }),
        ),
      ).toEqual(conflict)
      yield* brain.deleteMeetingNotes({
        ...deletion,
        ifRevision: updated.revision ?? '',
      })
      expect(yield* brain.read(created.id, tenantId, null)).toBeNull()
      expect(
        yield* brain.readNoteByCanonicalKey({
          tenantId: tenantId,
          key: input.canonical.value,
          type: 'document',
          canonicalType: 'gdrive',
        }),
      ).toBeNull()
      expect(yield* notesEdges()).toEqual([])
      expect(yield* brain.read(uploaded.id, tenantId, null)).toEqual(uploaded)
      yield* brain.deleteFile(uploaded.id, tenantId)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect('indexes extracted fields without rewriting item metadata', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const fileRow = {
      ...itemRow(1, 'Original label', 'file'),
      type: 'task',
      task_status: 'in_progress',
      assignee_agent_id: 'agent-1',
      summary: 'Original summary',
      r2_key: 'brain/workspaces/ws-graph/source.txt',
      canonical_type: 'file',
      canonical_value: 'source.txt',
      scope_kind: 'user',
      scope_id: 'owner-1',
    }
    const brain = yield* testBrain(
      (request) => {
        const serialized = request.toJsonString()
        if (serialized.includes('"query_name":"brain.read"')) {
          return { item: [fileRow] }
        }
        if (serialized.includes('"query_name":"brain.sections_of"')) {
          return { existing: [] }
        }
        if (serialized.includes('"query_name":"brain.index"')) {
          return { file: [fileRow], stale_sections: [] }
        }
        return {}
      },
      calls,
      { title: 'Extracted title', body: 'Extracted body' },
    )

    yield* brain.index(ItemId.make('1'), tenantId)

    const fileWrite = calls
      .map(({ request }) => parseRequest(request))
      .find(
        (request) =>
          atPath(request, ['query_name']) === 'brain.index' &&
          atPath(request, ['query', 'write', 'returns', 0]) === 'file',
      )
    if (fileWrite === undefined) throw new Error('missing file index write')

    expect(writtenPropertyNames(fileWrite).sort()).toEqual(
      [
        'body',
        'summary',
        'index_status',
        'index_error',
        'embedding',
        'indexed',
      ].sort(),
    )
  }),
)

it.effect('preserves a summary changed while indexing', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const fileRow = {
      ...itemRow(1, 'Original label', 'file'),
      summary: 'Original summary',
      r2_key: 'brain/workspaces/ws-graph/source.txt',
      canonical_type: 'file',
      canonical_value: 'source.txt',
    }
    const brainRef: { current: BrainShape | undefined } = {
      current: undefined,
    }
    const service = yield* testBrain(
      (request) => {
        const serialized = request.toJsonString()
        if (serialized.includes('"query_name":"brain.read"')) {
          return { item: [fileRow] }
        }
        if (serialized.includes('"query_name":"brain.sections_of"')) {
          return { existing: [] }
        }
        if (serialized.includes('"query_name":"brain.update_item_metadata"')) {
          fileRow.summary = 'Updated during indexing'
          return { updated: [fileRow] }
        }
        if (serialized.includes('"query_name":"brain.index"')) {
          return { file: [fileRow], stale_sections: [] }
        }
        return {}
      },
      calls,
      { title: 'Extracted title', body: 'Extracted body' },
      () =>
        Effect.gen(function* () {
          const brain = brainRef.current
          if (brain === undefined) {
            return yield* Effect.die('Brain service is not ready')
          }
          yield* brain.updateItemMetadata({
            tenantId,
            itemId: ItemId.make('1'),
            kind: Kind.make('file'),
            summary: 'Updated during indexing',
          })
        }),
    )
    brainRef.current = service

    const indexed = yield* service.index(ItemId.make('1'), tenantId)

    expect(indexed.summary).toBe('Updated during indexing')
    const fileWrite = calls
      .map(({ request }) => parseRequest(request))
      .find((request) => atPath(request, ['query_name']) === 'brain.index')
    if (fileWrite === undefined) throw new Error('missing file index write')
    const entries = atPath(fileWrite, ['query', 'write', 'entries'])
    if (!Array.isArray(entries)) throw new Error('missing index write entries')
    expect(
      writtenPropertyNames(entries[0]).filter((name) => name === 'summary'),
    ).toEqual([])
    expect(
      writtenPropertyNames(entries[1]).filter((name) => name === 'summary'),
    ).toEqual(['summary'])
    expect(JSON.stringify(entries[1])).toContain(
      '"is_null":{"property":"summary"}',
    )
  }),
)

it.effect('uses the extracted title when the stored summary is empty', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const fileRow: Record<string, unknown> = {
      ...itemRow(1, 'Original label', 'file'),
      r2_key: 'brain/workspaces/ws-graph/source.txt',
      canonical_type: 'file',
      canonical_value: 'source.txt',
    }
    const brain = yield* testBrain(
      (request) => {
        const serialized = request.toJsonString()
        if (serialized.includes('"query_name":"brain.read"')) {
          return { item: [fileRow] }
        }
        if (serialized.includes('"query_name":"brain.sections_of"')) {
          return { existing: [] }
        }
        if (serialized.includes('"query_name":"brain.index"')) {
          if (serialized.includes('"is_null":{"property":"summary"}')) {
            fileRow.summary = 'Extracted title'
          }
          return { file: [fileRow], stale_sections: [] }
        }
        return {}
      },
      calls,
      { title: 'Extracted title', body: 'Extracted body' },
    )

    const indexed = yield* brain.index(ItemId.make('1'), tenantId)

    expect(indexed.summary).toBe('Extracted title')
    const indexWrite = calls
      .map(({ request }) => parseRequest(request))
      .find((request) => atPath(request, ['query_name']) === 'brain.index')
    if (indexWrite === undefined) throw new Error('missing file index write')
    const entries = atPath(indexWrite, ['query', 'write', 'entries'])
    if (!Array.isArray(entries)) throw new Error('missing index write entries')
    expect(
      writtenPropertyNames(entries[0]).filter((name) => name === 'summary'),
    ).toEqual([])
    expect(
      writtenPropertyNames(entries[1]).filter((name) => name === 'summary'),
    ).toEqual(['summary'])
    expect(JSON.stringify(entries[1])).toContain(
      '"is_null":{"property":"summary"}',
    )
    expect(JSON.stringify(entries[1])).toContain('"string":"Extracted title"')
  }),
)

it.effect('records an append-only mention observation on its source edge', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        source: [itemRow(1, 'Source')],
        recorded: [itemRow(1, 'Source')],
      }),
      calls,
    )
    const observation = yield* brain.observeMention({
      tenantId,
      itemId: ItemId.make('1'),
      span: { start: 12, end: 18 },
      text: 'Garden',
      actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
    })

    expect(observation.text).toBe('Garden')
    expect(observation.span).toEqual({ start: 12, end: 18 })
    expect(observation.origin.fromItem).toBe(ItemId.make('1'))
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options?.awaitDurability).toBe(true)
    const request = calls[0]?.request.toJsonString() ?? ''
    expect(request).toContain('"query_name":"brain.observe_mention"')
    expect(request).toContain('"add_e"')
    expect(request).toContain('"label":"MENTIONS"')
    expect(request).toContain('"mention_text"')
    expect(request).not.toContain('"add_n"')
  }),
)

it.effect(
  'updates audit metadata without invalidating indexed source content',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const indexedRow = {
        ...itemRow(1, 'Partner brief', 'partner-brief'),
        summary: 'Acme partnership plan and named owners.',
        indexed: true,
        body: 'Acme and Alice will launch the Atlas project.',
      }
      const brain = yield* testBrain(
        (request) =>
          request.toJsonString().includes('brain.update_item_metadata')
            ? { updated: [indexedRow] }
            : { item: [indexedRow] },
        calls,
      )

      const updated = yield* brain.updateItemMetadata({
        tenantId,
        itemId: ItemId.make('1'),
        kind: Kind.make('partner-brief'),
        summary: 'Acme partnership plan and named owners.',
      })

      expect(updated.kind).toBe(Kind.make('partner-brief'))
      expect(updated.summary).toBe('Acme partnership plan and named owners.')
      expect(updated.indexed).toBe(true)
      expect(updated.body).toBe('Acme and Alice will launch the Atlas project.')
      expect(calls).toHaveLength(2)
      expect(calls[0]?.options?.awaitDurability).toBe(true)
      const request = calls[0]?.request.toJsonString() ?? ''
      expect(request).toContain('"query_name":"brain.update_item_metadata"')
      expect(request).toContain('"name":"kind"')
      expect(request).toContain('"name":"summary"')
      expect(request).not.toContain('"name":"indexed"')
      expect(request).not.toContain('"name":"body"')
      expect(request).not.toContain('"name":"embedding"')
    }),
)

it.effect('replaces type-specific properties on typed canonical updates', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const updatedRow = {
      ...itemRow(1, 'Garden issue', 'issue'),
      type: 'task',
      task_status: 'done',
    }
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('"query_name":"brain.index"')
          ? { updated: [updatedRow] }
          : { item: [updatedRow] },
      calls,
    )

    const updated = yield* brain.addItem({
      tenantId,
      kind: Kind.make('issue'),
      type: 'task',
      label: 'Garden issue',
      taskStatus: 'done',
      canonical: { type: 'garden-issue', value: 'issue-1' },
      origin: {
        actor: { _tag: 'Human', userId: 'test-user' },
        at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00.000Z')),
      },
    })

    expect(updated.type).toBe('task')
    expect(updated.taskStatus).toBe('done')
    expect(updated.assigneeAgentId).toBeUndefined()
    const request = calls[0]?.request.toJsonString() ?? ''
    expect(request.match(/"remove_property"/g)).toHaveLength(3)
    expect(request).toContain('"name":"attendee_user_ids"')
    expect(request).toContain('"name":"task_status"')
    expect(request).toContain('"name":"assignee_agent_id"')
  }),
)

it.effect('preserves task properties when a canonical update omits type', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const existingRow = {
      ...itemRow(1, 'Garden issue', 'issue'),
      type: 'task',
      task_status: 'in_progress',
      assignee_agent_id: 'agent-1',
    }
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('"query_name":"brain.index"')
          ? { updated: [existingRow] }
          : { item: [existingRow] },
      calls,
    )

    const updated = yield* brain.addItem({
      tenantId,
      kind: Kind.make('issue'),
      label: 'Garden issue',
      canonical: { type: 'garden-issue', value: 'issue-1' },
      origin: {
        actor: { _tag: 'Human', userId: 'test-user' },
        at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00.000Z')),
      },
    })

    expect(updated.type).toBe('task')
    expect(updated.taskStatus).toBe('in_progress')
    expect(updated.assigneeAgentId).toBe('agent-1')
    expect(calls[0]?.request.toJsonString()).not.toContain('"remove_property"')
  }),
)

it.effect('writes a members scope as a string array without a scalar id', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const row = {
      ...itemRow(1, 'Members note', 'note'),
      scope_kind: 'members',
      scope_user_ids: ['u1', 'u2'],
    }
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('"query_name":"brain.index"')
          ? { created: [row] }
          : { item: [row] },
      calls,
    )
    const scope = membersScope(['u2', 'u1', 'u2'])
    const added = yield* brain.addItem({
      tenantId,
      kind: Kind.make('note'),
      label: 'Members note',
      origin: {
        actor: { _tag: 'Human', userId: 'test-user' },
        at: yield* DateTime.now,
      },
      scope,
    })

    expect(added.scope).toEqual(scope)
    const request = calls[0]?.request.toJsonString() ?? ''
    expect(request).toContain('["scope_kind",{"value":{"string":"members"}}]')
    expect(request).toContain(
      '["scope_user_ids",{"value":{"string_array":["u1","u2"]}}]',
    )
    expect(request).not.toContain('"scope_id"')
  }),
)

it.effect(
  'rejects oversized members scopes before Helix or embedding work',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      let embeddingCalls = 0
      const brain = yield* testBrain(
        () => ({}),
        calls,
        undefined,
        () =>
          Effect.sync(() => {
            embeddingCalls++
          }),
      )
      const input = {
        tenantId,
        label: 'Oversized scope',
        body: 'Body',
        scope: {
          kind: 'members' as const,
          userIds: Array.from({ length: 501 }, (_, index) => `u${index}`),
        },
      }
      const actor = { _tag: 'Human' as const, userId: 'test-user' }
      const itemError = yield* Effect.flip(
        brain.addItem({
          ...input,
          kind: Kind.make('note'),
          origin: { actor, at: yield* DateTime.now },
        }),
      )
      const textError = yield* Effect.flip(brain.addText({ ...input, actor }))

      for (const error of [itemError, textError]) {
        expect(error).toMatchObject({
          _tag: 'HelixError',
          message: 'invalid brain item',
        })
      }
      expect(calls).toEqual([])
      expect(embeddingCalls).toBe(0)
    }),
)

it.effect('rejects Meetings outside Note storage before writing to Helix', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(() => ({}), calls)
    const at = yield* DateTime.now
    for (const kind of ['file', 'section']) {
      const error = yield* Effect.flip(
        brain.addItem({
          tenantId,
          kind: Kind.make(kind),
          type: 'meeting',
          label: 'Meeting',
          canonical: { type: 'gcal', value: 'gcal:meeting' },
          origin: { actor: { _tag: 'Human', userId: 'test-user' }, at },
        }),
      )
      expect(error).toMatchObject({
        _tag: 'HelixError',
        message: 'Meeting items require Note storage',
      })
    }
    expect(calls).toEqual([])
  }),
)

it.effect(
  'removes stored scope fields only when a canonical update supplies scope',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const existingRow = {
        ...itemRow(1, 'Members note', 'note'),
        scope_kind: 'members',
        scope_user_ids: ['u1', 'u2'],
      }
      const orgRow = {
        ...itemRow(1, 'Members note', 'note'),
        scope_kind: 'org',
      }
      const brain = yield* testBrain((request) => {
        const row = calls.length <= 2 ? existingRow : orgRow
        return request.toJsonString().includes('"query_name":"brain.index"')
          ? { updated: [row] }
          : { item: [row] }
      }, calls)
      const input = {
        tenantId,
        kind: Kind.make('note'),
        label: 'Members note',
        canonical: { type: 'note', value: 'members-note' },
        origin: {
          actor: { _tag: 'Human' as const, userId: 'test-user' },
          at: yield* DateTime.now,
        },
      }

      const unchanged = yield* brain.addItem(input)
      expect(unchanged.scope).toEqual(membersScope(['u1', 'u2']))
      const unchangedRequest = calls[0]?.request.toJsonString() ?? ''
      expect(unchangedRequest).not.toContain('"remove_property"')
      expect(unchangedRequest).not.toContain('"scope_kind"')

      const updated = yield* brain.addItem({ ...input, scope: orgScope() })
      expect(updated.scope).toEqual(orgScope())
      const updatedRequest = calls[2]?.request.toJsonString() ?? ''
      expect(updatedRequest.match(/"remove_property"/g)).toHaveLength(2)
      expect(updatedRequest).toContain('"name":"scope_id"')
      expect(updatedRequest).toContain('"name":"scope_user_ids"')
    }),
)

it.effect('rejects a stored members scope with no ids', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        item: [
          {
            ...itemRow(1, 'Invalid members note', 'note'),
            scope_kind: 'members',
          },
        ],
      }),
      calls,
    )

    const error = yield* Effect.flip(brain.read(ItemId.make('1'), tenantId))
    expect(error).toMatchObject({
      _tag: 'HelixError',
      message: 'invalid brain item scope',
    })
  }),
)

it.effect('records a terminal file indexing failure', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const failedRow = {
      ...itemRow(1, 'Quarterly report', 'file'),
      index_status: 'failed',
      index_error: 'planner failed',
    }
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('brain.update_index_status')
          ? { updated: [failedRow] }
          : { item: [failedRow] },
      calls,
    )

    const updated = yield* brain.updateIndexStatus({
      tenantId,
      itemId: ItemId.make('1'),
      status: 'failed',
      error: 'planner failed',
    })

    expect(updated.indexed).toBe(false)
    expect(updated.indexStatus).toBe('failed')
    expect(updated.indexError).toBe('planner failed')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.options?.awaitDurability).toBe(true)

    const request = calls[0]?.request.toJsonString() ?? ''
    expect(request).toContain('"query_name":"brain.update_index_status"')
    expect(request).toContain('"name":"index_status"')
    expect(request).toContain('"string":"failed"')
    expect(request).toContain('"name":"index_error"')
    expect(request).toContain('"string":"planner failed"')
    expect(request).toContain('"name":"indexed"')
    expect(request).toContain('"bool":false')
  }),
)

it.effect('deletes a workspace file and its derived sections', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const fileRow = {
      ...itemRow(1, 'Quarterly report', 'file'),
      r2_key: 'brain/workspaces/ws-graph/quarterly-report.pdf',
    }
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('brain.delete_file')
          ? { sections: [], file: [fileRow] }
          : { file: [fileRow] },
      calls,
    )

    const deleted = yield* brain.deleteFile(ItemId.make('1'), tenantId)

    expect(deleted?.id).toBe(ItemId.make('1'))
    expect(deleted?.r2Key).toBe(
      'brain/workspaces/ws-graph/quarterly-report.pdf',
    )
    expect(calls).toHaveLength(3)

    const readRequest = calls[0]?.request.toJsonString() ?? ''
    expect(readRequest).toContain('"query_name":"brain.read"')
    expect(readRequest).toContain('"property":"$label"')
    expect(readRequest).toContain('"string":"file"')
    expect(readRequest).toContain('"property":"workspace_id"')
    expect(readRequest).toContain('"string":"ws-graph"')

    const sectionsRequest = calls[1]?.request.toJsonString() ?? ''
    expect(calls[1]?.options?.awaitDurability).toBe(true)
    expect(sectionsRequest).toContain('"query_name":"brain.delete_file"')
    expect(sectionsRequest).toContain('"label":"HAS_SECTION"')
    expect(sectionsRequest).toContain('"drop"')
    expect(sectionsRequest).toContain('"property":"workspace_id"')
    expect(sectionsRequest).toContain('"string":"ws-graph"')

    const fileRequest = calls[2]?.request.toJsonString() ?? ''
    expect(calls[2]?.options?.awaitDurability).toBe(true)
    expect(fileRequest).toContain('"query_name":"brain.delete_file"')
    expect(fileRequest).toContain('"property":"$label"')
    expect(fileRequest).toContain('"string":"file"')
    expect(fileRequest).toContain('"drop"')
    expect(fileRequest).not.toContain('"label":"HAS_SECTION"')
  }),
)

it.effect(
  'links existing items with fixed and agent-invented edge labels',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const brain = yield* testBrain(
        (request) =>
          request.toJsonString().includes('brain.link_items.read')
            ? {
                from_item: [itemRow(1, 'From')],
                to_item: [itemRow(2, 'To')],
              }
            : {
                from_lookup: [itemRow(1, 'From')],
                to_lookup: [itemRow(2, 'To')],
                from: [itemRow(1, 'From')],
                to: [itemRow(2, 'To')],
                created: [itemRow(1, 'From')],
              },
        calls,
      )
      const labels = [
        EDGES.hasSection,
        EDGES.mentions,
        EDGES.sameAs,
        'CONTRADICTS',
      ]

      for (const edge of labels) {
        const linked = yield* brain.linkItems({
          tenantId,
          from: ItemId.make('1'),
          to: ItemId.make('2'),
          edge,
          actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
        })
        expect(linked).toEqual({
          from: ItemId.make('1'),
          to: ItemId.make('2'),
          edge,
          created: true,
        })
      }

      expect(calls).toHaveLength(labels.length * 2)
      labels.forEach((edge, index) => {
        const readRequest = calls[index * 2]?.request.toJsonString() ?? ''
        const request = calls[index * 2 + 1]?.request.toJsonString() ?? ''
        expect(readRequest).toContain('brain.link_items.read')
        expect(readRequest).toContain('from_item')
        expect(readRequest).toContain('to_item')
        expect(request).toContain('"query_name":"brain.link_items"')
        expect(request).toContain(`"label":"${edge}"`)
        expect(request).toContain('"without"')
        expect(request).toContain('"is_null":{"property":"type"}')
        expect(request).toContain('"condition":{"var_not_empty":"from"}')
      })
    }),
)

it.effect('allows free-text links between two documents', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('brain.link_items.read')
          ? {
              from_item: [itemRow(1, 'First', 'file', 'document')],
              to_item: [itemRow(2, 'Second', 'file', 'document')],
            }
          : {
              from_lookup: [itemRow(1, 'First')],
              to_lookup: [itemRow(2, 'Second')],
              from: [itemRow(1, 'First')],
              to: [itemRow(2, 'Second')],
              created: [itemRow(1, 'First')],
            },
      calls,
    )

    const result = yield* brain.linkItems({
      tenantId,
      from: ItemId.make('1'),
      to: ItemId.make('2'),
      edge: 'REFERENCES',
      actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
    })

    expect(result.created).toBe(true)
    expect(calls).toHaveLength(2)
  }),
)

it.effect('allows a free-text link between a person and a project', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('brain.link_items.read')
          ? {
              from_item: [itemRow(1, 'Sam', 'person', 'person')],
              to_item: [itemRow(2, 'Garden', 'project', 'project')],
            }
          : {
              from_lookup: [itemRow(1, 'Sam')],
              to_lookup: [itemRow(2, 'Garden')],
              from: [itemRow(1, 'Sam')],
              to: [itemRow(2, 'Garden')],
              created: [itemRow(1, 'Sam')],
            },
      calls,
    )

    const result = yield* brain.linkItems({
      tenantId,
      from: ItemId.make('1'),
      to: ItemId.make('2'),
      edge: 'WORKS_ON',
      actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
    })

    expect(result).toMatchObject({
      from: ItemId.make('1'),
      to: ItemId.make('2'),
      edge: 'WORKS_ON',
      created: true,
    })
    expect(calls).toHaveLength(2)
  }),
)

it.effect('rejects an unlisted name on the person-to-team pair', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        from_item: [itemRow(1, 'Sam', 'person', 'person')],
        to_item: [itemRow(2, 'Team', 'team', 'team')],
      }),
      calls,
    )

    const error = yield* Effect.flip(
      brain.linkItems({
        tenantId,
        from: ItemId.make('1'),
        to: ItemId.make('2'),
        edge: 'WORKS_WITH',
        actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
      }),
    )

    expect(error.message).toContain('person and team')
    expect(calls).toHaveLength(1)
  }),
)

it.effect(
  'rejects unlisted links for a covered type pair in reverse order',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const brain = yield* testBrain(
        () => ({
          from_item: [itemRow(1, 'Project', 'project', 'project')],
          to_item: [itemRow(2, 'Task', 'task', 'task')],
        }),
        calls,
      )

      const error = yield* Effect.flip(
        brain.linkItems({
          tenantId,
          from: ItemId.make('1'),
          to: ItemId.make('2'),
          edge: 'TRACKS',
          actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
        }),
      )

      expect(error.message).toContain('project and task')
      expect(calls).toHaveLength(1)
    }),
)

it.effect('rejects a listed relationship with the wrong endpoint types', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        from_item: [itemRow(1, 'Task', 'task', 'task')],
        to_item: [itemRow(2, 'Project', 'project', 'project')],
      }),
      calls,
    )

    const error = yield* Effect.flip(
      brain.linkItems({
        tenantId,
        from: ItemId.make('1'),
        to: ItemId.make('2'),
        edge: 'MEMBER_OF',
        actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
      }),
    )

    expect(error.message).toContain('MEMBER_OF requires person -> team')
    expect(calls).toHaveLength(1)
  }),
)

it.effect('checks every listed relationship against its endpoint types', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    let fromType: string | undefined
    let toType: string | undefined
    const brain = yield* testBrain(
      (request) =>
        request.toJsonString().includes('brain.link_items.read')
          ? {
              from_item: [itemRow(1, 'Source', 'note', fromType)],
              to_item: [itemRow(2, 'Target', 'note', toType)],
            }
          : {
              from_lookup: [itemRow(1, 'Source')],
              to_lookup: [itemRow(2, 'Target')],
              from: [itemRow(1, 'Source')],
              to: [itemRow(2, 'Target')],
              created: [itemRow(1, 'Source')],
            },
      calls,
    )

    const link = (edge: string) =>
      brain.linkItems({
        tenantId,
        from: ItemId.make('1'),
        to: ItemId.make('2'),
        edge,
        actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
      })

    for (const relationship of CORE_RELATIONSHIPS) {
      for (const sourceType of relationship.sourceTypes) {
        fromType = sourceType
        toType = relationship.targetType
        const validLink = yield* link(relationship.name)
        expect(validLink.edge).toBe(relationship.name)

        const wrongSourceType = CORE_ITEM_TYPES.find(
          (candidate) =>
            !relationship.sourceTypes.some((type) => type === candidate),
        )
        if (wrongSourceType !== undefined) {
          const beforeWrongSource = calls.length
          fromType = wrongSourceType
          const sourceError = yield* Effect.flip(link(relationship.name))
          expect(sourceError.message).toContain(`${relationship.name} requires`)
          expect(calls).toHaveLength(beforeWrongSource + 1)
        }

        const wrongTargetType = CORE_ITEM_TYPES.find(
          (candidate) => candidate !== relationship.targetType,
        )
        if (wrongTargetType !== undefined) {
          const beforeWrongTarget = calls.length
          fromType = sourceType
          toType = wrongTargetType
          const targetError = yield* Effect.flip(link(relationship.name))
          expect(targetError.message).toContain(`${relationship.name} requires`)
          expect(calls).toHaveLength(beforeWrongTarget + 1)
        }

        const beforeUntyped = calls.length
        fromType = undefined
        toType = relationship.targetType
        const untypedError = yield* Effect.flip(link(relationship.name))
        expect(untypedError.message).toContain(`${relationship.name} requires`)
        expect(calls).toHaveLength(beforeUntyped + 1)

        const beforeUntypedTarget = calls.length
        fromType = sourceType
        toType = undefined
        const untypedTargetError = yield* Effect.flip(link(relationship.name))
        expect(untypedTargetError.message).toContain(
          `${relationship.name} requires`,
        )
        expect(calls).toHaveLength(beforeUntypedTarget + 1)
      }
    }
  }),
)

it.effect(
  'blocks edge creation when an endpoint type changes after validation',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const brain = yield* testBrain(
        (request) =>
          request.toJsonString().includes('brain.link_items.read')
            ? {
                from_item: [itemRow(1, 'Meeting', 'meeting', 'meeting')],
                to_item: [itemRow(2, 'Notes', 'file', 'document')],
              }
            : {
                from_lookup: [itemRow(1, 'Meeting')],
                to_lookup: [itemRow(2, 'Notes')],
                from: [itemRow(1, 'Meeting')],
              },
        calls,
      )

      const error = yield* Effect.flip(
        brain.linkItems({
          tenantId,
          from: ItemId.make('1'),
          to: ItemId.make('2'),
          edge: 'HAS_NOTES',
          actor: { _tag: 'Agent', agentId: 'agent-1', runId: 'run-1' },
        }),
      )

      expect(error.message).toContain('type changed during link validation')
      expect(calls).toHaveLength(2)
      expect(calls[1]?.request.toJsonString()).toContain('var_not_empty')
      expect(calls[1]?.request.toJsonString()).toContain('"var":"from"')
    }),
)

it.effect('rejects a blank unlink edge label without calling Helix', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(() => ({}), calls)

    const error = yield* Effect.flip(
      brain.unlinkItems({
        tenantId,
        from: ItemId.make('1'),
        to: ItemId.make('2'),
        edge: ' \t ',
      }),
    )

    expect(error).toMatchObject({
      _tag: 'HelixError',
      message: 'edge label must not be blank',
    })
    expect(calls).toHaveLength(0)
  }),
)

it.effect('unlinks with a durable labeled drop between scoped endpoints', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const from = itemRow(1, 'From')
    const to = itemRow(2, 'To')
    const brain = yield* testBrain(
      () => ({ from_lookup: [from], to_lookup: [to], existing: [to] }),
      calls,
    )

    const result = yield* brain.unlinkItems({
      tenantId,
      from: ItemId.make('1'),
      to: ItemId.make('2'),
      edge: ' REFERENCES ',
    })

    expect(result).toEqual({ removed: true })
    expect(calls).toHaveLength(1)
    const [call] = calls
    if (call === undefined) throw new Error('missing unlink write')
    expect(call.options?.awaitDurability).toBe(true)
    const request = parseRequest(call.request)
    expect(atPath(request, ['query_name'])).toBe(QUERY.unlinkItems)
    const entries = atPath(request, ['query', 'write', 'entries'])
    const tenantPredicate = {
      eq: {
        left: { property: PROPS.tenantId },
        right: { constant: { string: tenantId } },
      },
    }
    expect(entries).toMatchObject([
      {
        query: {
          name: 'from_lookup',
          root: {
            where: {
              input: { nodes: { reference: { ids: [1] } } },
              predicate: tenantPredicate,
            },
          },
        },
      },
      {
        query: {
          name: 'to_lookup',
          root: {
            where: {
              input: { nodes: { reference: { ids: [2] } } },
              predicate: tenantPredicate,
            },
          },
        },
      },
      { query: { name: 'existing' } },
      {
        query: {
          name: 'dropped',
          condition: { var_not_empty: 'existing' },
          root: {
            drop_edge_labeled: {
              input: { nodes: { reference: { var: 'from_lookup' } } },
              to: { var: 'to_lookup' },
              label: 'REFERENCES',
            },
          },
        },
      },
    ])
  }),
)

it.effect('sets up the Note label index on the first direct search', () =>
  Effect.gen(function* () {
    const calls: string[] = []
    const brain = yield* testBrainWithClient(
      {
        run: (request) => {
          const name = String(atPath(parseRequest(request), ['query_name']))
          calls.push(name)
          if (calls.length === 1) {
            return Effect.fail(
              new HelixError({
                status: 400,
                message:
                  'planner error: missing Node text index for `note.label`',
              }),
            )
          }
          if (name === QUERY.ensureNoteLabelIndex) {
            return Effect.succeed({
              idx_note_label: [{ operation_id: crypto.randomUUID() }],
            })
          }
          if (name === QUERY.indexStatus) {
            return Effect.succeed({ status: [{ status: 'succeeded' }] })
          }
          return Effect.succeed({
            keyword_note_label: [itemRow(1, 'Ada Lovelace', 'note', 'person')],
          })
        },
      },
      { title: '', body: '' },
    )

    const hits = yield* brain.search({ tenantId, query: 'Lovelace', k: 5 })
    expect(hits.map(({ item }) => item.id)).toEqual([ItemId.make('1')])
    expect(calls).toEqual([
      QUERY.search,
      QUERY.ensureNoteLabelIndex,
      QUERY.indexStatus,
      QUERY.search,
    ])
  }),
)

it.live.skipIf(skipHelixIntegration)(
  'rejects a stale indexing write when membership changes during embedding',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const tenantId = WorkspaceId.make(`ws-index-scope-${crypto.randomUUID()}`)
      const fixture = {
        title: 'Scoped file',
        body: 'Private content',
        chunks: [{ title: 'Private section', body: 'Private content' }],
      }
      const writer = yield* testBrainWithClient(helix, fixture)
      const item = {
        tenantId,
        kind: Kind.make('file'),
        label: fixture.title,
        canonical: { type: 'file', value: 'scope-race.txt' },
        origin: {
          at: yield* DateTime.now,
          actor: { _tag: 'Human' as const, userId: 'old-member' },
        },
      }
      const file = yield* writer.addItem({
        ...item,
        scope: membersScope(['old-member']),
      })
      const scope = membersScope(['new-member'])
      const indexer = yield* testBrainWithClient(helix, fixture, () =>
        writer.addItem({ ...item, scope }).pipe(Effect.asVoid),
      )

      const error = yield* Effect.flip(indexer.index(file.id, tenantId))
      expect(error).toMatchObject({
        _tag: 'HelixError',
        message: 'file changed scope or disappeared while indexing',
      })
      const result = yield* helix.run(
        readBatch()
          .varAs(
            'sections',
            g()
              .nWithLabel(LABELS.Section)
              .where(Predicate.eq(PROPS.tenantId, tenantId))
              .valueMap([PROPS.scopeUserIds]),
          )
          .returning(['sections'])
          .toQueryRequest(),
      )
      expect(result.sections).toEqual([])

      expect((yield* writer.index(file.id, tenantId)).scope).toEqual(scope)
      expect(
        yield* writer.sectionsOf(file.id, tenantId, {
          teamIds: new Set(),
          userId: 'new-member',
        }),
      ).toMatchObject([{ label: 'Private section', scope }])
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.live.skipIf(skipHelixIntegration)(
  'round-trips a string array through Helix valueMap and project',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const userIds = ['a', 'b']
      const workspaceId = `ws-string-array-${crypto.randomUUID()}`
      yield* helix.run(
        writeBatch()
          .varAs(
            'created',
            g().addN(LABELS.Note, {
              [PROPS.tenantId]: workspaceId,
              [PROPS.scopeUserIds]: PropertyValue.stringArray(userIds),
            }),
          )
          .returning(['created'])
          .toQueryRequest(),
        { awaitDurability: true },
      )

      const storedNode = () =>
        g()
          .nWithLabel(LABELS.Note)
          .where(Predicate.eq(PROPS.tenantId, workspaceId))
      const result = yield* helix.run(
        readBatch()
          .varAs(
            'value_map',
            storedNode().valueMap([...Object.values(PROPS), '$id']),
          )
          .varAs(
            'projection',
            storedNode().project([
              PropertyProjection.renamed('$id', 'id'),
              PropertyProjection.new(PROPS.tenantId),
              PropertyProjection.new(PROPS.scopeUserIds),
            ]),
          )
          .returning(['value_map', 'projection'])
          .toQueryRequest(),
      )

      expect(result.value_map).toEqual([
        expect.objectContaining({ scope_user_ids: ['a', 'b'] }),
      ])
      expect(result.projection).toEqual([
        expect.objectContaining({ scope_user_ids: ['a', 'b'] }),
      ])
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.live.skipIf(skipHelixIntegration)(
  'searches Person names within their workspace after creation and rename',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix, { title: '', body: '' })
      const workspaceId = WorkspaceId.make(`ws-person-${crypto.randomUUID()}`)
      const otherWorkspace = WorkspaceId.make(
        `ws-person-${crypto.randomUUID()}`,
      )
      const userId = crypto.randomUUID()
      const writePerson = (workspaceId: WorkspaceId, name: string) =>
        upsertPerson({ workspaceId, userId, name }).pipe(
          Effect.provideService(Brain, brain),
        )
      const searchIds = (tenantId: WorkspaceId, query: string) =>
        brain
          .search({ tenantId, query, k: 5 })
          .pipe(Effect.map((hits) => hits.map(({ item }) => item.id)))

      yield* brain.ensureIndexes()
      const person = yield* writePerson(workspaceId, 'Ada Lovelace')
      const otherPerson = yield* writePerson(otherWorkspace, 'Ada Lovelace')
      expect(yield* searchIds(workspaceId, 'Lovelace')).toEqual([person.id])
      expect(yield* searchIds(otherWorkspace, 'Lovelace')).toEqual([
        otherPerson.id,
      ])

      const renamed = yield* writePerson(workspaceId, 'Grace Hopper')
      expect(renamed.id).toBe(person.id)
      expect(yield* searchIds(workspaceId, 'Hopper')).toEqual([person.id])
      expect(yield* searchIds(workspaceId, 'Lovelace')).toEqual([])
      expect(yield* searchIds(otherWorkspace, 'Hopper')).toEqual([])
      expect(yield* searchIds(otherWorkspace, 'Lovelace')).toEqual([
        otherPerson.id,
      ])
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'saves and deletes a Meeting only at the revision the writer read',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      const tenantId = WorkspaceId.make(`ws-revision-${crypto.randomUUID()}`)
      const at = yield* DateTime.now
      const key = `gcal:${crypto.randomUUID()}`
      const save = (label: string, ifRevision: string | null) =>
        brain.addItem(
          {
            tenantId,
            kind: Kind.make('note'),
            type: 'meeting',
            label,
            body: label,
            canonical: { type: 'gcal', value: key },
            origin: { actor: { _tag: 'Human', userId: 'itest' }, at },
          },
          { ifRevision },
        )
      const stored = brain.readNoteByCanonicalKey({
        tenantId,
        key,
        type: 'meeting',
      })
      const conflict = expect.objectContaining({ _tag: 'WriteConflict' })
      const race = (label: string, ifRevision: string | null) =>
        Effect.forEach(
          [1, 2, 3, 4, 5, 6, 7, 8],
          (n) => Effect.exit(save(`${label} ${n}`, ifRevision)),
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.map((exits) =>
            exits.flatMap((exit) => (Exit.isSuccess(exit) ? [exit.value] : [])),
          ),
          Effect.flatMap(([winner, ...others]) =>
            winner?.revision === undefined || others.length > 0
              ? Effect.die(`expected one winner, got ${others.length + 1}`)
              : Effect.succeed({ ...winner, revision: winner.revision }),
          ),
        )

      expect(yield* Effect.flip(save('Never saved', 'unknown'))).toEqual(
        conflict,
      )
      expect(yield* stored).toBeNull()

      const created = yield* race('Created', null)
      expect(yield* stored).toEqual(created)
      const updated = yield* race('Updated', created.revision)
      expect(updated.id).toBe(created.id)
      expect(updated.revision).not.toBe(created.revision)
      expect(yield* stored).toEqual(updated)

      const deletion = { tenantId, itemId: created.id }
      expect(
        yield* Effect.flip(
          brain.deleteMeeting({ ...deletion, ifRevision: created.revision }),
        ),
      ).toEqual(conflict)
      expect(yield* stored).toEqual(updated)
      yield* brain.deleteMeeting({ ...deletion, ifRevision: updated.revision })
      expect(yield* stored).toBeNull()
      expect(yield* Effect.flip(save('Restored', updated.revision))).toEqual(
        conflict,
      )
      expect(yield* stored).toBeNull()
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'deletes a file that was never indexed through local Helix',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-delete-${crypto.randomUUID()}`)
      const file = yield* brain.addItem({
        tenantId,
        kind: Kind.make('file'),
        label: 'Unindexed file',
        body: 'Never embedded',
        origin: {
          actor: { _tag: 'Human', userId: 'itest' },
          at: yield* DateTime.now,
        },
      })
      yield* brain.deleteFile(file.id, tenantId)
      expect(yield* brain.read(file.id, tenantId, null)).toBeNull()
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'unlinks only the requested edge in its tenant through local Helix',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      const tenantId = WorkspaceId.make(`ws-unlink-${crypto.randomUUID()}`)
      const otherTenant = WorkspaceId.make(`ws-unlink-${crypto.randomUUID()}`)
      const actor = { _tag: 'Human' as const, userId: 'itest' }
      const at = yield* DateTime.now
      const addItem = (label: string, type?: BrainItemType) =>
        brain.addItem({
          tenantId,
          kind: Kind.make('note'),
          label,
          type,
          origin: { actor, at },
        })
      const meeting = yield* addItem('Meeting', 'meeting')
      const person = yield* addItem('Person 1', 'person')
      const otherPerson = yield* addItem('Person 2', 'person')
      const document = yield* addItem('Document', 'document')
      const note = yield* addItem('Note')
      const input = {
        tenantId,
        from: meeting.id,
        to: person.id,
        edge: 'ATTENDED_BY',
      }
      const outgoingTargets = (itemId: ItemId, edge: string) =>
        brain
          .neighborhood({ tenantId, itemId, edge, direction: 'outgoing' })
          .pipe(Effect.map(({ edges }) => edges.map((edge) => edge.to)))

      yield* brain.linkItems({ ...input, actor })
      yield* brain.linkItems({ ...input, to: otherPerson.id, actor })
      yield* brain.linkItems({
        ...input,
        to: document.id,
        edge: 'HAS_NOTES',
        actor,
      })
      yield* brain.linkItems({
        ...input,
        from: note.id,
        edge: 'REFERENCES',
        actor,
      })

      const crossTenantError = yield* Effect.flip(
        brain.unlinkItems({ ...input, tenantId: otherTenant }),
      )
      expect(crossTenantError).toMatchObject({
        _tag: 'HelixError',
        message: `source item not found: ${meeting.id}`,
      })
      expect(yield* outgoingTargets(meeting.id, 'ATTENDED_BY')).toEqual(
        expect.arrayContaining([person.id, otherPerson.id]),
      )

      expect(yield* brain.unlinkItems(input)).toEqual({ removed: true })
      expect(yield* outgoingTargets(meeting.id, 'ATTENDED_BY')).toEqual([
        otherPerson.id,
      ])
      expect(yield* outgoingTargets(meeting.id, 'HAS_NOTES')).toEqual([
        document.id,
      ])
      expect(yield* outgoingTargets(note.id, 'REFERENCES')).toEqual([person.id])
      for (const item of [meeting, person, otherPerson, document, note]) {
        expect(yield* brain.read(item.id, tenantId)).toEqual(item)
      }
      expect(yield* brain.unlinkItems(input)).toEqual({ removed: false })
      expect(yield* brain.linkItems({ ...input, actor })).toMatchObject({
        created: true,
      })
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'unlinks duplicate stored edges through local Helix',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      const tenantId = WorkspaceId.make(`ws-unlink-dupe-${crypto.randomUUID()}`)
      const actor = { _tag: 'Human' as const, userId: 'itest' }
      const at = yield* DateTime.now
      const meeting = yield* brain.addItem({
        tenantId,
        kind: Kind.make('note'),
        label: 'Meeting',
        type: 'meeting',
        origin: { actor, at },
      })
      const person = yield* brain.addItem({
        tenantId,
        kind: Kind.make('note'),
        label: 'Person',
        type: 'person',
        origin: { actor, at },
      })
      const edge = 'ATTENDED_BY'
      const addEdge = () =>
        g()
          .n([Number(meeting.id)])
          .addE(edge, Number(person.id), { [PROPS.tenantId]: tenantId })
      const duplicates = writeBatch()
        .varAs('first', addEdge())
        .varAs('second', addEdge())
        .returning(['first', 'second'])
        .toQueryRequest({ queryName: 'test.brain.unlink_duplicates' })
      yield* helix.run(duplicates, { awaitDurability: true })
      const neighborhood = () =>
        brain.neighborhood({
          tenantId,
          itemId: meeting.id,
          edge,
          direction: 'outgoing',
        })

      expect((yield* neighborhood()).edges).toHaveLength(2)
      expect(
        yield* brain.unlinkItems({
          tenantId,
          from: meeting.id,
          to: person.id,
          edge,
        }),
      ).toEqual({ removed: true })
      expect((yield* neighborhood()).edges).toHaveLength(0)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'links two untyped items through local Helix',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      const localTenant = WorkspaceId.make(`ws-untyped-${crypto.randomUUID()}`)
      const actor = {
        _tag: 'Agent' as const,
        agentId: 'itest',
        runId: 'itest',
      }
      const makeUntyped = (label: string) =>
        brain.addItem({
          tenantId: localTenant,
          kind: Kind.make('note'),
          label,
          body: label,
          origin: {
            actor: { _tag: 'Human' as const, userId: 'itest' },
            at: DateTime.makeUnsafe(new Date()),
          },
        })
      const from = yield* makeUntyped(`untyped-from-${crypto.randomUUID()}`)
      const to = yield* makeUntyped(`untyped-to-${crypto.randomUUID()}`)

      const linked = yield* brain.linkItems({
        tenantId: localTenant,
        from: from.id,
        to: to.id,
        edge: 'REFERENCES',
        actor,
      })
      const result = yield* brain.neighborhood({
        tenantId: localTenant,
        itemId: from.id,
        edge: 'REFERENCES',
        direction: 'outgoing',
      })

      expect(linked.created).toBe(true)
      expect(result.edges).toHaveLength(1)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'links an untyped item to a typed item through local Helix',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      const localTenant = WorkspaceId.make(`ws-mixed-${crypto.randomUUID()}`)
      const actor = {
        _tag: 'Agent' as const,
        agentId: 'itest',
        runId: 'itest',
      }
      const origin = {
        actor: { _tag: 'Human' as const, userId: 'itest' },
        at: DateTime.makeUnsafe(new Date()),
      }
      const from = yield* brain.addItem({
        tenantId: localTenant,
        kind: Kind.make('note'),
        label: `untyped-${crypto.randomUUID()}`,
        body: 'untyped source',
        origin,
      })
      const to = yield* brain.addItem({
        tenantId: localTenant,
        kind: Kind.make('note'),
        type: 'document',
        label: `typed-${crypto.randomUUID()}`,
        body: 'typed target',
        origin,
      })

      const linked = yield* brain.linkItems({
        tenantId: localTenant,
        from: from.id,
        to: to.id,
        edge: 'REFERENCES',
        actor,
      })
      const result = yield* brain.neighborhood({
        tenantId: localTenant,
        itemId: from.id,
        edge: 'REFERENCES',
        direction: 'outgoing',
      })

      expect(linked.created).toBe(true)
      expect(result.edges).toHaveLength(1)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect.skipIf(skipHelixIntegration)(
  'does not write a link when an endpoint type changes before the guarded batch',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const localTenant = WorkspaceId.make(
        `ws-type-race-${crypto.randomUUID()}`,
      )
      const actor = {
        _tag: 'Agent' as const,
        agentId: 'itest',
        runId: 'itest',
      }
      const origin = {
        actor: { _tag: 'Human' as const, userId: 'itest' },
        at: DateTime.makeUnsafe(new Date()),
      }
      const setupBrain = yield* testBrainWithClient(helix)
      const from = yield* setupBrain.addItem({
        tenantId: localTenant,
        kind: Kind.make('note'),
        type: 'person',
        label: `race-from-${crypto.randomUUID()}`,
        body: 'person before the race',
        origin,
      })
      const to = yield* setupBrain.addItem({
        tenantId: localTenant,
        kind: Kind.make('note'),
        type: 'team',
        label: `race-to-${crypto.randomUUID()}`,
        body: 'team target',
        origin,
      })
      const sourceId = Number(from.id)
      let changedType = false
      const racingHelix: HelixClientShape = {
        run: (request, options) => {
          const isLinkWrite = request
            .toJsonString()
            .includes(`"query_name":"${QUERY.linkItems}"`)
          if (!isLinkWrite || changedType) {
            return helix.run(request, options)
          }
          changedType = true
          const changeType = writeBatch()
            .varAs(
              'changed',
              g()
                .n([sourceId])
                .where(Predicate.eq(PROPS.tenantId, localTenant))
                .setProperty(PROPS.type, PropertyValue.string('project')),
            )
            .returning(['changed'])
            .toQueryRequest({ queryName: 'test.brain.link_type_race_change' })
          return helix
            .run(changeType)
            .pipe(Effect.flatMap(() => helix.run(request, options)))
        },
      }
      const brain = yield* testBrainWithClient(racingHelix)

      const error = yield* Effect.flip(
        brain.linkItems({
          tenantId: localTenant,
          from: from.id,
          to: to.id,
          edge: 'MEMBER_OF',
          actor,
        }),
      )
      const result = yield* brain.neighborhood({
        tenantId: localTenant,
        itemId: from.id,
        edge: 'MEMBER_OF',
        direction: 'outgoing',
      })

      expect(error.message).toContain('type changed during link validation')
      expect(changedType).toBe(true)
      expect(result.edges).toHaveLength(0)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect(
  'returns a deduplicated bounded two-hop neighborhood with mentions',
  () =>
    Effect.gen(function* () {
      const calls: HelixCall[] = []
      const brain = yield* testBrain(
        () => ({
          root_item: [itemRow(1, 'Root')],
          hop_1_items: [
            itemRow(2, 'Policy', 'policy'),
            itemRow(2, 'Policy', 'policy'),
          ],
          hop_2_items: [itemRow(3, 'Person', 'person')],
          hop_1_edges: [
            {
              id: 90,
              from: 1,
              to: 1,
              edge: EDGES.mentions,
              workspace_id: tenantId,
              origin: storedOrigin,
              mention_text: 'Alice',
              mention_span_start: 5,
              mention_span_end: 10,
            },
            {
              id: 91,
              from: 1,
              to: 2,
              edge: EDGES.sameAs,
              workspace_id: tenantId,
              origin: storedOrigin,
            },
            {
              id: 91,
              from: 1,
              to: 2,
              edge: EDGES.sameAs,
              workspace_id: tenantId,
              origin: storedOrigin,
            },
          ],
          hop_2_edges: [
            {
              id: 92,
              from: 2,
              to: 3,
              edge: EDGES.hasSection,
              workspace_id: tenantId,
            },
          ],
        }),
        calls,
      )

      const result = yield* brain.neighborhood({
        tenantId,
        itemId: ItemId.make('1'),
        depth: 2,
      })

      expect(result.items.map((item) => item.id)).toEqual([
        ItemId.make('1'),
        ItemId.make('2'),
        ItemId.make('3'),
      ])
      expect(result.edges.map((edge) => edge.edge)).toEqual([
        EDGES.mentions,
        EDGES.sameAs,
        EDGES.hasSection,
      ])
      expect(result.edges[0]?.mention).toMatchObject({
        itemId: ItemId.make('1'),
        text: 'Alice',
        span: { start: 5, end: 10 },
      })
      const request = calls[0]?.request.toJsonString() ?? ''
      expect(request).toContain('"query_name":"brain.neighborhood"')
      expect(request).toContain('"name":"hop_2"')
      expect(request).toContain('"both_e"')
      expect(request).toContain('"literal":50')
      expect(request).toContain('"literal":100')
      expect(request).not.toContain('"repeat"')
    }),
)

it.effect('reads one relationship name in either direction', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain((request) => {
      const serialized = request.toJsonString()
      const incoming = serialized.includes('"in_e"')
      return {
        root_item: [itemRow(1, 'Meeting', 'meeting', 'meeting')],
        hop_1_items: [itemRow(2, incoming ? 'Decision' : 'Notes')],
        hop_1_edges: [
          {
            id: incoming ? 81 : 82,
            from: incoming ? 2 : 1,
            to: incoming ? 1 : 2,
            edge: incoming ? 'ABOUT' : 'HAS_NOTES',
            workspace_id: tenantId,
            origin: storedOrigin,
          },
        ],
      }
    }, calls)

    const incoming = yield* brain.neighborhood({
      tenantId,
      itemId: ItemId.make('1'),
      edge: 'ABOUT',
      direction: 'incoming',
    })
    const outgoing = yield* brain.neighborhood({
      tenantId,
      itemId: ItemId.make('1'),
      edge: 'HAS_NOTES',
      direction: 'outgoing',
    })

    expect(incoming.edges.map((edge) => edge.edge)).toEqual(['ABOUT'])
    expect(outgoing.edges.map((edge) => edge.edge)).toEqual(['HAS_NOTES'])
    expect(calls[0]?.request.toJsonString()).toContain('"in_e"')
    expect(calls[0]?.request.toJsonString()).toContain('"label":"ABOUT"')
    expect(calls[1]?.request.toJsonString()).toContain('"out_e"')
    expect(calls[1]?.request.toJsonString()).toContain('"label":"HAS_NOTES"')
  }),
)

it.effect('filters hidden endpoints from a directional neighborhood', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        root_item: [itemRow(1, 'Project', 'project', 'project')],
        hop_1_items: [
          {
            ...itemRow(2, 'Private decision'),
            scope_kind: 'user',
            scope_id: 'other-user',
          },
        ],
        hop_1_edges: [
          {
            id: 81,
            from: 2,
            to: 1,
            edge: 'ABOUT',
            workspace_id: tenantId,
            origin: storedOrigin,
          },
        ],
      }),
      calls,
    )

    const result = yield* brain.neighborhood({
      tenantId,
      itemId: ItemId.make('1'),
      edge: 'ABOUT',
      direction: 'incoming',
      viewer: { userId: 'current-user', teamIds: new Set() },
    })

    expect(result.items.map((item) => item.id)).toEqual([ItemId.make('1')])
    expect(result.edges).toEqual([])
  }),
)

it.effect('lists a bounded file set without leaking another workspace', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const otherTenantId = WorkspaceId.make('ws-other')

    const brain = yield* testBrain(
      () => ({
        files: [
          itemRow(1, 'Alpha.txt', 'file'),
          {
            ...itemRow(2, 'Private.txt', 'file'),
            workspace_id: otherTenantId,
          },
          itemRow(3, 'Release notes.md', 'file'),
        ],
      }),
      calls,
    )

    const files = yield* brain.listFiles({
      tenantId,
      limit: 25,
    })

    expect(files.map((file) => file.label)).toEqual([
      'Alpha.txt',
      'Release notes.md',
    ])

    expect(calls).toHaveLength(1)

    const request = calls[0]?.request.toJsonString() ?? ''

    expect(request).toContain('"query_name":"brain.list_files"')
    expect(request).toContain('"property":"$label"')
    expect(request).toContain('"string":"file"')
    expect(request).toContain('"workspace_id"')
    expect(request).toContain('"limit"')
  }),
)

it.effect('scopes direct reads in the Helix traversal', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({ item: [itemRow(1, 'Note')] }),
      calls,
    )

    const item = yield* brain.read(ItemId.make('1'), tenantId)

    expect(item?.id).toBe(ItemId.make('1'))
    const request = calls[0]?.request.toJsonString() ?? ''
    expect(request).toContain('"property":"workspace_id"')
    expect(request).toContain('"string":"ws-graph"')
  }),
)

it.effect('waits for durable item creation before returning', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    let responseIndex = 0
    const brain = yield* testBrain(
      () =>
        responseIndex++ === 0
          ? { created: [itemRow(1, 'Durable note')] }
          : { item: [itemRow(1, 'Durable note')] },
      calls,
    )

    yield* brain.addItem({
      tenantId,
      kind: Kind.make('note'),
      label: 'Durable note',
      origin: {
        actor: { _tag: 'Human', userId: 'test-user' },
        at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00.000Z')),
      },
    })

    expect(calls[0]?.options?.awaitDurability).toBe(true)
  }),
)

it.effect('fails malformed stored mention spans in the error channel', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        root_item: [itemRow(1, 'Root')],
        hop_1_items: [],
        hop_1_edges: [
          {
            id: 90,
            from: 1,
            to: 1,
            edge: EDGES.mentions,
            workspace_id: tenantId,
            origin: storedOrigin,
            mention_text: 'Alice',
            mention_span_start: 10,
            mention_span_end: 5,
          },
        ],
      }),
      calls,
    )

    const exit = yield* Effect.exit(
      brain.neighborhood({ tenantId, itemId: ItemId.make('1') }),
    )

    expect(exit._tag).toBe('Failure')
  }),
)

it.effect('fails when the embedding service omits a requested vector', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(() => ({}), calls)

    const exit = yield* Effect.exit(
      brain.addText({
        tenantId,
        label: 'Missing vector',
        body: 'Body',
        actor: { _tag: 'Human', userId: 'test-user' },
      }),
    )

    expect(exit._tag).toBe('Failure')
    expect(calls).toHaveLength(0)
  }),
)

it.effect('hides scoped files from viewers who cannot see them', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(
      () => ({
        files: [
          itemRow(1, 'Org.txt', 'file'),
          {
            ...itemRow(2, 'Mine.txt', 'file'),
            scope_kind: 'user',
            scope_id: 'u1',
          },
          {
            ...itemRow(3, 'Team.txt', 'file'),
            scope_kind: 'team',
            scope_id: 't1',
          },
        ],
      }),
      calls,
    )

    const owner = yield* brain.listFiles({
      tenantId,
      viewer: { teamIds: new Set(['t1']), userId: 'u1' },
    })
    expect(owner.map((file) => file.label)).toEqual([
      'Org.txt',
      'Mine.txt',
      'Team.txt',
    ])

    const stranger = yield* brain.listFiles({
      tenantId,
      viewer: { teamIds: new Set(), userId: 'u2' },
    })
    expect(stranger.map((file) => file.label)).toEqual(['Org.txt'])

    const anonymous = yield* brain.listFiles({ tenantId })
    expect(anonymous.map((file) => file.label)).toEqual(['Org.txt'])
  }),
)

it.effect('hides a scoped item from a viewer who cannot see it', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const row = {
      ...itemRow(1, 'Mine'),
      scope_kind: 'user',
      scope_id: 'u1',
    }
    const brain = yield* testBrain(() => ({ item: [row] }), calls)

    const owner = yield* brain.read(ItemId.make('1'), tenantId, {
      teamIds: new Set(),
      userId: 'u1',
    })
    expect(owner?.label).toBe('Mine')

    const stranger = yield* brain.read(ItemId.make('1'), tenantId, {
      teamIds: new Set(),
      userId: 'u2',
    })
    expect(stranger).toBeNull()
  }),
)

it.effect('hides a scoped file from a viewer who cannot see it', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const row = {
      ...itemRow(1, 'Secret.txt', 'file'),
      scope_kind: 'user',
      scope_id: 'u1',
    }
    const brain = yield* testBrain(() => ({ file: [row] }), calls)

    const owner = yield* brain.readFileItem(ItemId.make('1'), tenantId, {
      teamIds: new Set(),
      userId: 'u1',
    })
    expect(owner?.label).toBe('Secret.txt')

    const stranger = yield* brain.readFileItem(ItemId.make('1'), tenantId, {
      teamIds: new Set(),
      userId: 'u2',
    })
    expect(stranger).toBeNull()
  }),
)

it.effect('decodes an occurred_at timestamp from a stored row', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const row = {
      ...itemRow(1, 'Dated note'),
      occurred_at: '2026-03-01T00:00:00.000Z',
    }
    const brain = yield* testBrain(() => ({ item: [row] }), calls)

    const item = yield* brain.read(ItemId.make('1'), tenantId)
    expect(item?.occurredAt).toBeDefined()
    expect(item?.occurredAt?.pipe(String)).toContain('2026-03-01')
  }),
)

const syncedNote = (
  tenantId: WorkspaceId,
  type: BrainItemType,
  canonicalType: string,
  value: string,
) => ({
  tenantId,
  kind: Kind.make('note'),
  type,
  label: value,
  canonical: { type: canonicalType, value },
  scope: orgScope(),
  origin: {
    at: DateTime.makeUnsafe(new Date('2026-12-07T00:00:00Z')),
    actor: { _tag: 'Human' as const, userId: 'sync-test' },
  },
})

it.live.skipIf(skipHelixIntegration)(
  'deleteItemByKey removes the Note with its incoming and outgoing links',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-delete-${crypto.randomUUID()}`)
      const actor = { _tag: 'Human' as const, userId: 'sync-test' }
      const team = yield* brain.addItem(
        syncedNote(tenantId, 'team', 'team', 'team:payments'),
      )
      const task = yield* brain.addItem(
        syncedNote(tenantId, 'task', 'task', 'task:parent'),
      )
      const child = yield* brain.addItem(
        syncedNote(tenantId, 'task', 'task', 'task:child'),
      )
      yield* brain.linkItems({
        tenantId,
        from: task.id,
        to: team.id,
        edge: 'BELONGS_TO',
        actor,
      })
      yield* brain.linkItems({
        tenantId,
        from: child.id,
        to: task.id,
        edge: 'SUBTASK_OF',
        actor,
      })

      expect(
        yield* brain.deleteItemByKey({
          tenantId,
          canonicalValue: 'task:parent',
        }),
      ).toEqual({ deleted: 1 })

      expect(yield* brain.read(task.id, tenantId)).toBeNull()
      const teamLinks = yield* brain.neighborhood({
        tenantId,
        itemId: team.id,
        edge: 'BELONGS_TO',
        direction: 'incoming',
      })
      const childLinks = yield* brain.neighborhood({
        tenantId,
        itemId: child.id,
        edge: 'SUBTASK_OF',
        direction: 'outgoing',
      })
      expect(teamLinks.edges).toEqual([])
      expect(childLinks.edges).toEqual([])
      const strayEdges = yield* helix.run(
        readBatch()
          .varAs(
            'belongs_to',
            g()
              .n([Number(team.id)])
              .in('BELONGS_TO')
              .valueMap(['$id']),
          )
          .varAs(
            'subtask_of',
            g()
              .n([Number(child.id)])
              .out('SUBTASK_OF')
              .valueMap(['$id']),
          )
          .returning(['belongs_to', 'subtask_of'])
          .toQueryRequest(),
      )
      expect(strayEdges.belongs_to).toEqual([])
      expect(strayEdges.subtask_of).toEqual([])
      expect(yield* brain.read(team.id, tenantId)).not.toBeNull()
      expect(yield* brain.read(child.id, tenantId)).not.toBeNull()
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.live.skipIf(skipHelixIntegration)(
  'deleteItemByKey returns 0 when the key is already gone',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-delete-${crypto.randomUUID()}`)
      yield* brain.addItem(syncedNote(tenantId, 'task', 'task', 'task:once'))

      const input = { tenantId, canonicalValue: 'task:once' }
      expect(yield* brain.deleteItemByKey(input)).toEqual({ deleted: 1 })
      expect(yield* brain.deleteItemByKey(input)).toEqual({ deleted: 0 })
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.live.skipIf(skipHelixIntegration)(
  'deleteItemByKey leaves Files and other workspaces untouched',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-delete-${crypto.randomUUID()}`)
      const otherTenantId = WorkspaceId.make(
        `ws-delete-other-${crypto.randomUUID()}`,
      )
      const key = 'task:shared-key'
      const note = yield* brain.addItem(
        syncedNote(tenantId, 'task', 'task', key),
      )
      const otherNote = yield* brain.addItem(
        syncedNote(otherTenantId, 'task', 'task', key),
      )
      const file = yield* brain.addItem({
        tenantId,
        kind: Kind.make('file'),
        label: key,
        canonical: { type: 'file', value: key },
        origin: {
          at: DateTime.makeUnsafe(new Date('2026-12-07T00:00:00Z')),
          actor: { _tag: 'Human' as const, userId: 'sync-test' },
        },
      })

      expect(
        yield* brain.deleteItemByKey({ tenantId, canonicalValue: key }),
      ).toEqual({ deleted: 1 })

      expect(yield* brain.read(note.id, tenantId)).toBeNull()
      expect(yield* brain.read(otherNote.id, otherTenantId)).not.toBeNull()
      expect(yield* brain.readFileItem(file.id, tenantId)).not.toBeNull()
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.effect('rejects a reserved Note key with another canonical type', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(() => ({}), calls)

    const error = yield* Effect.flip(
      brain.addItem(syncedNote(tenantId, 'meeting', 'gcal', 'task:not-mine')),
    )
    expect(error).toMatchObject({
      _tag: 'HelixError',
      message: 'invalid brain item',
    })
    expect(String(error.cause)).toContain(
      'canonical value prefix task: is reserved for canonical type task',
    )
    expect(calls).toEqual([])
  }),
)

it.effect('rejects a reserved key passed to addText', () =>
  Effect.gen(function* () {
    const calls: HelixCall[] = []
    const brain = yield* testBrain(() => ({}), calls)

    const error = yield* Effect.flip(
      brain.addText({
        tenantId,
        label: 'not mine',
        body: 'not mine',
        canonical: { type: 'gcal', value: 'task:x' },
        actor: { _tag: 'Human', userId: 'sync-test' },
      }),
    )
    expect(error).toMatchObject({
      _tag: 'HelixError',
      message: 'invalid brain item',
    })
    expect(String(error.cause)).toContain(
      'canonical value prefix task: is reserved for canonical type task',
    )
    expect(calls).toEqual([])
  }),
)

it.live.skipIf(skipHelixIntegration)(
  'writes a reserved Note key with its own canonical type',
  () =>
    Effect.gen(function* () {
      const helix = yield* HelixClient
      const brain = yield* testBrainWithClient(helix)
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(`ws-reserved-${crypto.randomUUID()}`)

      const written = yield* brain.addItem(
        syncedNote(tenantId, 'task', 'task', 'task:mine'),
      )
      const read = yield* brain.read(written.id, tenantId)
      expect(read?.canonical).toEqual({ type: 'task', value: 'task:mine' })
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)

it.live.skipIf(skipHelixIntegration)(
  'only indexes a linked decision against the current Meeting and notes revisions',
  () =>
    Effect.gen(function* () {
      const brain = yield* testBrainWithClient(yield* HelixClient, {
        title: 'test',
        body: 'test',
      })
      yield* brain.ensureIndexes()
      const tenantId = WorkspaceId.make(crypto.randomUUID())
      const actor = { _tag: 'Human' as const, userId: 'reviewer' }
      const approvedAt = new Date('2026-11-02T00:00:00Z')
      const origin = { actor, at: DateTime.makeUnsafe(approvedAt) }
      const scope = membersScope(['reviewer', 'guest'])
      const viewer = { userId: 'reviewer', teamIds: new Set<string>() }
      const base = { tenantId, origin, scope, kind: Kind.make('note') }
      const meeting = yield* brain.addItem(
        {
          ...base,
          type: 'meeting',
          label: 'Meeting',
          canonical: { type: 'gcal', value: 'gcal:m' },
        },
        { ifRevision: null },
      )
      const notes = {
        ...base,
        type: 'document' as const,
        label: 'Notes',
        body: 'test',
        canonical: { type: 'gdrive', value: 'gdrive:file' },
      }
      const document = yield* brain.addItem(notes, { ifRevision: null })
      yield* brain.linkItems({
        tenantId,
        from: meeting.id,
        to: document.id,
        edge: 'HAS_NOTES',
        actor,
      })
      const canonical = {
        type: 'brain_write_proposal',
        value: crypto.randomUUID(),
      }
      const draft = yield* brain.addItem(
        { ...base, type: 'decision', label: '', canonical },
        'return',
      )
      const publish = (revision: string, audience = scope) =>
        brain.addText({
          tenantId,
          actor,
          scope: audience,
          type: 'decision',
          kind: Kind.make('decision'),
          canonical,
          label: 'Relaunch',
          body: 'Relaunch in May',
          publishDecision: {
            id: draft.id,
            approvedAt,
            meetingId: meeting.id,
            meetingRevision: meeting.revision ?? '',
            documentId: document.id,
            documentRevision: revision,
            decidedByItemId: null,
            aboutProjectItemId: null,
          },
        })
      const revision = document.revision ?? ''
      expect(yield* Effect.flip(publish(revision))).toMatchObject({
        _tag: 'WriteConflict',
      })
      yield* brain.linkItems({
        tenantId,
        from: draft.id,
        to: meeting.id,
        edge: 'DECIDED_IN',
        actor,
      })
      const restricted = membersScope(['reviewer'])
      const current = yield* brain.addItem(
        { ...notes, scope: restricted },
        { ifRevision: revision },
      )
      expect(yield* Effect.flip(publish(revision))).toMatchObject({
        _tag: 'WriteConflict',
      })
      expect(yield* brain.read(draft.id, tenantId, viewer)).toBeNull()
      expect(
        yield* brain.search({ tenantId, query: 'Relaunch', k: 5, viewer }),
      ).not.toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({ id: draft.id }),
        }),
      )
      const saved = yield* publish(current.revision ?? '', restricted)
      expect(saved).toMatchObject({
        id: draft.id,
        scope: restricted,
        indexed: true,
        type: 'decision',
        body: 'Relaunch in May',
        origin: { actor },
      })
      expect(DateTime.toEpochMillis(saved.origin.at)).toBe(approvedAt.getTime())
      expect(
        yield* brain.read(saved.id, tenantId, { ...viewer, userId: 'guest' }),
      ).toBeNull()
      expect(
        (yield* brain.search({
          tenantId,
          query: 'Relaunch',
          k: 5,
          viewer,
        })).map((hit) => hit.item.id),
      ).toContain(saved.id)
    }).pipe(
      Effect.provide(
        makeHelixClientLayer({ baseUrl: 'http://localhost:6968' }),
      ),
    ),
)
