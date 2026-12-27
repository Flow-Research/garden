import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, type TestDb } from '../testing/container.js'

const script = fileURLToPath(
  new URL('../../../../scripts/brain-sync-backfill.mjs', import.meta.url),
)
const run = promisify(execFile)

describe('brain-sync-backfill script', () => {
  let testDb: TestDb
  const workspaceId = randomUUID()
  const otherWorkspaceId = randomUUID()

  beforeAll(async () => {
    // Seed before the trigger migration (0077) so the rows have no notes,
    // as on a database that existed before the sync.
    testDb = await startTestDb({ migrationsUpTo: 76 })
    for (const [index, id] of [workspaceId, otherWorkspaceId].entries()) {
      const ownerId = randomUUID()
      const teamId = randomUUID()
      await testDb.db.execute(sql`
        insert into organization (id, name, slug) values (${id}, 'Workspace', ${id});
      `)
      await testDb.db.execute(
        sql`insert into "user" (id, email) values (${ownerId}, ${`${ownerId}@example.test`})`,
      )
      await testDb.db.execute(
        sql`insert into member (organization_id, user_id, role) values (${id}, ${ownerId}, 'owner')`,
      )
      await testDb.db.execute(
        sql`insert into team (id, workspace_id, name, owner_user_id, created_by) values (${teamId}, ${id}, 'Payments', ${ownerId}, ${ownerId})`,
      )
      await testDb.db.execute(
        sql`insert into project (workspace_id, title) values (${id}, 'Q1')`,
      )
      await testDb.db.execute(
        sql`insert into issue (id, workspace_id, number, title, created_by, team_id) values (${randomUUID()}, ${id}, ${index * 10 + 1}, 'With team', ${ownerId}, ${teamId}), (${randomUUID()}, ${id}, ${index * 10 + 2}, 'No team', ${ownerId}, null)`,
      )
    }
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  const backfill = (...args: string[]) =>
    run('node', [script, ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: testDb.databaseUrl },
    })

  const notes = async () =>
    (
      await testDb.pool.query<{ kind: string; count: number }>(
        `select kind, count(*)::int as count from brain_sync_outbox group by kind order by kind`,
      )
    ).rows

  it('counts rows and writes nothing on a dry run', async () => {
    const { stdout } = await backfill('--workspace', workspaceId)
    expect(stdout).toContain('Dry run. Nothing was written.')
    expect(stdout).toContain(workspaceId)
    expect(stdout).not.toContain(otherWorkspaceId)
    expect(await notes()).toEqual([])
  })

  it('inserts each missing note once, per kind and workspace', async () => {
    await backfill('--apply', '--workspace', workspaceId, '--kind', 'task')
    expect(await notes()).toEqual([{ kind: 'task', count: 2 }])

    await backfill('--apply')
    await backfill('--apply')
    expect(await notes()).toEqual([
      { kind: 'person', count: 2 },
      { kind: 'project', count: 2 },
      { kind: 'task', count: 4 },
      { kind: 'team', count: 2 },
    ])
    const versions = await testDb.pool.query(
      'select distinct version from brain_sync_outbox',
    )
    expect(versions.rows).toEqual([{ version: '1' }])
  })

  it('refuses an unknown kind', async () => {
    await expect(backfill('--kind', 'agent')).rejects.toThrow(
      /--kind must be one of/,
    )
  })
})
