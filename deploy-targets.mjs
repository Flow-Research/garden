import { createHash } from 'node:crypto'

/**
 * Alchemy deployment metadata. Remote targets share one application shape while
 * keeping every Cloudflare resource independently named and destructible.
 */
export const deploymentTargets = {
  staging: {
    key: 'staging',
    // Brain sync cadence (docs/concepts/features/brain-sync.md). The ticker
    // drains 2 seconds after each drain ends: 2 seconds of waiting plus about
    // 3 seconds for one write meets the 5-second goal in issue #560. The
    // every-minute cron re-arms the ticker and drains as a backstop. Both keep
    // the Neon compute awake.
    brainSyncCron: '* * * * *',
    brainSyncTickSeconds: 2,
    branch: 'main',
    // Alchemy v2 already owns staging under this stack/stage pair. Renaming
    // the product target must not create a second owner for existing resources.
    stackName: 'garden-production',
    stage: 'production',
    workerId: 'web',
    workerName: 'garden-staging',
    tailWorkerId: 'tail',
    tailWorkerName: 'garden-staging-tail',
    filesId: 'files',
    filesBucket: 'garden-files-staging',
    brainFilesId: 'brain-files',
    brainFilesBucket: 'org-brain',
    databaseId: 'database',
    databaseName: 'garden-database-staging',
    databaseUrlEnv: 'DATABASE_URL',
    executorDatabaseId: 'executor-connectors-db',
    // Cloudflare storage resource names are immutable deployment identifiers;
    // keep the adopted names while the application-facing bindings use Executor.
    executorDatabaseName: 'harnessy-connectors',
    executorBlobsId: 'executor-blobs',
    executorBlobsBucket: 'harnessy-connectors-blobs',
    agentDoId: 'agent-do',
    workspaceRealtimeId: 'workspace-realtime',
    // The v1 Worker tag stored the runtime binding name `AUTOMATION_TRIGGER`
    // as the class for logical ID `automation-trigger`. Use the binding name as
    // the v2 logical ID so adoption matches the observed `AutomationTriggerDO`
    // class instead of asking Cloudflare to rename a non-existent class.
    automationTriggerId: 'AUTOMATION_TRIGGER',
    workflowId: 'run-workflow',
    workflowName: 'garden-run-workflow-staging',
    decideAnalysisWorkflowId: 'decide-analysis-workflow',
    decideAnalysisWorkflowName: 'garden-decide-analysis-workflow-staging',
    githubRepoImportWorkflowId: 'github-repo-import-workflow',
    githubRepoImportWorkflowName: 'garden-github-repo-import-workflow-staging',
    calendarSyncWorkflowId: 'calendar-sync-workflow',
    calendarSyncWorkflowName: 'garden-calendar-sync-workflow-staging',
    sandboxId: 'sandbox',
    sandboxName: 'garden-web-sandbox-staging',
    aiGatewayId: 'garden-staging',
    // These gateways predate Cloudflare's authentication rule. Turning auth
    // on cannot be undone; HTTP callers would then need a cf-aig-authorization
    // token, while AI binding calls are pre-authenticated.
    aiGatewayAuthentication: false,
    environment: 'production',
    emptyBucketsOnDestroy: false,
  },
  dev: {
    key: 'dev',
    // Same cadence as staging, so dev shows what users get.
    brainSyncCron: '* * * * *',
    brainSyncTickSeconds: 2,
    branch: 'dev',
    stackName: 'garden-dev',
    stage: 'dev',
    workerId: 'web-dev',
    workerName: 'garden-dev',
    tailWorkerId: 'tail-dev',
    tailWorkerName: 'garden-dev-tail',
    filesId: 'files-dev',
    filesBucket: 'garden-files-dev',
    brainFilesId: 'brain-files-dev',
    brainFilesBucket: 'org-brain-dev',
    databaseId: 'database-dev',
    databaseName: 'garden-database-dev',
    // Dev owns a separate Neon branch so dev deploys can migrate it without
    // touching staging data. scripts/deploy-dev.mjs requires this variable.
    databaseUrlEnv: 'DEV_DATABASE_URL',
    executorDatabaseId: 'executor-connectors-db-dev',
    executorDatabaseName: 'harnessy-connectors-dev',
    executorBlobsId: 'executor-blobs-dev',
    executorBlobsBucket: 'harnessy-connectors-blobs-dev',
    agentDoId: 'agent-do-dev',
    workspaceRealtimeId: 'workspace-realtime-dev',
    // Match the runtime binding name for newly provisioned Durable Objects.
    automationTriggerId: 'AUTOMATION_TRIGGER',
    workflowId: 'run-workflow-dev',
    workflowName: 'garden-run-workflow-dev',
    decideAnalysisWorkflowId: 'decide-analysis-workflow-dev',
    decideAnalysisWorkflowName: 'garden-decide-analysis-workflow-dev',
    githubRepoImportWorkflowId: 'github-repo-import-workflow-dev',
    githubRepoImportWorkflowName: 'garden-github-repo-import-workflow-dev',
    calendarSyncWorkflowId: 'calendar-sync-workflow-dev',
    calendarSyncWorkflowName: 'garden-calendar-sync-workflow-dev',
    sandboxId: 'sandbox-dev',
    sandboxName: 'garden-web-sandbox-dev',
    aiGatewayId: 'garden-dev',
    // These gateways predate Cloudflare's authentication rule. Turning auth
    // on cannot be undone; HTTP callers would then need a cf-aig-authorization
    // token, while AI binding calls are pre-authenticated.
    aiGatewayAuthentication: false,
    environment: 'development',
    emptyBucketsOnDestroy: false,
  },
  preview: {
    key: 'preview',
    // Preview is a disposable test target, so Brain sync stays off there.
    brainSyncCron: null,
    brainSyncTickSeconds: null,
    branch: null,
    stackName: 'garden-preview',
    stage: 'preview',
    workerId: 'web-preview',
    workerName: 'garden-preview',
    tailWorkerId: 'tail-preview',
    tailWorkerName: 'garden-preview-tail',
    filesId: 'files-preview',
    filesBucket: 'garden-files-preview',
    brainFilesId: 'brain-files-preview',
    brainFilesBucket: 'org-brain-preview',
    databaseId: 'database-preview',
    databaseName: 'garden-database-preview',
    // Preview has its own disposable Postgres database and credentials;
    // databaseEnvForTarget refuses a URL that shares another target's server.
    databaseUrlEnv: 'PREVIEW_DATABASE_URL',
    executorDatabaseId: 'executor-connectors-db-preview',
    executorDatabaseName: 'harnessy-connectors-preview',
    executorBlobsId: 'executor-blobs-preview',
    executorBlobsBucket: 'harnessy-connectors-blobs-preview',
    agentDoId: 'agent-do-preview',
    workspaceRealtimeId: 'workspace-realtime-preview',
    // The first v2 preview adoption registered this binding under its runtime
    // name. Keep that state identity to avoid a Durable Object class migration.
    automationTriggerId: 'AUTOMATION_TRIGGER',
    workflowId: 'run-workflow-preview',
    workflowName: 'garden-run-workflow-preview',
    decideAnalysisWorkflowId: 'decide-analysis-workflow-preview',
    decideAnalysisWorkflowName: 'garden-decide-analysis-workflow-preview',
    githubRepoImportWorkflowId: 'github-repo-import-workflow-preview',
    githubRepoImportWorkflowName: 'garden-github-repo-import-workflow-preview',
    calendarSyncWorkflowId: 'calendar-sync-workflow-preview',
    calendarSyncWorkflowName: 'garden-calendar-sync-workflow-preview',
    sandboxId: 'sandbox-preview',
    sandboxName: 'garden-web-sandbox-preview',
    aiGatewayId: 'garden-preview',
    // These gateways predate Cloudflare's authentication rule. Turning auth
    // on cannot be undone; HTTP callers would then need a cf-aig-authorization
    // token, while AI binding calls are pre-authenticated.
    aiGatewayAuthentication: false,
    environment: 'development',
    emptyBucketsOnDestroy: true,
  },
  eval: {
    key: 'eval',
    // The eval runner drains once through the eval-only drain route.
    brainSyncCron: null,
    brainSyncTickSeconds: null,
    // Workers Builds never deploys eval. GitHub Actions runs deploy:eval at the
    // start of each eval run (docs/specs/eval-copy.md, decision 1).
    branch: null,
    stackName: 'garden-eval',
    stage: 'eval',
    workerId: 'web-eval',
    workerName: 'garden-eval',
    tailWorkerId: 'tail-eval',
    tailWorkerName: 'garden-eval-tail',
    filesId: 'files-eval',
    filesBucket: 'garden-files-eval',
    brainFilesId: 'brain-files-eval',
    brainFilesBucket: 'org-brain-eval',
    databaseId: 'database-eval',
    databaseName: 'garden-database-eval',
    databaseUrlEnv: 'EVAL_DATABASE_URL',
    executorDatabaseId: 'executor-connectors-db-eval',
    executorDatabaseName: 'harnessy-connectors-eval',
    executorBlobsId: 'executor-blobs-eval',
    executorBlobsBucket: 'harnessy-connectors-blobs-eval',
    agentDoId: 'agent-do-eval',
    workspaceRealtimeId: 'workspace-realtime-eval',
    automationTriggerId: 'AUTOMATION_TRIGGER',
    workflowId: 'run-workflow-eval',
    workflowName: 'garden-run-workflow-eval',
    decideAnalysisWorkflowId: 'decide-analysis-workflow-eval',
    decideAnalysisWorkflowName: 'garden-decide-analysis-workflow-eval',
    githubRepoImportWorkflowId: 'github-repo-import-workflow-eval',
    githubRepoImportWorkflowName: 'garden-github-repo-import-workflow-eval',
    calendarSyncWorkflowId: 'calendar-sync-workflow-eval',
    calendarSyncWorkflowName: 'garden-calendar-sync-workflow-eval',
    sandboxId: 'sandbox-eval',
    sandboxName: 'garden-web-sandbox-eval',
    aiGatewayId: 'garden-eval',
    // Cloudflare rejects new gateways without authentication (error 7001).
    aiGatewayAuthentication: true,
    environment: 'development',
    // Eval data is rebuilt before every trial, so nothing in these buckets
    // needs to outlive the stack.
    emptyBucketsOnDestroy: true,
    // Eval has its own Helix stack. The deploy script maps these onto the
    // shared HELIX_URL/HELIX_API_KEY names that alchemy.run.ts reads.
    helixUrlEnv: 'EVAL_HELIX_URL',
    helixApiKeyEnv: 'EVAL_HELIX_API_KEY',
    // SHA-256 of the eval Helix hostname (lowercase, no trailing dot). The
    // host is kept out of this public repo because it names a server that
    // also runs production; the hash pins it without revealing it.
    helixHostSha256:
      '23f33a782133a7a36a4b39bc6252eb4f1bb36cb166e00d53fba25cf50dd6f3f5',
    // The eval database's identity. Not secret: host names and a database
    // name grant no access. Recreating the Neon branch changes the endpoint,
    // and these values must change in the same PR.
    neonEndpointId: 'ep-billowing-mode-abiagx2w',
    neonHosts: [
      'ep-billowing-mode-abiagx2w.eu-west-2.aws.neon.tech',
      'ep-billowing-mode-abiagx2w-pooler.eu-west-2.aws.neon.tech',
    ],
    neonDatabaseName: 'garden-eval',
  },
}

/**
 * Every distinct Brain sync drain cron. The Worker registers the drain job
 * under each, so a target's cron always has a job.
 */
export const brainSyncCrons = [
  ...new Set(
    Object.values(deploymentTargets)
      .map((target) => target.brainSyncCron)
      .filter((cron) => cron !== null),
  ),
]

export function deploymentTargetFromEnv(
  value = process.env.GARDEN_DEPLOY_TARGET,
) {
  if (value && Object.hasOwn(deploymentTargets, value)) {
    return deploymentTargets[value]
  }
  throw new Error(
    `Set GARDEN_DEPLOY_TARGET to one of: ${Object.keys(deploymentTargets).join(', ')}`,
  )
}

/**
 * Workers Builds supplies WORKERS_CI_BRANCH for push and manual builds. Only
 * main and dev select persistent targets; all other branches must use the
 * explicit preview command. See Cloudflare Workers Builds configuration docs.
 */
export function deploymentTargetFromBranch(
  branch = process.env.WORKERS_CI_BRANCH,
) {
  const target = Object.values(deploymentTargets).find(
    (target) => target.branch !== null && target.branch === branch,
  )
  if (target) return target
  throw new Error('Automatic deploys require WORKERS_CI_BRANCH=main or dev')
}

const OTHER_DATABASE_URL_ENVS = [
  'DATABASE_URL',
  'DEV_DATABASE_URL',
  'EVAL_DATABASE_URL',
]

const NEON_HOST_SUFFIX = '.neon.tech'

/**
 * Reduces a Postgres connection string to its server identity (lowercased host
 * and effective port). Two URLs with the same server identity can reach the
 * same database server even when their paths or query parameters differ.
 *
 * Neon serves one branch at two hostnames — the direct endpoint
 * (`ep-x.region.aws.neon.tech`) and its pooled twin
 * (`ep-x-pooler.region.aws.neon.tech`) — and both reach the same database, so
 * Neon hosts collapse to the branch endpoint. Hosts pinned in a target's
 * `neonHosts` map to that target's `neonEndpointId` for the same reason.
 */
function postgresServerIdentity(url) {
  if (!URL.canParse(url)) return null
  const parsed = new URL(url)
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return null
  }
  if (!parsed.hostname) return null
  if (
    [...parsed.searchParams.keys()].some((key) =>
      ['host', 'port'].includes(key.toLowerCase()),
    )
  ) {
    return null
  }
  if (/%(?![0-9a-f]{2})/i.test(parsed.hostname)) return null
  const host = parsed.hostname
    .replace(/%([0-9a-f]{2})/gi, (_, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .toLowerCase()
    .replace(/\.$/, '')
  for (const target of Object.values(deploymentTargets)) {
    if (
      target.neonEndpointId &&
      target.neonHosts?.some((pinned) => pinned.toLowerCase() === host)
    ) {
      return `neon:${target.neonEndpointId}`
    }
  }
  if (host.endsWith(NEON_HOST_SUFFIX)) {
    const [endpoint, ...rest] = host.split('.')
    const branch = endpoint.endsWith('-pooler')
      ? endpoint.slice(0, -'-pooler'.length)
      : endpoint
    return `neon:${branch}.${rest.join('.')}`
  }
  return `${host}:${parsed.port || '5432'}`
}

/**
 * Returns the deploy-process environment for a target's Postgres database.
 * Before: every target read the shared DATABASE_URL, so dev and preview
 * deploys could not run migrations without touching staging data. After: the
 * target's databaseUrlEnv is required and copied into DATABASE_URL, which
 * drizzle-kit, the Hyperdrive origin, and the Worker secret all read. A
 * missing value throws instead of falling back to a shared database. Preview
 * additionally refuses a URL that shares a Postgres server with staging, dev,
 * or eval, so a preview deploy cannot read or migrate another target's data.
 */
export function databaseEnvForTarget(target, env = process.env) {
  const url = env[target.databaseUrlEnv]
  if (!url) {
    throw new Error(
      `${target.databaseUrlEnv} must be set to deploy ${target.workerName}`,
    )
  }
  if (target.key === 'preview') {
    const previewServer = postgresServerIdentity(url)
    if (!previewServer) {
      throw new Error(
        `${target.databaseUrlEnv} must be a postgres connection string to deploy ${target.workerName}`,
      )
    }
    for (const otherEnv of OTHER_DATABASE_URL_ENVS) {
      const otherUrl = env[otherEnv]
      if (!otherUrl) continue
      if (postgresServerIdentity(otherUrl) === previewServer) {
        throw new Error(
          `${target.databaseUrlEnv} must not share a Postgres server with ${otherEnv} to deploy ${target.workerName}`,
        )
      }
    }
  }
  return { ...env, DATABASE_URL: url }
}

/**
 * Checks a Helix gateway URL against a pinned host hash. Accepts only an
 * https origin (no credentials, path, query or fragment; port empty or 443)
 * whose lowercased hostname, without trailing dots, hashes to
 * expectedHostSha256. Returns the failed rule's message, or null when the
 * URL passes. Messages never include the URL.
 */
export function helixUrlRefusal(url, expectedHostSha256) {
  if (!URL.canParse(url)) return 'must be a valid URL'
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') return 'must use https'
  if (parsed.username || parsed.password) return 'must not carry credentials'
  if (parsed.port !== '' && parsed.port !== '443') return 'must use port 443'
  if (parsed.pathname !== '/') return 'must not have a path'
  if (parsed.search) return 'must not have a query'
  if (parsed.hash) return 'must not have a fragment'
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  const hash = createHash('sha256').update(host).digest('hex')
  if (hash !== expectedHostSha256) return 'host is not the pinned eval Helix'
  return null
}

/**
 * Returns the deploy-process environment for a target's own Helix stack.
 * Only eval declares helixUrlEnv; other targets keep the HELIX_URL and
 * HELIX_API_KEY their Workers Builds trigger provides. For eval, both values
 * are required, the URL must pass helixUrlRefusal against helixHostSha256,
 * and the values are copied onto the HELIX_URL/HELIX_API_KEY names that
 * alchemy.run.ts reads.
 */
export function helixEnvForTarget(target, env = process.env) {
  if (!target.helixUrlEnv) return env
  const url = env[target.helixUrlEnv]
  const apiKey = env[target.helixApiKeyEnv]
  if (!url || !apiKey) {
    throw new Error(
      `${target.helixUrlEnv} and ${target.helixApiKeyEnv} must be set to deploy ${target.workerName}`,
    )
  }
  const refusal = helixUrlRefusal(url, target.helixHostSha256)
  if (refusal) throw new Error(`${target.helixUrlEnv} ${refusal}`)
  return { ...env, HELIX_URL: url, HELIX_API_KEY: apiKey }
}

/** Workspace slugs reserved for isolated evaluation trials. */
export const EVAL_WORKSPACE_SLUG = 'garden-eval'
export const EVAL_WORKSPACE_SLUG_PREFIX = EVAL_WORKSPACE_SLUG + '-'

export function isEvalWorkspaceSlug(slug) {
  return (
    slug === EVAL_WORKSPACE_SLUG || slug.startsWith(EVAL_WORKSPACE_SLUG_PREFIX)
  )
}
