import { CORE_RELATIONSHIP_NAMES } from '@garden/brain/domain/relationships'
import { EDGES, LABELS, PROPS } from '@garden/brain/helix'
import {
  BatchCondition,
  type Client,
  g,
  HelixError,
  type QueryRequest,
  readBatch,
  writeBatch,
} from '@helix-db/helix-db'
import { Result } from 'better-result'
import { EVAL_HELIX_MARKER } from './reset-guards.ts'

const nodes = [LABELS.Section, LABELS.Note, LABELS.File]
const edges = [
  ...new Set([...Object.values(EDGES), ...CORE_RELATIONSHIP_NAMES]),
]

function read(client: Client, request: QueryRequest) {
  return client
    .requestBuilder<Record<string, unknown>>()
    .writerOnly()
    .query(request)
    .send()
}

function write(client: Client, request: QueryRequest) {
  return Result.tryPromise(
    {
      try: () =>
        client
          .requestBuilder()
          .writerOnly()
          .shouldAwaitDurability(true)
          .query(request)
          .send(),
      catch: (error) => error,
    },
    {
      retry: {
        times: 3,
        delayMs: 20,
        backoff: 'exponential',
        shouldRetry: (error) =>
          error instanceof HelixError && error.isConflict(),
      },
    },
  ).then((result) => result.unwrap())
}

/** Reads the marker from the same writer used for the reset. */
export async function readHelixMarkers(
  client: Client,
): Promise<readonly unknown[]> {
  const { marker } = await read(
    client,
    readBatch()
      .varAs(
        'marker',
        g()
          .nWithLabel(EVAL_HELIX_MARKER.label)
          .valueMap(['$id', 'target', 'marker_id']),
      )
      .returning(['marker'])
      .toQueryRequest({ queryName: 'eval.read_marker' }),
  )
  if (!Array.isArray(marker)) throw new Error('Invalid Helix marker response.')
  return marker
}

/** Creates the marker after the caller has verified the eval host and empty graph. */
export async function addHelixMarker(client: Client) {
  await write(
    client,
    writeBatch()
      .varAs('existing', g().nWithLabel(EVAL_HELIX_MARKER.label))
      .varAsIf(
        'marker',
        BatchCondition.varEmpty('existing'),
        g().addN(EVAL_HELIX_MARKER.label, {
          target: EVAL_HELIX_MARKER.target,
          marker_id: EVAL_HELIX_MARKER.markerId,
        }),
      )
      .returning(['marker'])
      .toQueryRequest({ queryName: 'eval.add_marker' }),
  )
}

async function count(client: Client, selection: QueryRequest) {
  const { count } = await read(client, selection)
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('Invalid Helix count response.')
  }
  return count
}

/** Counts all reset-managed nodes and their outgoing edges on the eval writer. */
export async function countHelix(client: Client) {
  const counts: Record<string, number> = {}
  for (const label of nodes) {
    counts[label] = await count(
      client,
      readBatch()
        .varAs('count', g().nWithLabel(label).count())
        .returning(['count'])
        .toQueryRequest({ queryName: 'eval.count_nodes' }),
    )
  }
  counts.edges = await countOutgoingEdges(client)
  return counts
}

async function countOutgoingEdges(client: Client) {
  let total = 0
  for (const label of [...nodes, EVAL_HELIX_MARKER.label]) {
    total += await count(
      client,
      readBatch()
        .varAs('count', g().nWithLabel(label).outE().count())
        .returning(['count'])
        .toQueryRequest({ queryName: 'eval.count_edges' }),
    )
  }
  return total
}

/** Wipes the eval graph's data while preserving the marker needed for retries. */
export async function dropAllHelix(client: Client) {
  for (const label of edges) {
    await write(
      client,
      writeBatch()
        .varAs('dropped', g().eWithLabel(label).drop())
        .returning(['dropped'])
        .toQueryRequest({ queryName: 'eval.drop_edges' }),
    )
  }
  if (await countOutgoingEdges(client)) {
    throw new Error('Helix still contains edges after the eval edge wipe.')
  }
  for (const label of nodes) {
    // Match Brain's delete order so vector and text indexes lose their keys safely.
    await write(
      client,
      writeBatch()
        .varAs(
          'dropped',
          g()
            .nWithLabel(label)
            .removeProperty(PROPS.label)
            .removeProperty(PROPS.body)
            .removeProperty(PROPS.tenantId)
            .drop(),
        )
        .returning(['dropped'])
        .toQueryRequest({ queryName: 'eval.drop_nodes' }),
    )
  }
  return countHelix(client)
}
