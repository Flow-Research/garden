---
title: Environment variables and Worker bindings
description: Every binding and environment variable the Garden web Worker uses, with its type, purpose, and where the code reads it.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-17
---

The Garden web Worker is declared twice. `apps/web/wrangler.jsonc` configures local development. `alchemy.run.ts` provisions the deployed Worker for each target in `deploy-targets.mjs`. The runtime type for both is `AppEnv` in `apps/web/src/lib/server/env.ts`. Node tooling validates a subset through `parseServerEnv` and `getServerEnv` in `packages/env/src/index.ts`.

To regenerate the lists on this page, read the `durable_objects`, `workflows`, `r2_buckets`, `d1_databases`, `hyperdrive`, `vars`, and `secrets` keys in `apps/web/wrangler.jsonc`, the `env` object and `deployed.bind` calls in `alchemy.run.ts`, and the `AppEnv` type.

## Durable Objects

| Binding                        | Class                                | Purpose                                                    | Read in                                                                        |
| ------------------------------ | ------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `AgentDO`                      | `AgentDO`                            | One parent runtime per agent. Hosts chat, issue-run, and automation-run sub-agents. | `packages/agent-runtime/src/agent-do.ts`                                       |
| `Sandbox`                      | `Sandbox`                            | Cloudflare Sandbox container (`docker.io/cloudflare/sandbox:0.12.4-python`, `lite`, max 4 instances). | `apps/web/src/server.ts` (`proxyToSandbox`), `packages/agent-runtime/src/sandbox-tools.ts` |
| `AUTOMATION_TRIGGER`           | `AutomationTriggerDO`                | Schedules automation triggers.                             | `apps/web/src/lib/server/automations.ts`                                       |
| `EXECUTOR_MCP_SESSION`         | `ExecutorMcpSession`                 | Executor MCP session per connector session.                | `apps/web/src/lib/server/executor-engine/mcp.ts`                               |
| `EXECUTOR_MCP_EXECUTION_OWNER` | `ExecutorMcpExecutionOwnerDirectory` | Maps Executor executions to their owning session.          | `apps/web/src/lib/server/executor-engine/mcp.ts`                               |
| `WORKSPACE_REALTIME`           | `WorkspaceRealtimeDO`                | Workspace realtime hub.                                    | `apps/web/src/lib/server/realtime.ts`                                          |

Durable Object migrations run from tag `v1` to `v11` in `apps/web/wrangler.jsonc`. Tag `v11` adds `WorkspaceRealtimeDO`.

## Workflows

| Binding                    | Class                    | Local name                               | Purpose                                         | Read in                                                                          |
| -------------------------- | ------------------------ | ---------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `RUN_WORKFLOW`             | `RunWorkflow`            | `garden-run-workflow-local`              | Durable execution for issue and automation runs. | `packages/server/src/issues/run-service.ts`, `packages/server/src/automations/run-service.ts` |
| `DECIDE_ANALYSIS_WORKFLOW` | `DecideAnalysisWorkflow` | `garden-decide-analysis-workflow-local`  | Durable Decide analysis runs.                   | `apps/web/src/lib/server/decide-analysis/service.ts`                             |
| `GITHUB_REPO_IMPORT_WORKFLOW` | `GitHubRepoImportWorkflow` | `garden-github-repo-import-workflow-local` | Imports a linked repository's open GitHub issues onto a Team board. | `apps/web/src/lib/server/team-repositories.ts` |
| `CALENDAR_SYNC_WORKFLOW` | `CalendarSyncWorkflow` | `garden-calendar-sync-workflow-local` | Reads a member's primary Google Calendar and writes Meetings to the Brain. | `apps/web/src/lib/server/meeting-source/schedule.ts` |

Deployed Workflow names come from `workflowName`, `decideAnalysisWorkflowName`, `githubRepoImportWorkflowName`, and `calendarSyncWorkflowName` in `deploy-targets.mjs`.

## Storage

| Binding          | Type       | Local resource                   | Purpose                                     | Read in                                                     |
| ---------------- | ---------- | -------------------------------- | ------------------------------------------- | ----------------------------------------------------------- |
| `HYPERDRIVE`     | Hyperdrive | placeholder id                   | Connection pool to the Postgres database. Query caching is disabled in `alchemy.run.ts` so reads see the Worker's own writes. | `packages/server/src/issues/run-service.ts`, `packages/server/src/automations/run-service.ts` |
| `EXECUTOR_DB`    | D1         | `garden-executor-local`          | Executor connector state.                   | `apps/web/src/lib/server/executor-runtime.ts`               |
| `EXECUTOR_BLOBS` | R2         | `garden-executor-blobs-local`    | Executor blob storage.                      | `apps/web/src/lib/server/executor-runtime.ts`               |
| `FILES`          | R2         | `garden-files-local`             | Uploads, attachments, and run files.        | `packages/agent-runtime/src/agent-tools/read-attachment.ts`  |
| `BRAIN_FILES`    | R2         | `org-brain-local`                | Org Brain files.                            | `packages/agent-runtime/src/agent-do.ts`                    |

Deployed resource names come from `deploy-targets.mjs`. See [Deploy targets](./deploy-targets.md).

## Platform bindings

| Binding   | Type            | Purpose                                                        | Read in                                                     |
| --------- | --------------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| `AI`      | Workers AI      | Default model provider. `remote: true` in local development.   | `packages/agent-runtime/src/model.ts`                       |
| `BROWSER` | Browser Rendering | Browser tools for automation runs.                            | `packages/agent-runtime/src/automation-run-sub-agent.ts`    |
| `LOADER`  | Worker Loader   | Loads dynamic Workers for code execution.                      | `packages/agent-runtime/src/run-sub-agent-base.ts`          |

## Cron trigger

| Schedule        | Handler                                    | Purpose                                                       |
| --------------- | ------------------------------------------ | ------------------------------------------------------------- |
| `0 */12 * * *`  | `scheduledJobs` in `apps/web/src/server.ts` | Calls `reconcile(env)` to repair stale issue-run ledger state. |
| `0 8 * * *`     | `scheduledJobs` in `apps/web/src/server.ts` | Calls `runModelHealthCheck(env)`. See [Model health check](../concepts/features/model-health-check.md). |
| `*/5 * * * *` | `scheduledJobs` in `apps/web/src/server.ts` | Starts [Calendar sync](../concepts/features/meeting-source.md) for connected members. At minute 00 UTC it also retries failed calendars. Notes refresh picks up overdue hourly and daily checks after a busy run. |
| `0 * * * *` | `scheduledJobs` in `apps/web/src/server.ts` | Checks expired Meeting access in an independent hourly invocation. |

The base schedules in `apps/web/wrangler.jsonc` and `alchemy.run.ts` match `scheduledJobs`, as checked by `apps/web/src/server.test.ts`. Alchemy omits both Calendar schedules and `CALENDAR_SYNC_WORKFLOW` on preview because preview is a disposable test target with its own Postgres database. A Cron pattern with no job logs `scheduled.unknown_cron` and runs nothing.

## Runtime variables and secrets

The Required column means the Worker fails to deploy or validate without the value. Secrets are passed with `Config.redacted` in `alchemy.run.ts` and listed under `secrets.required` in `apps/web/wrangler.jsonc`.

| Name                          | Kind   | Required             | Purpose                                                             | Read in                                                  |
| ----------------------------- | ------ | -------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| `DATABASE_URL`                | Secret | Yes                  | Postgres connection string. Must start with `postgres://` or `postgresql://`. | `packages/db/src/client.ts`, `packages/env/src/index.ts` |
| `DEV_DATABASE_URL`            | Build secret | Dev deploys only | Dev Neon branch connection string. `scripts/deploy-dev.mjs` copies it into `DATABASE_URL` for migrations, Hyperdrive, and the Worker secret. | `deploy-targets.mjs`, `scripts/deploy-dev.mjs` |
| `PREVIEW_DATABASE_URL`        | Build secret | Preview deploys only | Disposable preview Postgres connection string. Must name a different Postgres server than `DATABASE_URL`, `DEV_DATABASE_URL`, and `EVAL_DATABASE_URL`. `scripts/deploy-preview.mjs` copies it into `DATABASE_URL` for migrations, Hyperdrive, and the Worker secret. | `deploy-targets.mjs`, `scripts/deploy-preview.mjs` |
| `EVAL_DATABASE_URL`           | Build secret | Eval deploys only | Eval Neon branch connection string. Must name a pinned eval host, the `garden-eval` database and `sslmode=require` or stronger. `scripts/deploy-eval.mjs` copies it into `DATABASE_URL` after the checks pass. | `deploy-targets.mjs`, `scripts/deploy-eval.mjs`, `packages/eval-fixtures/src/database-identity.ts` |
| `EVAL_HELIX_URL`              | Build secret | Eval deploys only | The eval Helix gateway. Copied into `HELIX_URL`. Must be https on port 443, and its host must match `helixHostSha256`. | `deploy-targets.mjs` (`helixEnvForTarget`) |
| `EVAL_HELIX_API_KEY`          | Build secret | Eval deploys only | The eval Helix gateway secret. Copied into `HELIX_API_KEY`. | `deploy-targets.mjs` (`helixEnvForTarget`) |
| `BETTER_AUTH_SECRET`          | Secret | Yes                  | Better Auth signing secret. Never used for internal route authentication. | `apps/web/src/auth.ts`                                   |
| `GARDEN_INTERNAL_SECRET`      | Secret | Yes                  | Dedicated Worker-to-Worker credential for `/api/internal/capability-sync` and `/api/internal/executor/catalog`. Internal routes reject missing, blank, or mismatched values with a constant-time digest check. Independent of `BETTER_AUTH_SECRET`, so rotating it does not invalidate sessions. Set the same value for the routes and their senders in the same Worker deploy, and roll back by redeploying the previous value. | `apps/web/src/lib/server/internal-auth.ts`, `apps/web/src/routes/api/internal/`, `packages/agent-runtime/src/agent-do.ts`, `packages/agent-runtime/src/runtime-mcp-controller.ts` |
| `BETTER_AUTH_URL`             | Var    | Yes                  | Public origin. Alchemy sets it to the Worker URL.                   | `apps/web/src/auth.ts`                                   |
| `ENVIRONMENT`                 | Var    | Yes                  | `development`, `test`, `staging`, or `production`. Preview also reports `development`, so it never relaxes authentication or session checks. | `packages/env/src/index.ts`, `packages/agent-runtime/src/model.ts` |
| `EXECUTOR_SECRET_KEY`         | Secret | Yes                  | Executor encryption key.                                            | `apps/web/src/lib/server/executor-runtime.ts`            |
| `HELIX_URL`                   | Var    | Yes in deployed Workers | Org Brain HelixDB base URL.                                      | `packages/agent-runtime/src/brain-injection.ts`          |
| `HELIX_API_KEY`               | Secret | Yes in deployed Workers | Org Brain HelixDB key.                                           | `apps/web/src/routes/api/brain/`                         |
| `GOOGLE_AUTH_CLIENT_ID`       | Var    | Pair, optional       | Google sign-in client id.                                           | `apps/web/src/lib/auth/instance.ts`                      |
| `GOOGLE_AUTH_CLIENT_SECRET`   | Secret | Pair, optional       | Google sign-in client secret.                                       | `apps/web/src/lib/auth/instance.ts`                      |
| `WORKSTREAM_MCP_CLIENT_ID`   | Var    | No                   | Public Flow Identity client registered for this target’s exact Garden callback; Workstream MCP only. | `apps/web/src/lib/server/executor-engine/auth-contract.ts` |
| `GOOGLE_CLIENT_ID`            | Var    | Yes in deployed Workers | Gmail and Google Drive connector OAuth client id.                | `packages/connectors/src/oauth.ts`                       |
| `GOOGLE_CLIENT_SECRET`        | Secret | Yes in deployed Workers | Gmail and Google Drive connector OAuth client secret.            | `packages/connectors/src/oauth.ts`                       |
| `GITHUB_CLIENT_ID`            | Var    | No                   | GitHub OAuth client id.                                             | `packages/connectors/src/oauth.ts`                       |
| `GITHUB_CLIENT_SECRET`        | Secret | No                   | GitHub OAuth client secret.                                         | `packages/connectors/src/oauth.ts`                       |
| `GITHUB_APP_ID`               | Var    | No                   | GitHub App id.                                                      | `packages/connectors/src/github-app.ts`                  |
| `GITHUB_APP_SLUG`             | Var    | No                   | GitHub App slug.                                                    | `packages/connectors/src/github-app.ts`                  |
| `GITHUB_APP_PRIVATE_KEY`      | Secret | No                   | GitHub App private key.                                             | `packages/connectors/src/github-app.ts`                  |
| `GITHUB_WEBHOOK_SECRET`       | Secret | No                   | GitHub webhook signature secret.                                    | `apps/web/src/auth.ts`                                   |
| `SLACK_CLIENT_ID`             | Var    | No                   | Slack OAuth client id.                                              | `packages/connectors/src/oauth.ts`                       |
| `SLACK_CLIENT_SECRET`         | Secret | No                   | Slack OAuth client secret.                                          | `packages/connectors/src/oauth.ts`                       |
| `DISCORD_CLIENT_ID`           | Var    | No                   | Discord install client id.                                          | `apps/web/src/lib/server/discord-install.ts`             |
| `DISCORD_CLIENT_SECRET`       | Secret | No                   | Discord client secret.                                              | `apps/web/src/lib/server/discord-install.ts`             |
| `DISCORD_BOT_TOKEN`           | Secret | No                   | Discord bot token for connector calls.                              | `packages/connectors/src/discord/services.ts`            |
| `DISCORD_PUBLIC_KEY`          | Var    | No                   | Discord interaction signature key.                                  | `apps/web/src/lib/server/env.ts`                         |
| `DISCORD_BOT_PERMISSIONS`     | Var    | No                   | Permission integer for the Discord install link.                    | `apps/web/src/lib/server/discord-install.ts`             |
| `RESEND_API_KEY`              | Secret | Yes in deployed Workers | Sends email: account-verification links (required for password registration), password-reset links, workspace invites, and issue-assignment mail. Without it, password sign-up fails instead of leaving an account that can never sign in. | `apps/web/src/lib/server/email/verification.ts`          |
| `GARDEN_ALERT_EMAIL`          | Var    | No                   | Comma-separated team addresses for operational alerts, such as a failed [model health check](../concepts/features/model-health-check.md). Bound only when the deploy environment sets it. Without it, failures are only logged. | `apps/web/src/lib/server/model-health-check.ts` |
| `EXA_API_KEY`                 | Secret | No                   | Web search for agent web tools. Without it, the tools report an unconfigured error. | `packages/agent-runtime/src/agent-tools/web.ts` |
| `AI_GATEWAY_ID`               | Var    | Yes in deployed Workers | AI Gateway that routes Workers AI calls. Set from `aiGatewayId` in `deploy-targets.mjs`. Eval uses an authenticated gateway; calls through the Worker AI binding are pre-authenticated. HTTP callers need a `cf-aig-authorization` token. | `packages/agent-runtime/src/run-sub-agent-base.ts` |
| `SANDBOX_TRANSPORT`           | Var    | Yes                  | Sandbox transport. Default `rpc`.                                   | `apps/web/src/lib/server/env.ts`                         |
| `SANDBOX_LOG_LEVEL`           | Var    | No                   | Sandbox log level. Default `warn`.                                  | `packages/observability/src/observability/logger.ts`     |
| `GARDEN_LOG_LEVEL`            | Var    | No                   | Garden structured log level. Default `warn`.                        | `packages/observability/src/observability/logger.ts`     |
| `VITE_PUBLIC_POSTHOG_PROJECT_TOKEN` | Var | Yes in deployed Workers | PostHog project token for browser and Worker events.          | `packages/observability/src/analytics/client.ts`         |
| `VITE_PUBLIC_POSTHOG_HOST`    | Var    | Yes in deployed Workers | PostHog host.                                                    | `packages/observability/src/analytics/client.ts`         |

"Pair, optional" means `optionalCredentialPairIsConfigured` in `deploy-env.mjs` requires both values or neither. "No" GitHub, Slack, and Discord values are bound only when the deploy environment sets them.

Of the Discord settings, only `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_BOT_TOKEN` are forwarded to the Worker as env bindings. `DISCORD_BOT_PERMISSIONS` and `DISCORD_PUBLIC_KEY` are still excluded — setting them in the deploy environment has no effect on the Worker.

Discord installation requires `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_BOT_TOKEN` from the same Discord application; the deploy rejects a partial or blank set (including whitespace-only values), and an entirely empty set binds none of them. Omitting the values does not revoke a Worker secret Cloudflare already holds: omitted Worker secrets are preserved by a deployment, so `DISCORD_CLIENT_SECRET` and `DISCORD_BOT_TOKEN` stay on the Worker until deleted in the Cloudflare dashboard, and the retained bot token still authorizes Discord tool calls in agent runs. That application must register `<origin>/api/discord/setup` as an OAuth2 redirect URI. For `garden-dev` the redirect URI is `https://garden-dev.flow-research.workers.dev/api/discord/setup`.

## GitHub App URLs per environment

Each deployed environment needs three URLs in the GitHub App settings (**Settings → Developer settings → GitHub Apps → the App → General**). Replace `<origin>` with the environment's web origin, for example `https://garden-dev.flow-research.workers.dev`.

| App setting | Value | Used by |
| --- | --- | --- |
| Identifying and authorizing users → **Redirect URI** | `<origin>/api/github/callback` | Link with GitHub (`apps/web/src/routes/api/github/identity/`). Without it, GitHub rejects the sign-in with a `redirect_uri` error. |
| Post installation → **Setup URL** | `<origin>/api/github/callback` | App installation from Connectors (`apps/web/src/routes/api/github/setup.ts`). |
| Webhook → **Webhook URL** | `<origin>/api/github/webhook` | Issue and pull request sync (`apps/web/src/routes/api/github/webhook.ts`). |

Leave **Request user authorization (OAuth) during installation** off. Linking a member's GitHub account is a separate step in Settings → Account.

## Offline model variables

`apps/web/wrangler.jsonc` declares these as empty `vars` so that `pnpm dev:offline` can pass them through. Deployed Workers do not set them. `packages/agent-runtime/src/model.ts` reads them, and the daily model health check probes whichever model they select.

| Name                                 | Purpose                                                |
| ------------------------------------ | ------------------------------------------------------ |
| `GARDEN_OFFLINE`                     | Turns on offline mode.                                 |
| `GARDEN_MODEL_PROVIDER`              | Model provider, such as `openai-compatible`.           |
| `GARDEN_MODEL_BASE_URL`              | Base URL of the model endpoint.                        |
| `GARDEN_MODEL_ID`                    | Model id.                                              |
| `GARDEN_MODEL_API_KEY`               | Model API key.                                         |
| `GARDEN_MODEL_CONTEXT_WINDOW_TOKENS` | Context window size in tokens.                         |

## Build and deploy variables

These variables are read by deploy tooling, not by the Worker at runtime.

| Name                         | Purpose                                                                   | Read in                                         |
| ---------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- |
| `GARDEN_DEPLOY_TARGET`       | Selects `staging`, `dev`, `preview`, or `eval`.                           | `deploy-targets.mjs` (`deploymentTargetFromEnv`) |
| `WORKERS_CI_BRANCH`          | Branch name from Cloudflare Workers Builds.                               | `scripts/deploy-ci.mjs`, `deploy-targets.mjs`    |
| `CLOUDFLARE_API_TOKEN`       | Cloudflare API token. `CF_API_TOKEN` is accepted as an alias.             | `alchemy.run.ts`                                |
| `CLOUDFLARE_ACCOUNT_ID`      | Cloudflare account id. `CF_ACCOUNT_ID` is accepted as an alias.           | `alchemy.run.ts`                                |
| `ALCHEMY_TELEMETRY_DISABLED` | Set to `1` by every `deploy:*` script.                                    | Alchemy                                         |
| `GARDEN_REQUIRE_POSTHOG`     | When `1`, the Vite build uploads source maps to PostHog and fails without credentials. | `apps/web/vite.config.ts`              |
| `POSTHOG_CLI_API_KEY`        | PostHog personal API key for source-map upload.                           | `apps/web/vite.config.ts`                       |
| `POSTHOG_CLI_PROJECT_ID`     | PostHog project id for source-map upload.                                 | `apps/web/vite.config.ts`                       |
| `POSTHOG_HOST`               | PostHog host for source-map upload.                                       | `apps/web/vite.config.ts`                       |
| `POSTHOG_RELEASE_VERSION`    | Release version tag for uploaded source maps.                             | `apps/web/vite.config.ts`                       |
| `GARDEN_EVAL_BASE_URL`       | GitHub `eval` environment variable: the `garden-eval` Worker URL the eval workflow's health check calls. Not a secret. | `.github/workflows/evals.yml` |

## Local `.env`

`.env.example` at the repository root lists the local values. Copy it to `.env`. Local defaults:

- `BETTER_AUTH_URL=http://localhost:3000`
- `DATABASE_URL=postgresql://garden:garden@localhost:55432/garden`, the Postgres container from `pnpm offline:up`
- `HELIX_URL=http://localhost:6968`, the HelixDB container from `pnpm offline:up`
- `ENVIRONMENT=development`

Generate `BETTER_AUTH_SECRET`, `GARDEN_INTERNAL_SECRET`, and `EXECUTOR_SECRET_KEY` separately with `openssl rand -base64 32`.

## Structured log correlation

Structured logs preserve complete UUID values for run and workspace correlation. Secret field names remain redacted, including when their value is a UUID. Bearer credentials and token-shaped text remain redacted. A hexadecimal UUID segment that starts with `cf` does not make the complete UUID a Cloudflare token.
