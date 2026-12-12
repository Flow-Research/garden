import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import {
  databaseEnvForTarget,
  deploymentTargets,
  helixEnvForTarget,
  helixUrlRefusal,
} from '../deploy-targets.mjs'

/**
 * Deploys garden-eval against its own Neon branch and its own Helix stack.
 * Every check runs before `deploy:migrate`, so a wrong URL never reaches a
 * schema change. The database checks live in packages/eval-fixtures, which a
 * root script cannot import, so this starts them as a child process with the
 * same loader the reset uses. Reference: docs/specs/eval-copy.md, part 2.
 */
const root = resolve(import.meta.dirname, '..')
const target = deploymentTargets.eval

// deploy:migrate loads the root .env (scripts/run-with-root-env.mjs). Load it
// here first, so the guards see the same PG* and EVAL_* values the migration
// will. Like that script, existing variables win over the file.
const rootEnvPath = resolve(root, '.env')
if (existsSync(rootEnvPath)) loadEnvFile(rootEnvPath)

function fail(message) {
  process.stderr.write(`deploy:eval refused: ${message}\n`)
  process.exit(2)
}

function step(message) {
  process.stdout.write(`deploy:eval: ${message}\n`)
}

for (const name of [
  target.databaseUrlEnv,
  target.helixUrlEnv,
  target.helixApiKeyEnv,
]) {
  if (!process.env[name]) fail(`${name} must be set.`)
}

step('checking the eval database identity and workspaces')
const check = spawnSync(
  process.execPath,
  [
    '--import',
    'tsx',
    resolve(root, 'packages/eval-fixtures/src/check-database.ts'),
  ],
  { cwd: resolve(root, 'packages/eval-fixtures'), stdio: 'inherit' },
)
if (check.error)
  fail(`could not start the database check (${check.error.code}).`)
if (check.status !== 0) fail('the eval database check did not pass.')

step('checking the eval Helix URL')
const helixRefusal = helixUrlRefusal(
  process.env[target.helixUrlEnv],
  target.helixHostSha256,
)
if (helixRefusal) fail(`${target.helixUrlEnv} ${helixRefusal}.`)
const deployEnv = helixEnvForTarget(target, databaseEnvForTarget(target))

for (const script of ['deploy:migrate', 'deploy:eval:alchemy']) {
  step(`running ${script}`)
  const result = spawnSync('pnpm', ['run', script], {
    stdio: 'inherit',
    env: deployEnv,
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
