import { startTestPostgres } from '@garden/db/testing'
import type { TestProject } from 'vitest/node'

/** Give isolated workers the address of the project's disposable Postgres. */
export default async function setup(project: TestProject) {
  const startedAt = Date.now()
  const postgres = await startTestPostgres()
  project.provide('testPostgresUrl', postgres.databaseUrl)
  if (process.env.GARDEN_PROFILE_TEST_DB === '1') {
    process.stderr.write(
      `TEST_DB_SHARED_STARTUP_MS ${Date.now() - startedAt}\n`,
    )
  }
  return () => postgres.cleanup()
}
