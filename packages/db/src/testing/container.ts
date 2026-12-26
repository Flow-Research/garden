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
import { inject } from 'vitest'
import * as schema from '../schema/index.js'

const here = dirname(fileURLToPath(import.meta.url))
export const MIGRATIONS_DIR = resolve(here, '../../drizzle')

const POSTGRES_IMAGE = 'postgres:16-alpine'

declare module 'vitest' {
  interface ProvidedContext {
    testPostgresUrl?: string
    testPostgresTemplate?: string
  }
}

type TestDatabaseTarget = Pick<TestDb, 'databaseUrl' | 'cleanup'>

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

const TEMPLATE_DATABASE = 'garden_migrated_template'

async function queryAdmin(adminUrl: string, sql: string) {
  const admin = new Pool({ connectionString: adminUrl })
  await admin.query(sql).finally(() => admin.end())
}

function databaseUrlFor(adminUrl: string, name: string) {
  const databaseUrl = new URL(adminUrl)
  databaseUrl.pathname = `/${name}`
  return databaseUrl.href
}

/**
 * Migrate one template database on a shared test Postgres server, so each
 * `startTestDb()` clones it instead of running every migration again.
 * Call once, before any test worker opens a database.
 */
export async function createMigratedTemplate(adminUrl: string) {
  await queryAdmin(adminUrl, `CREATE DATABASE "${TEMPLATE_DATABASE}"`)
  const pool = new Pool({
    connectionString: databaseUrlFor(adminUrl, TEMPLATE_DATABASE),
  })
  await migrate(drizzle(pool, { schema }), {
    migrationsFolder: MIGRATIONS_DIR,
  }).finally(() => pool.end())
  // Postgres refuses to clone a template while anything is connected to it.
  await queryAdmin(
    adminUrl,
    `ALTER DATABASE "${TEMPLATE_DATABASE}" WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
  )
  return TEMPLATE_DATABASE
}

async function createTestDatabase(
  adminUrl: string,
  template: string | undefined,
): Promise<TestDatabaseTarget> {
  const name = `test_${randomUUID().replaceAll('-', '')}`
  await queryAdmin(
    adminUrl,
    template
      ? `CREATE DATABASE "${name}" TEMPLATE "${template}"`
      : `CREATE DATABASE "${name}"`,
  )
  return {
    databaseUrl: databaseUrlFor(adminUrl, name),
    cleanup: () => queryAdmin(adminUrl, `DROP DATABASE "${name}" WITH (FORCE)`),
  }
}

/**
 * Open a fresh, fully migrated test database. On a shared server with a
 * migrated template it is a clone of that template. The caller owns `cleanup()`.
 */
export async function startTestDb(
  options: StartTestDbOptions = {},
): Promise<TestDb> {
  const adminUrl = inject('testPostgresUrl')
  // A partial migration needs an empty database, so it never uses the template.
  const template =
    options.migrationsUpTo === undefined
      ? inject('testPostgresTemplate')
      : undefined
  const target =
    adminUrl === undefined
      ? await startTestPostgres()
      : await createTestDatabase(adminUrl, template)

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
    await pool.end().finally(() => target.cleanup())
  }

  if (adminUrl !== undefined && template !== undefined)
    return { db, pool, databaseUrl, cleanup }

  await migrateTestDb(db, options).catch(async (error: unknown) => {
    await cleanup()
    throw error
  })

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
