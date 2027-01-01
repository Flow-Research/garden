/**
 * Garden deployment program for Alchemy v2.
 *
 * Previously this was an Alchemy v1 async/await program (`await Worker(...)`,
 * `alchemy.secret.env`, TanStackStart resource). Alchemy 0.93.x is superseded by
 * the v2 line (2.0.0-beta.x), whose Effect-native resource model replaces the
 * v1 binding helpers that no longer exist. This file declares the same physical
 * Cloudflare resources with pinned names so `alchemy deploy --adopt` takes over
 * the existing infrastructure without recreating anything.
 *
 * References: https://alchemy.run/migrating-from-v1 and the installed
 * node_modules/alchemy/lib/*.d.ts type surface (docs lag the beta).
 */
import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { fileURLToPath } from 'node:url'
import * as Alchemy from 'alchemy'
import * as Cloudflare from 'alchemy/Cloudflare'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Output from 'alchemy/Output'
import * as Redacted from 'effect/Redacted'
import {
  optionalCredentialPairIsConfigured,
  validateOptionalDiscordCredentials,
} from './deploy-env.mjs'
import { deploymentTargetFromEnv } from './deploy-targets.mjs'

const rootEnvPath = fileURLToPath(new URL('./.env', import.meta.url))
if (existsSync(rootEnvPath)) loadEnvFile(rootEnvPath)

/**
 * Workers Builds can expose Wrangler-compatible `CF_*` authentication values.
 * Alchemy v2 reads `CLOUDFLARE_*`, so normalize the aliases before creating
 * the Cloudflare provider layer.
 */
if (!process.env.CLOUDFLARE_API_TOKEN && process.env.CF_API_TOKEN) {
  process.env.CLOUDFLARE_API_TOKEN = process.env.CF_API_TOKEN
}
if (!process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CF_ACCOUNT_ID) {
  process.env.CLOUDFLARE_ACCOUNT_ID = process.env.CF_ACCOUNT_ID
}

const deployTarget = deploymentTargetFromEnv()
validateOptionalDiscordCredentials(process.env)
const SANDBOX_IMAGE = 'docker.io/cloudflare/sandbox:0.12.4-python'

const files = Cloudflare.R2.Bucket(deployTarget.filesId, {
  name: deployTarget.filesBucket,
  // Persistent staging/dev buckets must not be emptied during teardown.
  forceDestroy: deployTarget.emptyBucketsOnDestroy,
})
const brainFiles = Cloudflare.R2.Bucket(deployTarget.brainFilesId, {
  name: deployTarget.brainFilesBucket,
  forceDestroy: deployTarget.emptyBucketsOnDestroy,
})

const executorBlobs = Cloudflare.R2.Bucket(deployTarget.executorBlobsId, {
  name: deployTarget.executorBlobsBucket,
  forceDestroy: deployTarget.emptyBucketsOnDestroy,
})

const database = Cloudflare.Hyperdrive.Connection(deployTarget.databaseId, {
  name: deployTarget.databaseName,
  // Hyperdrive caches reads for 60s by default, and writes do not invalidate
  // the cache. With it on, a cancelled run still showed as the issue's live
  // active run after the cancel returned 200.
  caching: { disabled: true },
  origin: postgresOriginFromEnv(deployTarget.databaseUrlEnv),
})

const executorDatabase = Cloudflare.D1.Database(
  deployTarget.executorDatabaseId,
  {
    name: deployTarget.executorDatabaseName,
  },
)

/**
 * Keeps the existing account-global Workflow name during v2 adoption.
 * The async Worker `env` helper derives a hashed physical name from the Worker
 * and class names, which created a second preview Workflow. Declare the
 * resource directly so both targets retain their v1 Workflow identity.
 * See the installed `Cloudflare/Workflows/Workflow.ts` provider source.
 */
const runWorkflow = Cloudflare.WorkflowResource(deployTarget.workflowId, {
  workflowName: deployTarget.workflowName,
  className: 'RunWorkflow',
  scriptName: deployTarget.workerName,
})

const decideAnalysisWorkflow = Cloudflare.WorkflowResource(
  deployTarget.decideAnalysisWorkflowId,
  {
    workflowName: deployTarget.decideAnalysisWorkflowName,
    className: 'DecideAnalysisWorkflow',
    scriptName: deployTarget.workerName,
  },
)

// Preview shares staging Postgres but has its own Executor credentials, so a
// Calendar sync there would overwrite staging's connections and sync cursor.
const calendarSyncEnabled = deployTarget.key !== 'preview'

const calendarSyncWorkflow = Cloudflare.WorkflowResource(
  deployTarget.calendarSyncWorkflowId,
  {
    workflowName: deployTarget.calendarSyncWorkflowName,
    className: 'CalendarSyncWorkflow',
    scriptName: deployTarget.workerName,
  },
)

const connectorSyncWorkflow = Cloudflare.WorkflowResource(
  deployTarget.connectorSyncWorkflowId,
  {
    workflowName: deployTarget.connectorSyncWorkflowName,
    className: 'ConnectorSyncWorkflow',
    scriptName: deployTarget.workerName,
  },
)

const githubRepoImportWorkflow = Cloudflare.WorkflowResource(
  deployTarget.githubRepoImportWorkflowId,
  {
    workflowName: deployTarget.githubRepoImportWorkflowName,
    className: 'GitHubRepoImportWorkflow',
    scriptName: deployTarget.workerName,
  },
)

/**
 * Owns the gateway named by the deployment target so every environment has a
 * real Workers AI routing/logging boundary. Previously preview referenced a
 * gateway that did not exist, causing every agent turn to fail after its
 * Durable Object accepted the message.
 */
const aiGateway = Cloudflare.AI.Gateway(`${deployTarget.workerId}-ai-gateway`, {
  id: deployTarget.aiGatewayId,
  authentication: deployTarget.aiGatewayAuthentication,
  collectLogs: true,
})

/**
 * Receives sampled execution events from staging without introducing runtime
 * secrets. This must deploy during push-to-deploy too; otherwise source changes
 * can leave the dashboard Worker on an older ad hoc probe script while the
 * producer keeps sending events to it.
 */
const tailConsumer = Cloudflare.Worker(deployTarget.tailWorkerId, {
  name: deployTarget.tailWorkerName,
  main: './workers/tail-observer/src/index.ts',
  compatibility: {
    date: '2026-04-18',
  },
  observability: {
    enabled: true,
    logs: {
      enabled: true,
      persist: true,
      invocationLogs: true,
    },
  },
})

/**
 * Preserves the v1 Sandbox identity while adopting it into Alchemy v2. The
 * first partial v2 deployment stored this application as `Sandbox`; rename
 * that state row instead of deleting the physical preview container. Decorate
 * `Application`, not the Container declaration, so its Worker-binding metadata
 * remains intact. See Alchemy's installed `Rename.d.ts` migration semantics.
 */
const sandbox = Cloudflare.Container(deployTarget.sandboxId, {
  name: deployTarget.sandboxName,
  className: 'Sandbox',
  image: SANDBOX_IMAGE,
  instanceType: 'lite',
  maxInstances: 4,
})
sandbox.Application = sandbox.Application.pipe(Alchemy.renamedFrom('Sandbox'))

export const web = Cloudflare.Website.Vite(deployTarget.workerId, {
  name: deployTarget.workerName,
  rootDir: './apps/web',
  compatibility: {
    date: '2026-04-18',
    flags: ['nodejs_compat'],
  },
  // A Workflow instance shares one subrequest budget, 10,000 by default.
  // A member's first Calendar sync writes hundreds of Meetings, each with
  // several Brain and database calls. 10 million is Cloudflare's maximum.
  // https://developers.cloudflare.com/workflows/reference/limits/
  limits: { subrequests: 10_000_000 },
  observability: {
    enabled: true,
    headSamplingRate: 1,
    logs: {
      enabled: true,
      headSamplingRate: 1,
      persist: true,
      invocationLogs: true,
    },
    traces: {
      enabled: true,
      headSamplingRate: 1,
      persist: true,
    },
  },
  // The shared crons must match `triggers.crons` in apps/web/wrangler.jsonc.
  // The Brain sync drain cron is per target and never runs locally.
  // Cloudflare replaces a Worker's crons with the full list it is given.
  crons: [
    '0 */12 * * *',
    '0 8 * * *',
    ...(calendarSyncEnabled ? ['*/5 * * * *', '0 * * * *'] : []),
    ...(deployTarget.brainSyncCron === null
      ? []
      : [deployTarget.brainSyncCron]),
  ],
  // Use the stable script name here. Passing the Worker declaration can
  // resolve to `undefined` while Alchemy plans another direct resource.
  tailConsumers: [deployTarget.tailWorkerName],
  env: {
    EXECUTOR_DB: executorDatabase,
    EXECUTOR_BLOBS: executorBlobs,
    EXECUTOR_MCP_SESSION: Cloudflare.DurableObject('EXECUTOR_MCP_SESSION', {
      className: 'ExecutorMcpSession',
    }),
    EXECUTOR_MCP_EXECUTION_OWNER: Cloudflare.DurableObject(
      'EXECUTOR_MCP_EXECUTION_OWNER',
      { className: 'ExecutorMcpExecutionOwnerDirectory' },
    ),
    BRAIN_SYNC_TICKER: Cloudflare.DurableObject('BRAIN_SYNC_TICKER', {
      className: 'BrainSyncTicker',
    }),
    EXECUTOR_SECRET_KEY: Config.redacted('EXECUTOR_SECRET_KEY'),
    BRAIN_FILES: brainFiles,
    FILES: files,
    HYPERDRIVE: database,
    HELIX_URL: plainEnv('HELIX_URL'),
    HELIX_API_KEY: Config.redacted('HELIX_API_KEY'),
    // Same env var as the Hyperdrive origin above, so a target's Worker secret
    // and its Hyperdrive always point at one database (dev reads
    // DEV_DATABASE_URL even when deploy:dev:alchemy runs without deploy-dev.mjs).
    DATABASE_URL: Config.redacted(deployTarget.databaseUrlEnv),
    BETTER_AUTH_SECRET: Config.redacted('BETTER_AUTH_SECRET'),
    RESEND_API_KEY: Config.redacted('RESEND_API_KEY'),
    // Cloudflare does not expose existing Worker secret values. Omitting EXA
    // when the deploy environment lacks its plaintext value lets Workers retain
    // the currently configured secret, while CI can still rotate it by setting
    // EXA_API_KEY explicitly. Cloudflare documents that Worker secrets omitted
    // from a deployment are preserved.
    ...optionalSecretBindings(['EXA_API_KEY']),
    LOADER: Cloudflare.WorkerLoader(),
    BROWSER: Cloudflare.Workers.Browser(),
    AI: Cloudflare.Workers.AI(),
    // Same literal the gateway resource provisions; bound as a plain var so
    // runtime model calls route through it without a service binding.
    AI_GATEWAY_ID: deployTarget.aiGatewayId,
    SANDBOX_TRANSPORT: plainEnv('SANDBOX_TRANSPORT', 'rpc'),
    SANDBOX_LOG_LEVEL: plainEnv('SANDBOX_LOG_LEVEL', 'warn'),
    GARDEN_LOG_LEVEL: plainEnv('GARDEN_LOG_LEVEL', 'warn'),
    // The eval target does not emit product analytics.
    ...(deployTarget.key === 'eval'
      ? {}
      : {
          VITE_PUBLIC_POSTHOG_PROJECT_TOKEN: plainEnv(
            'VITE_PUBLIC_POSTHOG_PROJECT_TOKEN',
          ),
          VITE_PUBLIC_POSTHOG_HOST: plainEnv('VITE_PUBLIC_POSTHOG_HOST'),
        }),
    // Alchemy resolves this self-reference before Vite builds: each remote
    // target receives its own workers.dev origin and local dev gets its URL.
    // https://alchemy.run/cloudflare/frontend/vite/#the-sites-own-url
    BETTER_AUTH_URL: Cloudflare.Worker.URL,
    ENVIRONMENT: deployTarget.environment,
    DEPLOY_TARGET: deployTarget.key,
    GOOGLE_CLIENT_ID: plainEnv('GOOGLE_CLIENT_ID'),
    ...optionalCredentialPairBindings(
      'GOOGLE_AUTH_CLIENT_ID',
      'GOOGLE_AUTH_CLIENT_SECRET',
    ),
    ...optionalPlainBindings([
      'WORKSTREAM_MCP_CLIENT_ID',
      'GITHUB_CLIENT_ID',
      'GITHUB_APP_ID',
      'GITHUB_APP_SLUG',
      'SLACK_CLIENT_ID',
      'DISCORD_CLIENT_ID',
      'GARDEN_ALERT_EMAIL',
    ]),
    GOOGLE_CLIENT_SECRET: Config.redacted('GOOGLE_CLIENT_SECRET'),
    ...optionalSecretBindings([
      'GITHUB_CLIENT_SECRET',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_WEBHOOK_SECRET',
      'SLACK_CLIENT_SECRET',
      'DISCORD_CLIENT_SECRET',
      'DISCORD_BOT_TOKEN',
    ]),
  },
})

export default Alchemy.Stack(
  deployTarget.stackName,
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    // Provisioning the gateway is what creates/updates it; the web Worker
    // receives its id as a plain AI_GATEWAY_ID var below.
    yield* aiGateway
    yield* tailConsumer
    const deployed = yield* web
    const sandboxApplication = yield* sandbox.Application

    /**
     * Preserve the v1 Durable Object logical IDs during v2 adoption. The v2
     * async `env` helper uses the binding name as its logical ID, which would
     * make Alchemy replace existing namespaces. These explicit bindings keep
     * the old identities while retaining the exported class names and runtime
     * binding names used by Garden. The first deploy changes only Alchemy's
     * binding ledger key; the Cloudflare binding and class names stay fixed.
     */
    yield* deployed.bind(deployTarget.automationTriggerId, {
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'AUTOMATION_TRIGGER',
          className: 'AutomationTriggerDO',
        },
      ],
    })
    yield* deployed.bind(deployTarget.agentDoId, {
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'AgentDO',
          className: 'AgentDO',
        },
      ],
    })
    yield* deployed.bind(deployTarget.workspaceRealtimeId, {
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'WORKSPACE_REALTIME',
          className: 'WorkspaceRealtimeDO',
        },
      ],
    })
    yield* deployed.bind(deployTarget.sandboxId, {
      bindings: [
        {
          type: 'durable_object_namespace',
          name: 'Sandbox',
          className: 'Sandbox',
        },
      ],
      containers: [{ className: 'Sandbox', dev: sandboxApplication.dev }],
    })
    const deployedRunWorkflow = yield* runWorkflow.pipe(
      Effect.provide(Cloudflare.Workflows.WorkflowProvider()),
    )
    yield* deployed.bind(deployTarget.workflowId, {
      bindings: [
        {
          type: 'workflow',
          name: 'RUN_WORKFLOW',
          workflowName: deployedRunWorkflow.workflowName,
          className: 'RunWorkflow',
        },
      ],
    })
    const deployedDecideAnalysisWorkflow = yield* decideAnalysisWorkflow.pipe(
      Effect.provide(Cloudflare.Workflows.WorkflowProvider()),
    )
    yield* deployed.bind(deployTarget.decideAnalysisWorkflowId, {
      bindings: [
        {
          type: 'workflow',
          name: 'DECIDE_ANALYSIS_WORKFLOW',
          workflowName: deployedDecideAnalysisWorkflow.workflowName,
          className: 'DecideAnalysisWorkflow',
        },
      ],
    })
    if (calendarSyncEnabled) {
      const deployedCalendarSyncWorkflow = yield* calendarSyncWorkflow.pipe(
        Effect.provide(Cloudflare.Workflows.WorkflowProvider()),
      )
      yield* deployed.bind(deployTarget.calendarSyncWorkflowId, {
        bindings: [
          {
            type: 'workflow',
            name: 'CALENDAR_SYNC_WORKFLOW',
            workflowName: deployedCalendarSyncWorkflow.workflowName,
            className: 'CalendarSyncWorkflow',
          },
        ],
      })
      const deployedConnectorSyncWorkflow = yield* connectorSyncWorkflow.pipe(
        Effect.provide(Cloudflare.Workflows.WorkflowProvider()),
      )
      yield* deployed.bind(deployTarget.connectorSyncWorkflowId, {
        bindings: [
          {
            type: 'workflow',
            name: 'CONNECTOR_SYNC_WORKFLOW',
            workflowName: deployedConnectorSyncWorkflow.workflowName,
            className: 'ConnectorSyncWorkflow',
          },
        ],
      })
    }
    const deployedGitHubRepoImportWorkflow =
      yield* githubRepoImportWorkflow.pipe(
        Effect.provide(Cloudflare.Workflows.WorkflowProvider()),
      )
    yield* deployed.bind(deployTarget.githubRepoImportWorkflowId, {
      bindings: [
        {
          type: 'workflow',
          name: 'GITHUB_REPO_IMPORT_WORKFLOW',
          workflowName: deployedGitHubRepoImportWorkflow.workflowName,
          className: 'GitHubRepoImportWorkflow',
        },
      ],
    })
    yield* sandboxApplication.bind('Sandbox', {
      durableObjects: {
        namespaceId: deployed.durableObjectNamespaces.pipe(
          Output.map((namespaces) => {
            const namespaceId = namespaces?.Sandbox
            if (!namespaceId) {
              throw new Error(
                'The Sandbox Durable Object namespace was not deployed',
              )
            }
            return namespaceId
          }),
        ),
      },
    })
    return { url: deployed.url }
  }),
)

function plainEnv(name: string, fallback?: string) {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

type PostgresOrigin = {
  scheme: 'postgres'
  host: string
  port: number
  database: string
  user: string
  password: Redacted.Redacted<string>
}

/**
 * Converts Garden's Postgres URL into the structured origin required by
 * Alchemy beta.74. The v1 deployment passed the URL through as one string; v2
 * requires separate connection fields. Validate the protocol and required
 * fields here so a bad build variable fails before Alchemy plans Cloudflare
 * changes. See the installed `Cloudflare/Hyperdrive/Connection.ts` source.
 */
function postgresOriginFromEnv(name: string): PostgresOrigin {
  const raw = plainEnv(name)
  const url = URL.parse(raw)
  if (
    url === null ||
    (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:')
  ) {
    throw new Error(`${name} must be a postgres:// URL for Hyperdrive`)
  }

  const database = decodeURIComponent(url.pathname).replace(/^\//, '')
  if (!url.hostname || !url.username || !url.password || !database) {
    throw new Error(
      `${name} must include a host, user, password, and database for Hyperdrive`,
    )
  }

  return {
    scheme: 'postgres' as const,
    host: url.hostname,
    port: Number(url.port || 5432),
    database,
    user: decodeURIComponent(url.username),
    password: Redacted.make(decodeURIComponent(url.password)),
  }
}

/**
 * Optional public runtime bindings are attached only when available in the
 * deploy environment. Secret runtime bindings use `Config.redacted` so Workers
 * Builds build secrets become Cloudflare Worker secret_text bindings.
 */
function optionalPlainBindings(names: string[]) {
  return Object.fromEntries(
    names
      .filter((name) => process.env[name])
      .map((name) => [name, plainEnv(name)]),
  )
}

function optionalSecretBindings(names: string[]) {
  return Object.fromEntries(
    names
      .filter((name) => process.env[name])
      .map((name) => [name, Config.redacted(name)]),
  )
}

/**
 * Keeps an optional OAuth provider atomic at the deployment boundary. A
 * Workers Builds trigger previously omitted the client id while Cloudflare
 * retained an older secret, producing a Worker version where every agent
 * WebSocket request failed during auth construction. Reject that version
 * before upload; provider-specific runtime decoupling is tracked in #122.
 */
function optionalCredentialPairBindings(
  clientId: string,
  clientSecret: string,
) {
  return optionalCredentialPairIsConfigured(process.env, clientId, clientSecret)
    ? {
        [clientId]: plainEnv(clientId),
        [clientSecret]: Config.redacted(clientSecret),
      }
    : {}
}
