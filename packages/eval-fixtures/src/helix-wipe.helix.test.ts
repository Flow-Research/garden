import { CORE_RELATIONSHIP_NAMES } from '@garden/brain/domain/relationships'
import { EDGES, LABELS, PROPS } from '@garden/brain/helix'
import {
  Client,
  g,
  NodeRef,
  type QueryRequest,
  readBatch,
  writeBatch,
} from '@helix-db/helix-db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  addHelixMarker,
  countHelix,
  dropAllHelix,
  readHelixMarkers,
} from './helix-wipe.ts'
import { checkHelixMarker, EVAL_HELIX_MARKER } from './reset-guards.ts'

/**
 * Runs the wipe and the marker reads against a real local Helix, the
 * `pnpm offline:up` image CI starts as a service. It deletes every file,
 * section and note, so it refuses a Helix that already holds any.
 */
const skip = process.env.GARDEN_ITEST_HELIX !== '1'
const client = new Client(process.env.HELIX_URL ?? 'http://localhost:6968')
const edgeLabels = [
  ...new Set([...Object.values(EDGES), ...CORE_RELATIONSHIP_NAMES]),
]
const empty = { [LABELS.Section]: 0, [LABELS.Note]: 0, [LABELS.File]: 0 }

async function run(request: QueryRequest) {
  return client
    .requestBuilder<Record<string, unknown>>()
    .writerOnly()
    .query(request)
    .send()
}

/** Writes nodes of every wiped label, joined by each edge family the wipe drops. */
async function seedGraph({ withEdges }: { withEdges: boolean }) {
  const node = (label: string) =>
    g().addN(label, { [PROPS.tenantId]: 'garden-eval-itest' })
  let batch = writeBatch()
    .varAs('file', node(LABELS.File))
    .varAs('section', node(LABELS.Section))
    .varAs('note', node(LABELS.Note))
    .varAs('other', node(LABELS.Note))
  if (withEdges) {
    batch = batch
      .varAs(
        'has_section',
        g()
          .n(NodeRef.var('file'))
          .addE(EDGES.hasSection, NodeRef.var('section')),
      )
      .varAs(
        'mentions',
        g().n(NodeRef.var('note')).addE(EDGES.mentions, NodeRef.var('section')),
      )
      .varAs(
        'same_as',
        g().n(NodeRef.var('note')).addE(EDGES.sameAs, NodeRef.var('other')),
      )
    for (const [index, name] of CORE_RELATIONSHIP_NAMES.entries()) {
      batch = batch.varAs(
        'relationship_' + index,
        g().n(NodeRef.var('other')).addE(name, NodeRef.var('note')),
      )
    }
  }
  await run(
    batch.returning(['file']).toQueryRequest({ queryName: 'eval.itest_seed' }),
  )
}

/** Counts edges by label, which also catches edges whose source is not a wiped label. */
async function edgesByLabel() {
  let total = 0
  for (const label of edgeLabels) {
    const { count } = await run(
      readBatch()
        .varAs('count', g().eWithLabel(label).count())
        .returning(['count'])
        .toQueryRequest({ queryName: 'eval.itest_count_edges' }),
    )
    total += Number(count)
  }
  return total
}

async function dropMarker() {
  await run(
    writeBatch()
      .varAs('dropped', g().nWithLabel(EVAL_HELIX_MARKER.label).drop())
      .returning(['dropped'])
      .toQueryRequest({ queryName: 'eval.itest_drop_marker' }),
  )
}

describe.skipIf(skip)('eval Helix wipe against local Helix', () => {
  beforeAll(async () => {
    const counts = await countHelix(client)
    const markers = await readHelixMarkers(client)
    if (Object.values(counts).some((count) => count !== 0) || markers.length) {
      throw new Error(
        'This test wipes Helix. Run it against an empty local Helix, not one with dev data.',
      )
    }
  })
  afterAll(() => (skip ? undefined : dropMarker()))

  it('refuses a Helix without the marker and leaves its data in place', async () => {
    await seedGraph({ withEdges: true })
    const before = await countHelix(client)

    const verdict = checkHelixMarker(await readHelixMarkers(client))

    expect(verdict).toMatchObject({ error: { check: 'helix_marker' } })
    expect(await countHelix(client)).toEqual(before)
    expect(before.edges).toBeGreaterThan(0)
  })

  it('reads back the marker it creates with both guard properties', async () => {
    await addHelixMarker(client)
    const markers = await readHelixMarkers(client)

    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({
      target: EVAL_HELIX_MARKER.target,
      marker_id: EVAL_HELIX_MARKER.markerId,
    })
    expect(checkHelixMarker(markers).isOk()).toBe(true)
  })

  it('does not add a second marker when one exists', async () => {
    await addHelixMarker(client)
    expect(await readHelixMarkers(client)).toHaveLength(1)
  })

  it('drops every edge and data node and keeps the marker', async () => {
    expect(await edgesByLabel()).toBeGreaterThan(0)

    const after = await dropAllHelix(client)

    expect(after).toEqual({ ...empty, edges: 0 })
    expect(await edgesByLabel()).toBe(0)
    expect(checkHelixMarker(await readHelixMarkers(client)).isOk()).toBe(true)
  })

  it('finishes a wipe that stopped after the edge drop', async () => {
    await seedGraph({ withEdges: false })
    expect(checkHelixMarker(await readHelixMarkers(client)).isOk()).toBe(true)

    expect(await dropAllHelix(client)).toEqual({ ...empty, edges: 0 })
    expect(checkHelixMarker(await readHelixMarkers(client)).isOk()).toBe(true)
  })
})
