import { g, Predicate, readBatch, writeBatch } from '@helix-db/helix-db'

const [, , mode] = process.argv

if (process.argv.length !== 3 || !['--dry-run', '--apply'].includes(mode)) {
  console.error(
    'Usage: node scripts/backfill-brain-document-type.mjs --dry-run|--apply',
  )
  process.exit(2)
}

const baseUrl = process.env.HELIX_URL
const apiKey = process.env.HELIX_API_KEY
const WRITE_BATCH_SIZE = 100

if (
  baseUrl === undefined ||
  baseUrl === '' ||
  apiKey === undefined ||
  apiKey === ''
) {
  console.error('HELIX_URL and HELIX_API_KEY are required.')
  process.exit(2)
}

const queryUrl = new URL(baseUrl)
queryUrl.pathname = `${queryUrl.pathname.replace(/\/$/, '')}/v2/query`
queryUrl.search = ''
queryUrl.hash = ''

const request = async (query, durable = false) => {
  const response = await fetch(queryUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      ...(durable ? { 'x-helix-await-durable': 'true' } : {}),
    },
    body: query.toJsonString(),
  })

  if (!response.ok) {
    throw new Error(`Helix request failed with status ${response.status}.`)
  }

  return response.json()
}

const itemRows = (result) => {
  const value = result.items
  if (!Array.isArray(value)) {
    throw new Error('Helix returned an invalid item list.')
  }
  return value.filter((row) => typeof row === 'object' && row !== null)
}

const readQuery = readBatch()
  .varAs(
    'items',
    g()
      .nWithLabelWhere('file', Predicate.eq('kind', 'file'))
      .valueMap(['$id', 'type']),
  )
  .returning(['items'])
  .toQueryRequest({ queryName: 'brain.backfill_document_type.read' })

const matchedRows = itemRows(await request(readQuery))
const rowsToUpdate = matchedRows.filter((row) => row.type !== 'document')

if (mode === '--apply' && rowsToUpdate.length > 0) {
  const itemIds = rowsToUpdate.map((row) => {
    const id = row.$id ?? row.id
    if (typeof id === 'number' && Number.isSafeInteger(id)) return id
    if (typeof id === 'bigint') return id
    throw new Error('Helix returned an invalid item id.')
  })

  for (let offset = 0; offset < itemIds.length; offset += WRITE_BATCH_SIZE) {
    const updateQuery = writeBatch()
      .varAs(
        'updated',
        g()
          .n(itemIds.slice(offset, offset + WRITE_BATCH_SIZE))
          .where(Predicate.eq('$label', 'file'))
          .where(Predicate.eq('kind', 'file'))
          .setProperty('type', 'document'),
      )
      .returning(['updated'])
      .toQueryRequest({ queryName: 'brain.backfill_document_type.update' })

    await request(updateQuery, true)
  }

  const remainingRows = itemRows(await request(readQuery)).filter(
    (row) => row.type !== 'document',
  )
  if (remainingRows.length > 0) {
    throw new Error('The backfill left matching file items without a type.')
  }
}

console.log(
  JSON.stringify({
    mode: mode === '--dry-run' ? 'dry-run' : 'apply',
    matched: matchedRows.length,
    alreadyDocument: matchedRows.length - rowsToUpdate.length,
    updated: mode === '--apply' ? rowsToUpdate.length : 0,
  }),
)
