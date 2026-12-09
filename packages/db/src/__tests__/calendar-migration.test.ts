import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS_DIR, startTestDb, type TestDb } from '../testing/index.js'

describe('calendar migration 0073 (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb({ migrationsUpTo: 72 })
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  const migrateRest = () =>
    migrate(drizzle(testDb.pool), { migrationsFolder: MIGRATIONS_DIR })

  const calendarTables = async () => {
    const { rows } = await testDb.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_name LIKE 'calendar\\_%' ORDER BY table_name`,
    )
    return rows.map((row) => row.table_name)
  }

  it.each(['user', 'organization'])(
    'gives up without changes while a write holds the %s table',
    async (table) => {
      const writer = await testDb.pool.connect()
      await writer.query('BEGIN')
      await writer.query(`LOCK TABLE "${table}" IN ROW EXCLUSIVE MODE`)
      const migration = expect(migrateRest()).rejects.toMatchObject({
        cause: { code: '55P03' },
      })
      await migration.finally(async () => {
        await writer.query('ROLLBACK')
        writer.release()
      })
      await expect(calendarTables()).resolves.toEqual([])
    },
    20_000,
  )

  it('applies once the tables are free', async () => {
    await migrateRest()
    await expect(calendarTables()).resolves.toEqual([
      'calendar_event_link',
      'calendar_meeting',
      'calendar_sync_state',
    ])
  })
})
