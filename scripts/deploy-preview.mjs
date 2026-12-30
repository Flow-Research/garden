import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import { databaseEnvForTarget, deploymentTargets } from '../deploy-targets.mjs'

/**
 * Deploys garden-preview against its own disposable Postgres database.
 * PREVIEW_DATABASE_URL is required, is copied into DATABASE_URL for
 * migrations, Hyperdrive, and the Worker secret, and databaseEnvForTarget
 * refuses it when it shares a Postgres server with staging, dev, or eval.
 */
const root = resolve(import.meta.dirname, '..')

// deploy:migrate loads the root .env (scripts/run-with-root-env.mjs). Load it
// here first, so the separation check sees the same DEV_DATABASE_URL /
// EVAL_DATABASE_URL / PREVIEW_DATABASE_URL values the migration will. Like
// that script, existing variables win over the file.
const rootEnvPath = resolve(root, '.env')
if (existsSync(rootEnvPath)) loadEnvFile(rootEnvPath)

// Migrations run with DATABASE_URL mapped from PREVIEW_DATABASE_URL. Alchemy
// validates the same separation itself and reads PREVIEW_DATABASE_URL directly,
// so it gets the original environment: the mapped one would make DATABASE_URL
// equal PREVIEW_DATABASE_URL and trip the guard.
const migrationEnv = databaseEnvForTarget(deploymentTargets.preview)
const deployEnv = { ...process.env }

function run(script, env) {
  const result = spawnSync('pnpm', ['run', script], { stdio: 'inherit', env })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('deploy:migrate', migrationEnv)
run('deploy:preview:alchemy', deployEnv)
