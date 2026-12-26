import { pathToFileURL } from 'node:url'
import {
  g,
  PropertyProjection,
  readBatch,
  SourcePredicate,
} from '@helix-db/helix-db'
import { isCoreRelationshipName } from '../src/domain/relationships.ts'

type EdgeRow = {
  readonly name?: unknown
  readonly origin?: unknown
}

const QUERY_NAME = 'brain.count_agent_link_names'

/** Builds a read-only query for edge labels and their existing origin values. */
export const buildCountLinkNamesQuery = () =>
  readBatch()
    .varAs(
      'edges',
      g()
        .eWhere(SourcePredicate.hasKey('$label'))
        .project([
          PropertyProjection.renamed('$label', 'name'),
          PropertyProjection.new('origin'),
        ]),
    )
    .returning(['edges'])
    .toQueryRequest({ queryName: QUERY_NAME })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isEdgeRow = (value: unknown): value is EdgeRow => isRecord(value)

const isAgentOrigin = (origin: unknown): boolean => {
  if (typeof origin === 'string') {
    return /"actor"\s*:\s*\{[^}]*"_tag"\s*:\s*"Agent"/.test(origin)
  }
  return (
    isRecord(origin) && isRecord(origin.actor) && origin.actor._tag === 'Agent'
  )
}

/** Counts agent-authored edges by exact label and marks reserved-name collisions. */
export const countAgentLinkNames = (rows: readonly EdgeRow[]) => {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (typeof row.name !== 'string' || !isAgentOrigin(row.origin)) continue
    counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
  }
  return [...counts]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, count]) => ({
      name,
      count,
      collidesWithCoreRelationship: isCoreRelationshipName(name),
    }))
}

const run = async () => {
  const baseUrl = process.env.HELIX_URL
  const apiKey = process.env.HELIX_API_KEY
  if (
    baseUrl === undefined ||
    baseUrl === '' ||
    apiKey === undefined ||
    apiKey === ''
  ) {
    throw new Error('HELIX_URL and HELIX_API_KEY are required.')
  }

  const queryUrl = new URL(baseUrl)
  queryUrl.pathname = `${queryUrl.pathname.replace(/\/$/, '')}/v2/query`
  queryUrl.search = ''
  queryUrl.hash = ''
  const response = await fetch(queryUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: buildCountLinkNamesQuery().toJsonString(),
  })
  if (!response.ok) {
    throw new Error(`Helix read failed with status ${response.status}.`)
  }
  const result: unknown = await response.json()
  if (!isRecord(result) || !Array.isArray(result.edges)) {
    throw new Error('Helix returned an invalid edge list.')
  }
  process.stdout.write(
    `${JSON.stringify(countAgentLinkNames(result.edges.filter(isEdgeRow)), null, 2)}\n`,
  )
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectRun) {
  void run().catch(() => {
    console.error('Agent link count failed. Check HELIX_URL and Helix access.')
    process.exitCode = 1
  })
}
