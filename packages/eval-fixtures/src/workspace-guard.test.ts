import { schema } from '@garden/db'
import { startTestDb, startTestPostgres, type TestDb } from '@garden/db/testing'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { checkOnlyEvalWorkspaces } from './workspace-guard.ts'

describe('checkOnlyEvalWorkspaces on a migrated database', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  })
  afterAll(async () => {
    await testDb.cleanup()
  })
  beforeEach(async () => {
    await testDb.db.delete(schema.organization)
  })

  it('accepts a database with no workspaces', async () => {
    expect((await checkOnlyEvalWorkspaces(testDb.db)).isOk()).toBe(true)
  })

  it('accepts every slug with the garden-eval prefix', async () => {
    await testDb.db.insert(schema.organization).values([
      { name: 'Eval', slug: 'garden-eval' },
      { name: 'Eval trial', slug: 'garden-eval-5f0c1a2b' },
      { name: 'Eval by hand', slug: 'garden-eval-test' },
    ])
    expect((await checkOnlyEvalWorkspaces(testDb.db)).isOk()).toBe(true)
  })

  it('refuses a database that holds any other workspace', async () => {
    await testDb.db.insert(schema.organization).values([
      { name: 'Eval', slug: 'garden-eval-5f0c1a2b' },
      { name: 'Acme', slug: 'acme' },
    ])
    const result = await checkOnlyEvalWorkspaces(testDb.db)
    if (result.isOk()) throw new Error('expected a refusal')
    expect(result.error.check).toBe('only_eval_workspaces')
    expect(result.error.message).not.toContain('acme')
  })
})

describe('checkOnlyEvalWorkspaces on a database before its first migration', () => {
  it('accepts it, because it holds no workspaces yet', async () => {
    const postgres = await startTestPostgres()
    const pool = new Pool({ connectionString: postgres.databaseUrl })
    const result = await checkOnlyEvalWorkspaces(
      drizzle(pool, { schema }),
    ).finally(() => pool.end().finally(() => postgres.cleanup()))
    expect(result.isOk()).toBe(true)
  })
})
