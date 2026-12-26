import { createMigratedTemplate, startTestPostgres } from '@garden/db/testing'
import type { TestProject } from 'vitest/node'

/** Give isolated workers the address of the project's disposable Postgres. */
export default async function setup(project: TestProject) {
  const postgres = await startTestPostgres()
  project.provide('testPostgresUrl', postgres.databaseUrl)
  const template = await createMigratedTemplate(postgres.databaseUrl).catch(
    async (error: unknown) => {
      await postgres.cleanup()
      throw error
    },
  )
  project.provide('testPostgresTemplate', template)
  return () => postgres.cleanup()
}
