import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  deploymentTargets,
  databaseEnvForTarget,
  deploymentTargetFromBranch,
  deploymentTargetFromEnv,
  helixEnvForTarget,
} from '../deploy-targets.mjs'
import * as deployTargetsModule from '../deploy-targets.mjs'
import {
  optionalCredentialPairIsConfigured,
  validateOptionalDiscordCredentials,
} from '../deploy-env.mjs'
import { brainSyncCronProblems } from './brain-sync-cron.mjs'

const root = resolve(import.meta.dirname, '..')
const alchemySource = readFileSync(resolve(root, 'alchemy.run.ts'), 'utf8')
const packageJson = JSON.parse(
  readFileSync(resolve(root, 'package.json'), 'utf8'),
)
const webPackageJson = JSON.parse(
  readFileSync(resolve(root, 'apps/web/package.json'), 'utf8'),
)
const viteSource = readFileSync(
  resolve(root, 'apps/web/vite.config.ts'),
  'utf8',
)
const devSource = readFileSync(
  resolve(root, 'apps/web/scripts/dev.mjs'),
  'utf8',
)
const ciWorkflowSource = readFileSync(
  resolve(root, '.github/workflows/ci.yml'),
  'utf8',
)
const publicWranglerSources = [
  'apps/web/wrangler.jsonc',
  'apps/web/wrangler.containers.jsonc',
].map((path) => readFileSync(resolve(root, path), 'utf8'))
const gitignoreSource = readFileSync(resolve(root, '.gitignore'), 'utf8')
const workspaceSource = readFileSync(
  resolve(root, 'pnpm-workspace.yaml'),
  'utf8',
)
const sandboxVersion = workspaceSource.match(
  /^\s+"@cloudflare\/sandbox":\s+"([^"]+)"$/m,
)?.[1]
const sandboxImage = `docker.io/cloudflare/sandbox:${sandboxVersion}-python`

assert.deepEqual(Object.keys(deploymentTargets), [
  'staging',
  'dev',
  'preview',
  'eval',
])
assert.equal(deploymentTargets.staging.workerName, 'garden-staging')
assert.equal(deploymentTargets.preview.workerName, 'garden-preview')
assert.equal(deploymentTargets.staging.emptyBucketsOnDestroy, false)
assert.equal(deploymentTargets.preview.emptyBucketsOnDestroy, true)
assert.equal(deploymentTargets.preview.databaseUrlEnv, 'PREVIEW_DATABASE_URL')
assert.notEqual(
  deploymentTargets.preview.databaseUrlEnv,
  deploymentTargets.staging.databaseUrlEnv,
  'preview must not read the staging database URL variable',
)

for (const [key, target] of Object.entries(deploymentTargets)) {
  assert.equal(
    typeof target.aiGatewayAuthentication,
    'boolean',
    `${key} must choose AI Gateway authentication explicitly`,
  )
}
for (const key of ['staging', 'dev', 'preview']) {
  assert.equal(
    deploymentTargets[key].aiGatewayAuthentication,
    false,
    `${key} AI Gateway authentication cannot be enabled by this deploy config`,
  )
}
assert.equal(deploymentTargets.eval.aiGatewayAuthentication, true)

assert.match(publicWranglerSources[0], /"name": "garden-staging"/)
assert.match(publicWranglerSources[1], /"name": "garden-local"/)

for (const source of publicWranglerSources) {
  assert.match(source, /"id": "0{32}"/)
  assert.match(source, /"database_id": "00000000-0000-0000-0000-000000000000"/)
  assert.equal(
    [...source.matchAll(/"id": "([a-f0-9]{32})"/g)].every((match) =>
      /^0+$/.test(match[1]),
    ),
    true,
  )
  assert.equal(
    [...source.matchAll(/"database_id": "([a-f0-9-]{36})"/g)].every((match) =>
      /^0+$/.test(match[1].replaceAll('-', '')),
    ),
    true,
  )
  assert.doesNotMatch(source, /"tail_consumers"/)
  assert.match(
    source,
    /"ai":\s*\{[^}]*"binding": "AI",[^}]*"remote": true[^}]*\}/,
  )
  assert.equal([...source.matchAll(/"remote": true/g)].length, 1)
}

assert.match(gitignoreSource, /apps\/web\/wrangler\.local\.jsonc/)
assert.match(gitignoreSource, /apps\/web\/wrangler\.containers\.local\.jsonc/)
assert.match(devSource, /wrangler\.containers\.local\.jsonc/)
assert.match(devSource, /wrangler\.local\.jsonc/)
// Remote bindings stay on for the default dev path; only the explicit
// --offline flag may turn them off (the offline mode never touches the
// wrangler configs, so the single AI "remote": true assertions above keep
// guarding the deploy surface).
assert.match(
  devSource,
  /CLOUDFLARE_VITE_REMOTE_BINDINGS = offline \? '0' : '1'/,
)
assert.match(devSource, /const offline = args\.has\('--offline'\)/)
assert.match(
  devSource,
  /useLocalOverlay = containers && existsSync\(localFile\)/,
)
assert.doesNotMatch(devSource, /localOnly|--local\b/)
assert.equal(
  packageJson.scripts.dev,
  'turbo run dev:local --ui=tui --filter=@garden/web',
)
assert.equal(
  packageJson.scripts['dev:offline'],
  'turbo run dev:offline --ui=tui --filter=@garden/web',
)
assert.equal(webPackageJson.scripts['dev:local'], 'node ./scripts/dev.mjs')
assert.equal(
  webPackageJson.scripts['dev:offline'],
  'node ./scripts/dev.mjs --offline',
)

// The deployed model default must remain Workers AI: offline/openai-compatible
// is opt-in via GARDEN_MODEL_PROVIDER / GARDEN_OFFLINE only.
const modelSource = readFileSync(
  resolve(root, 'packages/agent-runtime/src/model.ts'),
  'utf8',
)
assert.match(
  modelSource,
  /DEFAULT_AGENT_MODEL_PROFILE =\s*\n?\s*agentModelProfiles\.deepseekV41FlashWorkersAi/,
)
assert.match(
  modelSource,
  /:\s*'workers-ai'\s*\n\s*if \(provider === 'workers-ai'\) return DEFAULT_AGENT_MODEL_PROFILE/,
)

const uniqueFields = [
  'stackName',
  'brainFilesId',
  'brainFilesBucket',
  'workerId',
  'workerName',
  'tailWorkerId',
  'tailWorkerName',
  'filesId',
  'filesBucket',
  'databaseId',
  'databaseName',
  'executorDatabaseId',
  'executorDatabaseName',
  'executorBlobsId',
  'executorBlobsBucket',
  'agentDoId',
  'workflowId',
  'workflowName',
  'decideAnalysisWorkflowId',
  'decideAnalysisWorkflowName',
  'githubRepoImportWorkflowId',
  'githubRepoImportWorkflowName',
  'calendarSyncWorkflowId',
  'calendarSyncWorkflowName',
  'sandboxId',
  'sandboxName',
  'aiGatewayId',
  'workspaceRealtimeId',
]

for (const field of uniqueFields) {
  const values = Object.values(deploymentTargets).map((target) => target[field])
  assert.equal(
    new Set(values).size,
    values.length,
    `deployment targets must not share ${field}`,
  )
  for (const value of values) {
    assert.equal(typeof value, 'string', `${field} must be a string`)
    assert.notEqual(value.length, 0, `${field} must not be empty`)
  }
}

for (const target of Object.values(deploymentTargets)) {
  assert.equal(
    target.automationTriggerId,
    'AUTOMATION_TRIGGER',
    `${target.key} must preserve the adopted automation trigger identity`,
  )
}

for (const binding of [
  'EXECUTOR_DB',
  'EXECUTOR_BLOBS',
  'EXECUTOR_MCP_SESSION',
  'EXECUTOR_MCP_EXECUTION_OWNER',
  'BRAIN_FILES',
  'FILES',
  'HYPERDRIVE',
  'HELIX_URL',
  'HELIX_API_KEY',
  'LOADER',
  'BROWSER',
  'AI',
]) {
  assert.match(
    alchemySource,
    new RegExp(`\\b${binding}\\s*:`),
    `Alchemy must declare ${binding}`,
  )
}

assert.match(alchemySource, /HELIX_URL:\s*plainEnv\('HELIX_URL'\)/)
assert.match(
  alchemySource,
  /HELIX_API_KEY:\s*Config\.redacted\('HELIX_API_KEY'\)/,
)
assert.match(alchemySource, /BROWSER:\s*Cloudflare\.Workers\.Browser\(\)/)
assert.match(alchemySource, /AI:\s*Cloudflare\.Workers\.AI\(\)/)
assert.match(
  alchemySource,
  /authentication:\s*deployTarget\.aiGatewayAuthentication/,
)
assert.match(alchemySource, /\.bind\(deployTarget\.automationTriggerId,\s*\{/)
assert.match(
  alchemySource,
  /name:\s*'AUTOMATION_TRIGGER',\s*className:\s*'AutomationTriggerDO'/s,
)
assert.match(alchemySource, /deployed\.bind\(deployTarget\.agentDoId,\s*\{/)
assert.match(
  alchemySource,
  /const sandbox = Cloudflare\.Container\(deployTarget\.sandboxId,\s*\{/,
)
assert.match(alchemySource, /deployed\.bind\(deployTarget\.sandboxId,\s*\{/)
assert.match(
  alchemySource,
  /Cloudflare\.WorkflowResource\(deployTarget\.workflowId,\s*\{/,
)
assert.match(
  alchemySource,
  /workflowName:\s*deployTarget\.workflowName,\s*className:\s*'RunWorkflow',\s*scriptName:\s*deployTarget\.workerName/s,
)
assert.match(alchemySource, /deployed\.bind\(deployTarget\.workflowId,\s*\{/)
assert.match(alchemySource, /tailConsumers:\s*\[deployTarget\.tailWorkerName\]/)
assert.match(alchemySource, /yield\* tailConsumer/)
assert.match(
  alchemySource,
  /runWorkflow\.pipe\(\s*Effect\.provide\(Cloudflare\.Workflows\.WorkflowProvider\(\)\),\s*\)/,
)
assert.match(
  alchemySource,
  /name:\s*'RUN_WORKFLOW',\s*workflowName:\s*deployedRunWorkflow\.workflowName,\s*className:\s*'RunWorkflow'/s,
)
assert.match(
  alchemySource,
  /Cloudflare\.WorkflowResource\(\s*deployTarget\.decideAnalysisWorkflowId,/s,
)
assert.match(
  alchemySource,
  /workflowName:\s*deployTarget\.decideAnalysisWorkflowName,\s*className:\s*'DecideAnalysisWorkflow',\s*scriptName:\s*deployTarget\.workerName/s,
)
assert.match(
  alchemySource,
  /deployed\.bind\(deployTarget\.decideAnalysisWorkflowId,\s*\{/s,
)
assert.match(
  alchemySource,
  /name:\s*'DECIDE_ANALYSIS_WORKFLOW',\s*workflowName:\s*deployedDecideAnalysisWorkflow\.workflowName,\s*className:\s*'DecideAnalysisWorkflow'/s,
)
assert.match(
  alchemySource,
  /Cloudflare\.WorkflowResource\(\s*deployTarget\.githubRepoImportWorkflowId,/s,
)
assert.match(
  alchemySource,
  /workflowName:\s*deployTarget\.githubRepoImportWorkflowName,\s*className:\s*'GitHubRepoImportWorkflow',\s*scriptName:\s*deployTarget\.workerName/s,
)
assert.match(
  alchemySource,
  /deployed\.bind\(deployTarget\.githubRepoImportWorkflowId,\s*\{/s,
)
assert.match(
  alchemySource,
  /name:\s*'GITHUB_REPO_IMPORT_WORKFLOW',\s*workflowName:\s*deployedGitHubRepoImportWorkflow\.workflowName,\s*className:\s*'GitHubRepoImportWorkflow'/s,
)
assert.match(alchemySource, /name:\s*'AgentDO',\s*className:\s*'AgentDO'/s)
assert.match(alchemySource, /name:\s*'Sandbox',\s*className:\s*'Sandbox'/s)
assert.match(
  alchemySource,
  /deployed\.bind\(deployTarget\.sandboxId,[\s\S]*?containers:\s*\[\{\s*className:\s*'Sandbox'/,
)
assert.match(
  alchemySource,
  /sandbox\.Application = sandbox\.Application\.pipe\(Alchemy\.renamedFrom\('Sandbox'\)\)/,
)
assert.match(
  alchemySource,
  /optionalCredentialPairBindings\(\s*'GOOGLE_AUTH_CLIENT_ID',\s*'GOOGLE_AUTH_CLIENT_SECRET',/s,
)
assert.doesNotMatch(alchemySource, /GOOGLE_AUTH_CLIENT_SECRET:\s*plainEnv/)
assert.match(alchemySource, /BETTER_AUTH_URL:\s*Cloudflare\.Worker\.URL/)
assert.match(
  alchemySource,
  /GARDEN_INTERNAL_SECRET:\s*Config\.redacted\('GARDEN_INTERNAL_SECRET'\)/,
  'The web Worker must bind the dedicated internal-route credential',
)
for (const internalRoute of [
  'apps/web/src/routes/api/internal/capability-sync.ts',
  'apps/web/src/routes/api/internal/executor/catalog.ts',
]) {
  const source = readFileSync(resolve(root, internalRoute), 'utf8')
  assert.match(
    source,
    /isAuthorizedInternalRequest\(\s*request,\s*appEnv\.GARDEN_INTERNAL_SECRET/s,
    `${internalRoute} must authorize with the dedicated internal secret`,
  )
  assert.doesNotMatch(
    source,
    /BETTER_AUTH_SECRET/,
    `${internalRoute} must not reuse the session signing secret`,
  )
}

const discordValidationCall = alchemySource.match(
  /^validateOptionalDiscordCredentials\(process\.env\)$/m,
)
assert.ok(
  discordValidationCall,
  'alchemy.run.ts must call validateOptionalDiscordCredentials(process.env)',
)
assert.ok(
  discordValidationCall.index < alchemySource.indexOf('Cloudflare.R2.Bucket('),
  'Discord credential validation must run before any resource is declared',
)

const webSourceStart = alchemySource.indexOf(
  'export const web = Cloudflare.Website.Vite(',
)
const webSourceEnd = alchemySource.indexOf('export default Alchemy.Stack(')
assert.ok(
  webSourceStart !== -1 && webSourceEnd > webSourceStart,
  'alchemy.run.ts must declare the web Website.Vite before the Stack',
)
const webSource = alchemySource.slice(webSourceStart, webSourceEnd)

const optionalBindingNames = (helperName) =>
  [
    ...webSource.matchAll(
      new RegExp(`${helperName}\\(\\[([\\s\\S]*?)\\]\\)`, 'g'),
    ),
  ].flatMap((match) =>
    [
      ...match[1]
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .matchAll(/'([A-Z0-9_]+)'/g),
    ].map((name) => name[1]),
  )
const optionalPlainBindingNames = optionalBindingNames('optionalPlainBindings')
const optionalSecretBindingNames = optionalBindingNames(
  'optionalSecretBindings',
)
assert.equal(
  optionalPlainBindingNames.includes('DISCORD_CLIENT_ID'),
  true,
  'The web Worker must bind DISCORD_CLIENT_ID as an optional plain var',
)
assert.equal(
  optionalSecretBindingNames.includes('DISCORD_CLIENT_ID'),
  false,
  'DISCORD_CLIENT_ID must not be bound as a secret',
)
assert.equal(
  optionalSecretBindingNames.includes('GARDEN_INTERNAL_SECRET'),
  false,
  'GARDEN_INTERNAL_SECRET must be a required secret, not an optional binding',
)
for (const secret of ['DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN']) {
  assert.equal(
    optionalSecretBindingNames.includes(secret),
    true,
    `The web Worker must bind ${secret} as an optional secret`,
  )
  assert.equal(
    optionalPlainBindingNames.includes(secret),
    false,
    `${secret} must not be bound as a plain var`,
  )
}

assert.equal(
  optionalCredentialPairIsConfigured(
    {},
    'GOOGLE_AUTH_CLIENT_ID',
    'GOOGLE_AUTH_CLIENT_SECRET',
  ),
  false,
)
assert.equal(
  optionalCredentialPairIsConfigured(
    {
      GOOGLE_AUTH_CLIENT_ID: 'client-id',
      GOOGLE_AUTH_CLIENT_SECRET: 'client-secret',
    },
    'GOOGLE_AUTH_CLIENT_ID',
    'GOOGLE_AUTH_CLIENT_SECRET',
  ),
  true,
)
for (const env of [
  { GOOGLE_AUTH_CLIENT_ID: 'client-id' },
  { GOOGLE_AUTH_CLIENT_SECRET: 'client-secret' },
  {
    GOOGLE_AUTH_CLIENT_ID: '   ',
    GOOGLE_AUTH_CLIENT_SECRET: 'client-secret',
  },
  {
    GOOGLE_AUTH_CLIENT_ID: 'client-id',
    GOOGLE_AUTH_CLIENT_SECRET: '',
  },
]) {
  assert.throws(
    () =>
      optionalCredentialPairIsConfigured(
        env,
        'GOOGLE_AUTH_CLIENT_ID',
        'GOOGLE_AUTH_CLIENT_SECRET',
      ),
    /must both be non-empty when configured/,
  )
}

for (const env of [
  {},
  {
    DISCORD_CLIENT_ID: '',
    DISCORD_CLIENT_SECRET: '',
    DISCORD_BOT_TOKEN: '',
  },
  {
    DISCORD_CLIENT_ID: 'client-id',
    DISCORD_CLIENT_SECRET: 'client-secret',
    DISCORD_BOT_TOKEN: 'bot-token',
  },
]) {
  validateOptionalDiscordCredentials(env)
}
for (const env of [
  { DISCORD_CLIENT_ID: 'client-id' },
  {
    DISCORD_CLIENT_ID: 'client-id',
    DISCORD_CLIENT_SECRET: 'client-secret',
  },
  {
    DISCORD_CLIENT_ID: '',
    DISCORD_CLIENT_SECRET: '',
    DISCORD_BOT_TOKEN: 'bot-token',
  },
  {
    DISCORD_CLIENT_ID: 'client-id',
    DISCORD_CLIENT_SECRET: 'client-secret',
    DISCORD_BOT_TOKEN: '   ',
  },
  { DISCORD_CLIENT_ID: '   ' },
  {
    DISCORD_CLIENT_ID: '   ',
    DISCORD_CLIENT_SECRET: '',
    DISCORD_BOT_TOKEN: '  ',
  },
  {
    DISCORD_CLIENT_ID: '   ',
    DISCORD_CLIENT_SECRET: '   ',
    DISCORD_BOT_TOKEN: '  ',
  },
]) {
  assert.throws(
    () => validateOptionalDiscordCredentials(env),
    /partially configured/,
  )
}

for (const field of [
  'workerName',
  'tailWorkerName',
  'filesBucket',
  'databaseName',
  'executorDatabaseName',
  'executorBlobsBucket',
  'workflowName',
  'decideAnalysisWorkflowName',
  'githubRepoImportWorkflowName',
  'sandboxName',
]) {
  assert.match(
    alchemySource,
    new RegExp(`deployTarget\\.${field}`),
    `Alchemy must select ${field} from target metadata`,
  )
}

assert.equal(sandboxVersion, '0.12.4')
assert.match(alchemySource, /const SANDBOX_IMAGE = '[^']+'/)
assert.match(alchemySource, new RegExp(sandboxImage.replaceAll('.', '\\.')))
assert.doesNotMatch(alchemySource, /existingSandboxBinding/)
assert.doesNotMatch(alchemySource, /process\.env\.WORKERS_CI\s*\?/)
assert.match(alchemySource, /optionalSecretBindings\(\['EXA_API_KEY'\]\)/)
assert.match(alchemySource, /image:\s*SANDBOX_IMAGE/)
assert.match(alchemySource, /SANDBOX_TRANSPORT[^\n]+rpc/)
assert.match(
  alchemySource,
  /forceDestroy:\s*deployTarget\.emptyBucketsOnDestroy/,
)
assert.match(
  alchemySource,
  /!url\.hostname\s*\|\|\s*!url\.username\s*\|\|\s*!url\.password\s*\|\|\s*!database/,
)
assert.match(alchemySource, /deploymentTargetFromEnv\(\)/)
assert.equal(webPackageJson.devDependencies['@posthog/cli'], '0.8.4')
assert.equal(packageJson.pnpm.overrides['@posthog/cli'], '0.8.4')
assert.equal(webPackageJson.dependencies['@cloudflare/codemode'], 'catalog:')
assert.match(
  viteSource,
  /import codemode from ['"]@cloudflare\/codemode\/vite['"]/,
)
assert.match(viteSource, /\bcodemode\(\),/)
assert.match(viteSource, /WORKERS_CI_COMMIT_SHA/)
assert.match(viteSource, /batchSize:\s*100/)
assert.match(viteSource, /deleteAfterUpload:\s*true/)
assert.equal(
  packageJson.scripts.deploy,
  'pnpm typecheck && pnpm run deploy:migrate && pnpm run deploy:alchemy',
)
assert.equal(
  packageJson.scripts['deploy:migrate'],
  'pnpm --filter @garden/db db:migrate',
)
// CI must gate migrations through the production runner. The db tests apply
// migrations with drizzle-orm's migrator, so only this step proves a migration
// survives drizzle-kit before it reaches the `main` deploy.
assert.match(ciWorkflowSource, /^\s+run: pnpm --filter @garden\/db db:check$/m)
assert.match(ciWorkflowSource, /^\s+run: pnpm run deploy:migrate$/m)
assert.match(
  packageJson.scripts['deploy:alchemy'],
  /GARDEN_DEPLOY_TARGET=staging.*alchemy deploy --stage production --yes/,
)
assert.doesNotMatch(packageJson.scripts['deploy:alchemy'], /--adopt/)
assert.doesNotMatch(packageJson.scripts['deploy:alchemy'], /ALCHEMY_STAGE/)
assert.equal(
  packageJson.scripts['deploy:preview'],
  'pnpm typecheck && node scripts/deploy-preview.mjs',
)
const previewDeploySource = readFileSync(
  resolve(root, 'scripts/deploy-preview.mjs'),
  'utf8',
)
assert.match(
  previewDeploySource,
  /databaseEnvForTarget\(deploymentTargets\.preview\)/,
  'preview deploys must validate the target database binding',
)
assert.match(previewDeploySource, /'deploy:migrate'/)
assert.match(previewDeploySource, /'deploy:preview:alchemy'/)
// The separation check must see the same .env values migrations will, and
// Alchemy must get the original env: the mapped one sets DATABASE_URL equal to
// PREVIEW_DATABASE_URL, which its own guard rejects.
assert.match(
  previewDeploySource,
  /loadEnvFile\(rootEnvPath\)[\s\S]*databaseEnvForTarget\(deploymentTargets\.preview\)/,
  'preview deploy must load the root .env before checking database separation',
)
assert.match(
  previewDeploySource,
  /run\('deploy:migrate',\s*migrationEnv\)/,
  'migrations must run with DATABASE_URL mapped from PREVIEW_DATABASE_URL',
)
assert.match(
  previewDeploySource,
  /run\('deploy:preview:alchemy',\s*deployEnv\)/,
  'Alchemy must receive the original environment, not the mapped one',
)
assert.match(
  alchemySource,
  /databaseEnvForTarget\(deployTarget,\s*process\.env\)/,
  'Alchemy must reject a preview database that shares another target server',
)
assert.match(
  packageJson.scripts['deploy:preview:alchemy'],
  /GARDEN_DEPLOY_TARGET=preview.*alchemy deploy --stage preview --yes/,
)
assert.doesNotMatch(packageJson.scripts['deploy:preview:alchemy'], /--adopt/)
assert.doesNotMatch(
  packageJson.scripts['deploy:preview:alchemy'],
  /ALCHEMY_STAGE/,
)
assert.match(
  packageJson.scripts['destroy:preview'],
  /GARDEN_DEPLOY_TARGET=preview.*alchemy destroy --stage preview --yes/,
)
assert.doesNotMatch(packageJson.scripts['destroy:preview'], /--adopt/)
assert.doesNotMatch(packageJson.scripts['destroy:preview'], /ALCHEMY_STAGE/)

// A branch typo must never deploy staging or silently turn preview automatic.
assert.equal(deploymentTargetFromBranch('main'), deploymentTargets.staging)
assert.equal(deploymentTargetFromBranch('dev'), deploymentTargets.dev)
for (const branch of ['', 'staging', 'preview', 'feature/example']) {
  assert.throws(
    () => deploymentTargetFromBranch(branch),
    /Automatic deploys require/,
  )
}
assert.throws(
  () => deploymentTargetFromEnv('production'),
  /Set GARDEN_DEPLOY_TARGET/,
)
assert.equal(deploymentTargets.staging.stackName, 'garden-production')
assert.equal(deploymentTargets.staging.stage, 'production')
assert.equal(deploymentTargets.dev.workerName, 'garden-dev')
assert.equal(deploymentTargets.dev.emptyBucketsOnDestroy, false)
assert.equal(deploymentTargets.preview.branch, null)
assert.equal(packageJson.scripts['deploy:ci'], 'node scripts/deploy-ci.mjs')
assert.equal(
  packageJson.scripts['deploy:dev'],
  'pnpm typecheck && node scripts/deploy-dev.mjs',
)
// Dev migrates its own Neon branch and must never fall back to the shared URL.
assert.equal(deploymentTargets.dev.databaseUrlEnv, 'DEV_DATABASE_URL')
assert.equal(deploymentTargets.staging.databaseUrlEnv, 'DATABASE_URL')
assert.equal(
  databaseEnvForTarget(deploymentTargets.dev, {
    DATABASE_URL: 'postgres://shared',
    DEV_DATABASE_URL: 'postgres://dev',
  }).DATABASE_URL,
  'postgres://dev',
)
assert.throws(
  () =>
    databaseEnvForTarget(deploymentTargets.dev, {
      DATABASE_URL: 'postgres://shared',
    }),
  /DEV_DATABASE_URL must be set to deploy garden-dev/,
)
assert.match(
  packageJson.scripts['deploy:dev:alchemy'],
  /GARDEN_DEPLOY_TARGET=dev.*alchemy deploy --stage dev --yes/,
)

// Preview owns a disposable database. The deploy helpers refuse a missing
// PREVIEW_DATABASE_URL and a server shared with staging, dev, or eval.
assert.equal(
  databaseEnvForTarget(deploymentTargets.preview, {
    DATABASE_URL: 'postgres://shared/db',
    PREVIEW_DATABASE_URL: 'postgres://preview/db',
  }).DATABASE_URL,
  'postgres://preview/db',
)
assert.throws(
  () => databaseEnvForTarget(deploymentTargets.preview, {}),
  /PREVIEW_DATABASE_URL must be set to deploy garden-preview/,
)
for (const sharedEnv of [
  'DATABASE_URL',
  'DEV_DATABASE_URL',
  'EVAL_DATABASE_URL',
]) {
  assert.throws(
    () =>
      databaseEnvForTarget(deploymentTargets.preview, {
        [sharedEnv]: 'postgres://shared.example/db',
        PREVIEW_DATABASE_URL: 'postgres://SHARED.example:5432/other',
      }),
    new RegExp(
      `PREVIEW_DATABASE_URL must not share a Postgres server with ${sharedEnv}`,
    ),
  )
}
assert.throws(
  () =>
    databaseEnvForTarget(deploymentTargets.preview, {
      PREVIEW_DATABASE_URL: 'https://not-postgres.example/db',
    }),
  /PREVIEW_DATABASE_URL must be a postgres connection string/,
)
for (const query of ['host=shared.example', 'port=5432']) {
  assert.throws(
    () =>
      databaseEnvForTarget(deploymentTargets.preview, {
        DATABASE_URL: 'postgres://shared.example/db',
        PREVIEW_DATABASE_URL: `postgres://preview.example/db?${query}`,
      }),
    /PREVIEW_DATABASE_URL must be a postgres connection string/,
  )
}
assert.throws(
  () =>
    databaseEnvForTarget(deploymentTargets.preview, {
      DATABASE_URL: 'postgres://shared.example/db',
      PREVIEW_DATABASE_URL: 'postgres://%73hared.example/preview',
    }),
  /PREVIEW_DATABASE_URL must not share a Postgres server with DATABASE_URL/,
)

// Neon serves one branch at a direct and a pooled hostname. Both reach the
// same database, so a preview URL on either endpoint must be refused when
// another target's URL names the other endpoint — in both directions.
for (const [previewHost, evalHost] of [
  [deploymentTargets.eval.neonHosts[1], deploymentTargets.eval.neonHosts[0]],
  [deploymentTargets.eval.neonHosts[0], deploymentTargets.eval.neonHosts[1]],
]) {
  assert.throws(
    () =>
      databaseEnvForTarget(deploymentTargets.preview, {
        EVAL_DATABASE_URL: `postgres://u:p@${evalHost}/garden-eval`,
        PREVIEW_DATABASE_URL: `postgres://u:p@${previewHost}/preview`,
      }),
    /PREVIEW_DATABASE_URL must not share a Postgres server with EVAL_DATABASE_URL/,
  )
}
// Distinct Neon endpoints stay distinct.
assert.equal(
  databaseEnvForTarget(deploymentTargets.preview, {
    EVAL_DATABASE_URL:
      'postgres://u:p@ep-billowing-mode-abiagx2w.eu-west-2.aws.neon.tech/garden-eval',
    PREVIEW_DATABASE_URL:
      'postgres://u:p@ep-other-branch-abc123.eu-west-2.aws.neon.tech/preview',
  }).DATABASE_URL,
  'postgres://u:p@ep-other-branch-abc123.eu-west-2.aws.neon.tech/preview',
)

// GitHub App setup no longer skips the session/user check in development or
// preview. Deployed preview sets ENVIRONMENT=development, so ENVIRONMENT must
// not relax authentication anywhere on that callback.
const githubSetupSource = readFileSync(
  resolve(root, 'apps/web/src/routes/api/github/setup.ts'),
  'utf8',
)
assert.match(
  githubSetupSource,
  /const session = await requireSession\(appContext\)\s+if \(!session\) return unauthorized\(\)\s+if \(session\.user\.id !== userId\) return unauthorized\(\)/,
)
assert.doesNotMatch(githubSetupSource, /if \(!isDevelopmentEnv\(\)\)/)
assert.match(alchemySource, /Alchemy.Stack\(\s*deployTarget.stackName/)

// Hyperdrive caches read queries by default (alchemy Cloudflare/Hyperdrive/
// Connection.ts: maxAge 60s, staleWhileRevalidate 15s) and writes do not
// invalidate it. Garden reads its own writes (cancel a run, then read the
// issue and its active run), so cached reads served cancelled runs as live.
assert.match(
  alchemySource,
  /Cloudflare\.Hyperdrive\.Connection\([^)]*caching:\s*\{\s*disabled:\s*true\s*\}/s,
  'Hyperdrive query caching must be disabled for read-after-write correctness',
)

// The eval target (docs/specs/eval-copy.md, part 7). Eval owns its database,
// Helix stack and Worker, and Workers Builds must never deploy it.
const evalTarget = deploymentTargets.eval
assert.equal(evalTarget.databaseUrlEnv, 'EVAL_DATABASE_URL')
assert.equal(evalTarget.branch, null)
for (const branch of ['main', 'dev']) {
  assert.notEqual(deploymentTargetFromBranch(branch).key, 'eval')
}
assert.throws(() => deploymentTargetFromBranch('eval'))
assert.equal(
  packageJson.scripts['deploy:eval:alchemy'],
  'GARDEN_DEPLOY_TARGET=eval ALCHEMY_TELEMETRY_DISABLED=1 alchemy deploy --stage eval --yes',
)
assert.equal(
  packageJson.scripts['deploy:eval'],
  'pnpm typecheck && node scripts/deploy-eval.mjs',
)
assert.throws(
  () => databaseEnvForTarget(evalTarget, {}),
  /EVAL_DATABASE_URL must be set/,
)
assert.throws(
  () => helixEnvForTarget(evalTarget, {}),
  /EVAL_HELIX_URL and EVAL_HELIX_API_KEY must be set/,
)
// Eval pins its Helix host by hash, not by a denylist of other hosts.
assert.match(evalTarget.helixHostSha256, /^[0-9a-f]{64}$/)
assert.ok(
  !Object.hasOwn(deployTargetsModule, 'SHARED_HELIX_HOST'),
  'the shared-host denylist must stay removed',
)
assert.throws(
  () =>
    helixEnvForTarget(evalTarget, {
      EVAL_HELIX_URL: 'https://helix.example.test',
      EVAL_HELIX_API_KEY: 'x',
    }),
  /^Error: EVAL_HELIX_URL host is not the pinned eval Helix$/,
)
for (const target of ['staging', 'dev', 'preview']) {
  const env = { HELIX_URL: 'https://helix.example.test' }
  assert.equal(helixEnvForTarget(deploymentTargets[target], env), env)
}
assert.deepEqual(evalTarget.neonHosts, [
  'ep-billowing-mode-abiagx2w.eu-west-2.aws.neon.tech',
  'ep-billowing-mode-abiagx2w-pooler.eu-west-2.aws.neon.tech',
])
assert.equal(evalTarget.neonDatabaseName, 'garden-eval')

const evalWorkflowSource = readFileSync(
  resolve(root, '.github/workflows/evals.yml'),
  'utf8',
)
assert.doesNotMatch(evalWorkflowSource, /\bpull_request(_target)?\s*:/)
assert.doesNotMatch(evalWorkflowSource, /^\s*-?\s*pull_request(_target)?\s*$/m)
assert.match(evalWorkflowSource, /environment:\s*eval\b/)
assert.match(evalWorkflowSource, /group:\s*eval\b/)
assert.match(evalWorkflowSource, /cron:\s*'0 2 \* \* \*'/)
assert.match(evalWorkflowSource, /run:\s*pnpm eval:nightly\b/)
assert.match(evalWorkflowSource, /actions\/upload-artifact@/)
assert.doesNotMatch(evalWorkflowSource, /VITE_PUBLIC_POSTHOG_/)
assert.match(
  evalWorkflowSource,
  /github\.repository == 'Flow-Research\/garden'/,
)

assert.deepEqual(
  brainSyncCronProblems({
    targets: deploymentTargets,
    alchemySource,
    serverSource: readFileSync(resolve(root, 'apps/web/src/server.ts'), 'utf8'),
    registeredCrons: deployTargetsModule.brainSyncCrons,
  }),
  [],
)
assert.equal(deploymentTargets.staging.brainSyncCron, '* * * * *')
assert.equal(deploymentTargets.dev.brainSyncCron, '* * * * *')
assert.equal(deploymentTargets.staging.brainSyncTickSeconds, 2)
assert.equal(deploymentTargets.dev.brainSyncTickSeconds, 2)

console.log(
  'deploy config passed: garden-staging, garden-dev, garden-preview, and garden-eval are isolated Alchemy targets',
)
