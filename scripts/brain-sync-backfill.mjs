// One-time copy for the Brain sync (docs/concepts/features/brain-sync.md).
// Rows written before the sync triggers existed have no outbox note. This
// script fills the outbox for them; the drainer then writes the Brain. It
// never talks to Helix. Delete it once it has run on every environment.
//
//   node scripts/brain-sync-backfill.mjs [--dry-run | --apply]
//     [--workspace <id>] [--kind person|team|task|project]
//
// Reads DATABASE_URL only. --dry-run (the default) prints counts and writes
// nothing. --apply inserts every missing note in one transaction.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { Client } = createRequire(
  fileURLToPath(new URL('../packages/db/package.json', import.meta.url)),
)('pg')

export const BACKFILL_KINDS = ['person', 'team', 'task', 'project']

/** The rows that need a note, per kind, as `(workspace_id, entity_id)`. */
const SOURCES = {
  person:
    'select organization_id as workspace_id, user_id as entity_id from public.member',
  team: 'select workspace_id, id as entity_id from public.team',
  task: 'select workspace_id, id as entity_id from public.issue',
  project: 'select workspace_id, id as entity_id from public.project',
}

const scoped = (source, workspaceId) =>
  `select * from (${source}) s where $1::uuid is null or s.workspace_id = $1::uuid`

/** Counts source rows and existing notes per workspace and kind. Writes nothing. */
export async function backfillCounts(
  client,
  { workspaceId = null, kinds = BACKFILL_KINDS } = {},
) {
  const counts = []
  for (const kind of kinds) {
    const { rows } = await client.query(
      `select s.workspace_id, count(*)::int as rows,
              count(o.entity_id)::int as notes
       from (${scoped(SOURCES[kind])}) s
       left join public.brain_sync_outbox o
         on o.workspace_id = s.workspace_id and o.kind = $2 and o.entity_id = s.entity_id
       group by s.workspace_id
       order by s.workspace_id`,
      [workspaceId, kind],
    )
    for (const row of rows) counts.push({ kind, ...row })
  }
  if (kinds.includes('task')) {
    const { rows } = await client.query(
      `select workspace_id, count(*) filter (where team_id is not null)::int as with_team,
              count(*) filter (where team_id is null)::int as without_team
       from public.issue where $1::uuid is null or workspace_id = $1::uuid
       group by workspace_id order by workspace_id`,
      [workspaceId],
    )
    for (const row of rows) {
      const task = counts.find(
        (count) =>
          count.kind === 'task' && count.workspace_id === row.workspace_id,
      )
      if (task)
        Object.assign(task, {
          with_team: row.with_team,
          without_team: row.without_team,
        })
    }
  }
  return counts
}

/** Inserts a note for every source row that has none, in one transaction. */
export async function backfillApply(
  client,
  { workspaceId = null, kinds = BACKFILL_KINDS } = {},
) {
  const inserted = {}
  await client.query('begin')
  const result = await Promise.resolve()
    .then(async () => {
      for (const kind of kinds) {
        const { rowCount } = await client.query(
          `insert into public.brain_sync_outbox (workspace_id, kind, entity_id)
           select s.workspace_id, $2, s.entity_id from (${scoped(SOURCES[kind])}) s
           on conflict (workspace_id, kind, entity_id) do nothing`,
          [workspaceId, kind],
        )
        inserted[kind] = rowCount ?? 0
      }
      await client.query('commit')
      return inserted
    })
    .catch(async (error) => {
      await client.query('rollback')
      throw error
    })
  return result
}

function readOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      workspace: { type: 'string' },
      kind: { type: 'string' },
    },
  })
  if (values.apply && values['dry-run']) {
    throw new Error('Pass --apply or --dry-run, not both.')
  }
  if (values.kind !== undefined && !BACKFILL_KINDS.includes(values.kind)) {
    throw new Error(`--kind must be one of ${BACKFILL_KINDS.join(', ')}.`)
  }
  return {
    apply: values.apply,
    workspaceId: values.workspace ?? null,
    kinds: values.kind === undefined ? BACKFILL_KINDS : [values.kind],
  }
}

async function main() {
  const options = readOptions(process.argv.slice(2))
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) throw new Error('DATABASE_URL is required.')
  const client = new Client({ connectionString })
  await client.connect()
  await (
    options.apply
      ? backfillApply(client, options).then((inserted) => {
          console.log('Inserted outbox notes:')
          console.table(inserted)
        })
      : backfillCounts(client, options).then((counts) => {
          console.log('Dry run. Nothing was written.')
          console.table(counts)
        })
  ).finally(() => client.end())
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}
