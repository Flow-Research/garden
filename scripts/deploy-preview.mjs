import { spawnSync } from 'node:child_process'
import { databaseEnvForTarget, deploymentTargets } from '../deploy-targets.mjs'

/**
 * Deploys garden-preview against its own disposable Postgres database.
 * PREVIEW_DATABASE_URL is required, is copied into DATABASE_URL for
 * migrations, Hyperdrive, and the Worker secret, and databaseEnvForTarget
 * refuses it when it shares a Postgres server with staging, dev, or eval.
 */
const env = databaseEnvForTarget(deploymentTargets.preview)
for (const script of ['deploy:migrate', 'deploy:preview:alchemy']) {
  const result = spawnSync('pnpm', ['run', script], { stdio: 'inherit', env })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
