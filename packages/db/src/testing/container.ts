import { randomUUID } from 'node:crypto'
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { GenericContainer, Wait } from 'testcontainers'
import { expect, inject } from 'vitest'
import * as schema from '../schema/index.js'

const here = dirname(fileURLToPath(import.meta.url))
export const MIGRATIONS_DIR = resolve(here, '../../drizzle')

const POSTGRES_IMAGE = 'postgres:16-alpine'

declare module 'vitest' {
  interface ProvidedContext {
    testPostgresUrl?: string
  }
}

type TestDatabaseTarget = Pick<TestDb, 'databaseUrl' | 'cleanup'>

function logProfile(
  run: string | undefined,
  file: string | undefined,
  phase: string,
) {
  if (run === undefined) return
  process.stderr.write(
    `TEST_DB_PROFILE ${JSON.stringify({ run, file, phase, at: Date.now() })}\n`,
  )
}

export type StartTestDbOptions = {
  /**
   * Apply migrations only up to and including this number (the leading
   * digits of the migration tag), so a test can seed data and then run the
   * remaining migrations itself from MIGRATIONS_DIR.
   */
  migrationsUpTo?: number
}

export type TestDb = {
  db: NodePgDatabase<typeof schema>
  pool: Pool
  databaseUrl: string
  cleanup: () => Promise<void>
}

/** Start a disposable Postgres server that a Vitest project can own. */
export async function startTestPostgres(): Promise<TestDatabaseTarget> {
  const postgres = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({
      POSTGRES_USER: 'test',
      POSTGRES_PASSWORD: 'test',
      POSTGRES_DB: 'test',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(
      // Logs can arrive before Docker's mapped host port accepts connections.
      Wait.forAll([
        Wait.forLogMessage(/database system is ready to accept connections/, 2),
        Wait.forListeningPorts(),
      ]),
    )
    .start()
  const host = postgres.getHost()
  const port = postgres.getMappedPort(5432)
  return {
    databaseUrl: `postgres://test:test@${host}:${port}/test`,
    cleanup: async () => {
      await postgres.stop()
    },
  }
}

async function createTestDatabase(
  adminUrl: string,
): Promise<TestDatabaseTarget> {
  const name = `test_${randomUUID().replaceAll('-', '')}`
  const databaseUrl = new URL(adminUrl)
  databaseUrl.pathname = `/${name}`

  async function queryAdmin(sql: string) {
    const admin = new Pool({ connectionString: adminUrl })
    await admin.query(sql).finally(() => admin.end())
  }

  await queryAdmin(`CREATE DATABASE "${name}"`)
  return {
    databaseUrl: databaseUrl.href,
    cleanup: () => queryAdmin(`DROP DATABASE "${name}" WITH (FORCE)`),
  }
}

/** Open a fresh test database and migrate it. The caller owns `cleanup()`. */
export async function startTestDb(
  options: StartTestDbOptions = {},
): Promise<TestDb> {
  const profiling = process.env.GARDEN_PROFILE_TEST_DB === '1'
  const run = profiling ? `${process.pid}:${performance.now()}` : undefined
  const file = profiling ? expect.getState().testPath : undefined
  const adminUrl = inject('testPostgresUrl')
  const setupPhase = adminUrl === undefined ? 'startup' : 'database'
  logProfile(run, file, `${setupPhase}-start`)
  const target =
    adminUrl === undefined
      ? await startTestPostgres()
      : await createTestDatabase(adminUrl)
  logProfile(run, file, `${setupPhase}-ready`)

  const { databaseUrl } = target
  const pool = new Pool({ connectionString: databaseUrl })
  const shutdown = { started: false }
  pool.on('error', (error) => {
    if (shutdown.started && isAdminShutdown(error)) return
    throw error
  })
  const db = drizzle(pool, { schema })

  async function cleanup() {
    shutdown.started = true
    logProfile(run, file, 'cleanup-start')
    await pool.end().finally(() => target.cleanup())
    logProfile(run, file, 'cleanup-end')
  }

  logProfile(run, file, 'migrations-start')
  await migrateTestDb(db, options).catch(async (error: unknown) => {
    await cleanup()
    throw error
  })
  logProfile(run, file, 'migrations-end')

  return { db, pool, databaseUrl, cleanup }
}

async function migrateTestDb(db: TestDb['db'], options: StartTestDbOptions) {
  if (options.migrationsUpTo === undefined) {
    await migrate(db, { migrationsFolder: MIGRATIONS_DIR })
    return
  }

  const folder = migrationsFolderUpTo(options.migrationsUpTo)
  await migrate(db, { migrationsFolder: folder }).finally(() => {
    rmSync(folder, { recursive: true, force: true })
  })
}

/**
 * Stopping the container terminates any connection the pool is still closing,
 * and Postgres reports that as `57P01`. With no pool `error` listener, Node
 * raised it as an unhandled error and Vitest failed whichever test file was
 * running (seen in `-inbox.test.ts` on CI). Only that shutdown error is
 * expected once cleanup starts; anything else still surfaces.
 */
function isAdminShutdown(error: Error) {
  return (error as Error & { code?: string }).code === '57P01'
}

/** A temporary copy of the migrations whose journal stops at `upTo`. */
function migrationsFolderUpTo(upTo: number) {
  const folder = mkdtempSync(join(tmpdir(), 'garden-migrations-'))
  cpSync(MIGRATIONS_DIR, folder, { recursive: true })
  const journalPath = join(folder, 'meta', '_journal.json')
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: Array<{ tag: string }>
  }
  journal.entries = journal.entries.filter(
    (entry) => Number(entry.tag.slice(0, 4)) <= upTo,
  )
  writeFileSync(journalPath, JSON.stringify(journal))
  return folder
}

/**
 * Convenience wrapper: spin up a test db, run `fn`, always tear down.
 */
export async function withTestDb<T>(
  fn: (testDb: TestDb) => Promise<T>,
): Promise<T> {
  const testDb = await startTestDb()
  try {
    return await fn(testDb)
  } finally {
    await testDb.cleanup()
  }
}
