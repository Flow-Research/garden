import { Result } from 'better-result'
import { schema } from '@garden/db'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { checkEvalDatabaseUrl, EvalTargetRefused } from './database-identity.ts'
import { evalDatabaseIdentity } from './eval-target.ts'
import { checkOnlyEvalWorkspaces } from './workspace-guard.ts'

/**
 * Runs both database guards against `EVAL_DATABASE_URL`: the pinned identity
 * check, then the eval-only workspace check. `scripts/deploy-eval.mjs` starts
 * this file with `node --import tsx` before `deploy:migrate`, because a root
 * script cannot import a workspace package. Exit 0 accepts, 2 refuses.
 */
async function main() {
  const urlCheck = checkEvalDatabaseUrl({
    url: process.env.EVAL_DATABASE_URL,
    identity: evalDatabaseIdentity(),
    env: process.env,
  })
  if (urlCheck.isErr()) return refuse(urlCheck.error)

  const pool = new Pool({ connectionString: urlCheck.value })
  const workspaces = await Result.tryPromise({
    try: () => checkOnlyEvalWorkspaces(drizzle(pool, { schema })),
    catch: (cause) =>
      new EvalTargetRefused({
        check: 'database_reachable',
        message: `Could not read the eval database (${errorCode(cause)}).`,
      }),
  })
  await pool.end()

  const verdict = workspaces.andThen((result) => result)
  if (verdict.isErr()) return refuse(verdict.error)
  process.stdout.write('eval database check passed\n')
}

function refuse(error: EvalTargetRefused) {
  process.stderr.write(`eval database check refused: ${error.message}\n`)
  process.exitCode = 2
}

/** A connection error's code, never its message, which can carry the URL. */
function errorCode(cause: unknown) {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    return String(cause.code)
  }
  return 'unknown error'
}

await main()
