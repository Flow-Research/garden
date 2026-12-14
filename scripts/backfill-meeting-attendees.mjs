import {
  g,
  Predicate,
  PropertyValue,
  readBatch,
  writeBatch,
} from '@helix-db/helix-db'

const [, , mode] = process.argv
const { HELIX_URL, HELIX_API_KEY } = process.env
if (!HELIX_URL || !HELIX_API_KEY || !['--dry-run', '--apply'].includes(mode)) {
  console.error(
    'Set HELIX_URL and HELIX_API_KEY and pass --dry-run or --apply.',
  )
  process.exit(2)
}

async function request(batch, name) {
  const response = await fetch(`${HELIX_URL.replace(/\/$/, '')}/v2/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${HELIX_API_KEY}`,
      'content-type': 'application/json',
      ...(name === 'write' ? { 'x-helix-await-durable': 'true' } : {}),
    },
    body: batch
      .toQueryRequest({ queryName: `brain.backfill_attendees.${name}` })
      .toJsonString(),
  })
  if (!response.ok)
    throw new Error(`Helix request failed with status ${response.status}.`)
  return JSON.parse(await response.text(), (key, value, context) =>
    key === '$id' && typeof value === 'number' ? BigInt(context.source) : value,
  )
}

const eligible = (nodes) =>
  nodes
    .where(Predicate.eq('type', 'meeting'))
    .where(Predicate.eq('scope_kind', 'members'))

async function missing() {
  const { items } = await request(
    readBatch()
      .varAs(
        'items',
        eligible(g().nWithLabel('note')).valueMap([
          '$id',
          'scope_user_ids',
          'attendee_user_ids',
          'revision',
        ]),
      )
      .returning(['items']),
    'read',
  )
  return items.filter((item) => item.attendee_user_ids == null)
}

const rows = await missing()
if (mode === '--apply') {
  for (const row of rows) {
    const ids = row.scope_user_ids
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 50 ||
      !ids.every((id) => typeof id === 'string' && id.length > 0) ||
      (row.revision != null && typeof row.revision !== 'string')
    )
      throw new Error('Invalid Meeting audience or revision.')
    await request(
      writeBatch()
        .varAs(
          'updated',
          eligible(g().n([row.$id]))
            .where(Predicate.isNull('attendee_user_ids'))
            .where(
              row.revision == null
                ? Predicate.isNull('revision')
                : Predicate.eq('revision', row.revision),
            )
            .setProperty('attendee_user_ids', PropertyValue.stringArray(ids)),
        )
        .returning(['updated']),
      'write',
    )
  }
  if ((await missing()).length > 0)
    throw new Error('Some Meetings still require backfill.')
}
process.stdout.write(
  `${JSON.stringify({ mode, missingAtStart: rows.length })}\n`,
)
