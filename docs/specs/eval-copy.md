# Spec: an `eval` deploy target for Garden's evals

Status: merged as PR #520. Phase 1 is being built; corrections found during the build are made here in the same PR.
Line numbers refer to `origin/dev` at `694b6b9e`, which includes PR #263. No cited file changed between `840c62da` and `694b6b9e`, and PR #263's files have the same lines on dev as at `4bbdf1f8`. Build corrections were checked on `dbb9bd58`.

## Summary

Garden's evals need a copy of Garden whose data is the same on every run and that shares nothing with dev or staging. This spec adds a fourth deploy target, `eval`. GitHub Actions deploys the current `dev` branch to it and runs PR #263's evals through promptfoo. Before each trial, it wipes the eval data and seeds a workspace, an agent and the eval account's membership. Phase 3 adds a made-up company to that seed. The run signs in with an eval account and saves the reports. It runs nightly and on demand.

The target gets its own Worker and Cloudflare resources, its own Neon branch, and its own Helix stack. The reset script refuses to run unless every check says it is pointed at `eval`.

## Phases

The work is split into three phases. Every part below is marked with its phase.

**Phase 1, built by Samuel:**

- the `eval` deploy target and its deploy script (parts 1 and 2);
- script sign-in (part 5);
- a reset that wipes every store but seeds only the eval workspace, the eval agent and the eval account's membership (part 4, without the test company);
- the nightly workflow, one promptfoo run with a `beforeEach` reset hook, covering the two tasks PR #263 has today (part 6);
- CI checks and docs (part 7).

**Phase 2, the broad task bank:**

- about 20 tasks across five suites, as planned in [Garden eval suites](../features/evaluation-system-design.md#garden-eval-suites) and [Initial task bank](../features/evaluation-system-design.md#initial-task-bank); plus tasks for Automations, Decide, meeting notes, GitHub issue sync and Brain sync, starting from known failures.

**Phase 3, handed to the evals team:**

- the test company (part 3);
- Brain seeding: fixtures, precomputed vectors and the embedding model check (part 4 "Seed" and decision 5);
- evals of the context system that read the company's data.

Phase 1 does not need the test company, because neither current task reads seeded company data. Each task brings its own input and its own prompt:

- `answers.uploaded-brief-facts` uploads its own brief, `lark-migration-brief.md`, and asks "Read the attached project brief." (PR #263, `packages/evals/src/examples/chat-tasks.ts:19–21`; filename at `chat-tasks.ts:47–49`).
- `durability.issue-run-status-succeeds` creates its own issue with the prompt "Write a short completion summary for this evaluation issue." (PR #263, `packages/evals/src/runner/issue-run.ts:215–230`).

The Decide task was removed from PR #263 on purpose, with its grader, `decide-cleanup.ts` and `exceljs`. Phase 1 does not cover Decide; it belongs in the phase 2 task bank.

Phase 1's reset still wipes Helix. Trials write to the Brain (see decision 10), so the Helix wipe (`dropAllHelix` in `packages/eval-fixtures`) stays in phase 1. It deletes every edge before it deletes nodes.

## What is true today

### Deploy targets

`deploy-targets.mjs` declares three targets: `staging` (lines 5–48), `dev` (49–86) and `preview` (87–125). Each target names its own Worker, tail Worker, buckets, Hyperdrive, D1 database, Workflows, sandbox and AI Gateway. `alchemy.run.ts` reads the target from `GARDEN_DEPLOY_TARGET` (line 41) and declares every resource from those names (lines 44–253).

Postgres is chosen per target. `databaseUrlEnv` is `DATABASE_URL` for staging and preview (`deploy-targets.mjs:21–23, 102–104`) and `DEV_DATABASE_URL` for dev (`deploy-targets.mjs:64–66`). `databaseEnvForTarget` (lines 162–170) throws when the variable is unset. `scripts/deploy-dev.mjs` calls it, runs `deploy:migrate`, then `deploy:dev:alchemy` (lines 10–15). Preview shares staging's Postgres (`deploy-targets.mjs:102–104`), so it is not a model for isolation.

Automatic deploys come from Cloudflare Workers Builds. `scripts/deploy-ci.mjs` reads `WORKERS_CI_BRANCH`, skips branches with no target (lines 15–22), and runs `deploy` for `main` or `deploy:dev` for `dev` (line 24). `deploymentTargetFromBranch` only accepts a target whose `branch` is set (`deploy-targets.mjs:144–152`). Both Workers Builds triggers belong to the `garden-staging` Worker's build settings (`docs/guides/operate/deploy.md:76`).

`scripts/verify-deploy-config.mjs` runs in CI. It asserts the exact target list `['staging', 'dev', 'preview']` (line 46). It also checks that a list of names is unique across targets (lines 126–164). That list leaves out `aiGatewayId` and `workspaceRealtimeId`, so two targets could share an AI Gateway today without CI noticing.

### Helix

The Worker gets Helix from two build-time variables with fixed names: `HELIX_URL: plainEnv('HELIX_URL')` and `HELIX_API_KEY: Config.redacted('HELIX_API_KEY')` (`alchemy.run.ts:197–198`). Unlike Postgres, there is no per-target variable. Each target gets whatever value its Workers Builds trigger holds.

Dev and staging share one Helix. The code cannot show this, because the values live in the Cloudflare dashboard. Samuel checked in the Cloudflare dashboard on 4 December 2026: `HELIX_URL` is the same on the production and non-production triggers. Eval therefore needs its own Helix stack, pinned by decision 16.

Helix runs as `compose.brain.yaml` on Coolify: HelixDB behind a Caddy gateway that checks `Authorization: Bearer <secret>` (`compose.brain.yaml:1–55`). A new Helix database means a second Coolify stack with its own volume and secret.

Brain data in Helix is scoped by a `workspace_id` property. `PROPS.tenantId` is `'workspace_id'` (`packages/brain/src/helix/constants.ts:8`). Helix has three node labels: `file`, `section` and `note` (`constants.ts:1–5`). Nodes are created at `Brain.ts:1723`, `1759`, `1866`, `1880`, `2041` and `2059`. Each persisted node ends up with `workspace_id`, which `propsOf` sets (`Brain.ts:584–587`). The section created without properties at `Brain.ts:2059` gets them in the same query (`Brain.ts:2064–2071`). Sections built at `Brain.ts:1958–1959` also carry the file's `tenantId` through `propsWithEmbedding` (`Brain.ts:634`). No other code in `packages/brain/src` or `scripts/` calls `addN`. The only other Helix writer in `scripts/` is `backfill-brain-document-type-query.mjs:21`, which sets a property and creates no nodes. Edges are created at four `addE` sites, and each sets `workspace_id` too: `mentions` at `Brain.ts:993` (its `properties` set `PROPS.tenantId` at `Brain.ts:971–972`), the relationship edge at `Brain.ts:1114–1116`, and `hasSection` at `Brain.ts:2082–2084` and `2381–2383`. Each edge also joins two nodes that carry `workspace_id`. The Helix client has separate edge-drop methods (`node_modules/@helix-db/helix-db/dist/dsl.js:1929–1939`; `dsl.d.ts:607–610`), so `dropAllHelix` deletes edges before nodes and its integration test checks that no eval edge remains. The indexes (`Brain.ts:717–719`, and `ensureIndexes` from `Brain.ts:1579`) are global and hold no workspace data of their own.

`@garden/brain` has no workspace-wide delete. It exposes `deleteFile` for one file and its sections (`Brain.ts:1537–1576`). It also drops the old sections of one file when that file is re-indexed (`Brain.ts:2008–2027`).

### R2 keys scoped by workspace

The reset script must delete every R2 object that belongs to the eval workspace. These are all the key builders that include a workspace ID:

- Brain files, in `BRAIN_FILES`: `brain/workspaces/<workspaceId>/<itemId>/<filename>` (`apps/web/src/lib/server/brain-file-upload.ts:37–43`).
- Chat and issue attachments, in `FILES`: `attachments/workspaces/<workspaceId>/<attachmentId>/<filename>` (`apps/web/src/routes/api/upload-file.ts:34–40`).
- Stored skill bundles, in `FILES`: `skills/<workspaceId>/<skillId>/<bundleHash>/<path>` (`apps/web/src/lib/server/skill-bundles.ts:94–98`, bucket at line 153; same shape in `builtin-skills.ts:146–152`).
- Skill runtime copies, in `FILES`: `agent-skills/workspaces/<workspaceId>/<slug>/<path>` (`skill-bundles.ts:12,80–86`; `builtin-skills.ts:31–32`; `packages/agent-runtime/src/skill-storage-paths.ts:1`).

Two other writers put objects in R2 under keys without a workspace ID.

Uploaded documents are not stored under `/documents/` in R2. An earlier round of this spec said they were, and that was wrong. `/documents/<docId>/versions/v1/<filename>` is a path inside the chat facet's own file store, not an R2 key (`packages/agent-runtime/src/documents/document-tools.ts:597–606`, written with `context.workspace.writeFileBytes`). That store is a `@cloudflare/shell` `Workspace` built on the facet's Durable Object SQL with `FILES` as overflow (`packages/agent-runtime/src/agent-do.ts:1700–1704`; same in `run-sub-agent-base.ts:257`). Files under 1.5 MB stay in the facet's SQL (`node_modules/@cloudflare/shell/dist/index.js:36`, `DEFAULT_INLINE_THRESHOLD = 15e5`). Larger files go to `FILES` at `<facetName>/default/documents/<docId>/…`. The R2 key is `${prefix}/${namespace}${filePath}`, the prefix defaults to the facet's name, and the namespace defaults to `default` (`shell/dist/index.js:56,140–147`). For a chat facet, the name is the thread ID (`agent-do.ts:646`). `versionStorageKey` and `uploadFile` in `document-storage.ts:38–58` have no callers in `apps/` or `packages/`.

Issue-run and automation facets use the same kind of file store, with `FILES` as overflow (`packages/agent-runtime/src/run-sub-agent-base.ts:256–261`). Their facet name comes from the issue ID, not a thread ID, so their large files sit under a key that starts with the issue-based facet name.

Executor blobs use `<namespace>/<key>` in `EXECUTOR_BLOBS` (`apps/web/src/lib/server/executor-engine/r2.ts:6–7`).

The reset script cannot find any of these by workspace prefix. Part 4 empties the eval buckets whole, so it does not need to.

### Durable Objects

Two Durable Objects (DOs) are named by agent and workspace IDs. If those IDs stayed fixed, the same instance would come back on every run.

`AgentDO` is named by `agent.hostName ?? agent.id` (`packages/server/src/issues/run-service.ts:717`; `apps/web/src/lib/server/chat-agents.ts:26`). With a fixed agent UUID, every run talks to the same `AgentDO`. It keeps this state between runs:

- One child "facet" per chat thread, per issue run (issue ID plus context generation) and per automation run (`packages/agent-runtime/src/agent-do.ts:9–18`). Each trial makes a new thread or issue, so a new trial does not read an old facet. Old facets stay in storage.
- The MCP server list, added through `addMcpServer` (`agent-do.ts:3142–3160`). The Agents SDK (`agents` 0.34.0) stores it in DO SQL: `CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers` (`node_modules/agents/dist/client-CkT8voRY.js:2104`, from `src/mcp/client/storage.ts`), read back with `SELECT … FROM cf_agents_mcp_servers` (same file, line 3105). This list holds the agent's connector connections.
- Each chat facet's file store, which holds uploaded documents under 1.5 MB in the facet's DO SQL (see "R2 keys" above).
- The sandbox for a facet is named from the facet path (`packages/agent-runtime/src/runtime-utils.ts:88–96`), so it is per thread, not per agent.

`WORKSPACE_REALTIME` is named by `workspaceId` (`apps/web/src/lib/server/realtime.ts:37`). It only keeps per-connection state (`packages/agent-runtime/src/workspace-realtime-do.ts:49,92`) and writes nothing to DO storage, so reusing it carries nothing between runs.

This is why decision 8 gives each trial its own agent. A reset can wipe Postgres, Helix and R2 from outside the Worker, but it cannot clear an `AgentDO`. Only Worker code can reach a Durable Object by name (decision 8). A new agent ID names a new, empty `AgentDO`, so the next trial starts with no facets and no MCP server list from an earlier trial. Decision 14 does the same for the workspace.

### Auth

Garden uses Better Auth with email and password turned on. The auth config does not set `requireEmailVerification` (`apps/web/src/lib/auth/instance.ts:578–592`). Sessions use Better Auth's defaults plus a compact cookie cache (lines 546–551). A script can sign in with `POST /api/auth/sign-in/email` and receive a fresh session cookie. No new auth plugin is needed.

Signing up does not create a workspace. The auth database hooks only touch the `account` table (`instance.ts:552–576`). Workspaces are created by `createOrganization` in `apps/web/src/lib/server/workspaces/create-service.ts:134`, which `POST /api/workspaces` calls (`apps/web/src/routes/api/workspaces.ts:43–55`).

### PR #263's runner

The runner reads `GARDEN_EVAL_BASE_URL`, `GARDEN_EVAL_WORKSPACE_ID`, `GARDEN_EVAL_AGENT_ID`, `GARDEN_EVAL_SESSION_COOKIE`, deadline and poll interval (`packages/evals/src/cli.ts:20–31`; same in `src/promptfoo/garden-provider.ts:16–26`). The URL schema accepts only `https://garden-dev.flow-research.workers.dev/` or a loopback `http` URL (`packages/evals/src/index.ts:25–38`). The allowlist still points at garden-dev. Before writing, the runner checks that the workspace slug starts with `garden-eval` (`src/runner/garden-api.ts:242–248`) and that the agent name starts with `Garden Eval` (`garden-api.ts:269–273`).

The runner creates its own data per trial: one issue per issue-run trial, and one chat thread plus an uploaded file per chat trial. It deletes nothing. The design doc says so: "The runner does not delete Garden records" (`docs/features/evaluation-system-design.md:218`). There is no shared test company today.

In the first live run against garden-dev, the issue-run trial ended "waiting for input" at its deadline. Its report is not in the repo, and the cause was never established. The same task passed on the eval target in Evals run 50740238954 on 21 Dec 2026.

### Where this summary differs from the task brief

- Helix reaches each target through one shared variable name, not a per-target one. The eval deploy script must map its own value onto that name.
- The brief lists an AI Gateway per target. Each target does declare one (`alchemy.run.ts:112–115`), but CI does not check that gateway names are unique. This spec adds that check.

## What I will build

The work has seven parts. Each part lists the files it touches.

### 1. The `eval` target (phase 1)

Add `eval` to `deploy-targets.mjs`. The names follow the dev pattern:

- `key`: `eval`
- `branch`: `null` (Workers Builds never deploys it)
- `stackName`: `garden-eval`
- `stage`: `eval`
- `workerId`: `web-eval`
- `workerName`: `garden-eval`
- `tailWorkerId`: `tail-eval`
- `tailWorkerName`: `garden-eval-tail`
- `filesId`: `files-eval`
- `filesBucket`: `garden-files-eval`
- `brainFilesId`: `brain-files-eval`
- `brainFilesBucket`: `org-brain-eval`
- `databaseId`: `database-eval`
- `databaseName`: `garden-database-eval`
- `databaseUrlEnv`: `EVAL_DATABASE_URL`
- `executorDatabaseId`: `executor-connectors-db-eval`
- `executorDatabaseName`: `harnessy-connectors-eval`
- `executorBlobsId`: `executor-blobs-eval`
- `executorBlobsBucket`: `harnessy-connectors-blobs-eval`
- `agentDoId`: `agent-do-eval`
- `workspaceRealtimeId`: `workspace-realtime-eval`
- `automationTriggerId`: `AUTOMATION_TRIGGER`
- `workflowId`: `run-workflow-eval`
- `workflowName`: `garden-run-workflow-eval`
- `decideAnalysisWorkflowId`: `decide-analysis-workflow-eval`
- `decideAnalysisWorkflowName`: `garden-decide-analysis-workflow-eval`
- `githubRepoImportWorkflowId`: `github-repo-import-workflow-eval`
- `githubRepoImportWorkflowName`: `garden-github-repo-import-workflow-eval`
- `sandboxId`: `sandbox-eval`
- `sandboxName`: `garden-web-sandbox-eval`
- `aiGatewayId`: `garden-eval`
- `environment`: `development`
- `emptyBucketsOnDestroy`: `true` (the data is throwaway)
- `helixUrlEnv`: `EVAL_HELIX_URL` (eval only)
- `helixApiKeyEnv`: `EVAL_HELIX_API_KEY` (eval only)
- `neonEndpointId`: `ep-billowing-mode-abiagx2w` (eval only; the Neon endpoint of the `garden-eval` branch, region `eu-west-2`)
- `neonHosts`: `ep-billowing-mode-abiagx2w.eu-west-2.aws.neon.tech` (direct) and `ep-billowing-mode-abiagx2w-pooler.eu-west-2.aws.neon.tech` (pooled) (eval only)
- `neonDatabaseName`: `garden-eval` (eval only; the Postgres database name on that endpoint)

These pin the eval database's identity in the repo (decision 15). They are not secrets: host names and a database name do not grant access. The field is named `neonDatabaseName` because `databaseName` already names the D1 database.

Add a `helixEnvForTarget` helper next to `databaseEnvForTarget`. Staging and dev keep reading `HELIX_URL` unchanged. `alchemy.run.ts` needs no change, because it already builds everything from the target.

Files: `deploy-targets.mjs`, `deploy-targets.d.mts`.

### 2. The deploy script (phase 1)

Add `scripts/deploy-eval.mjs`, modelled on `deploy-dev.mjs`. It:

1. Requires `EVAL_DATABASE_URL`, `EVAL_HELIX_URL` and `EVAL_HELIX_API_KEY`, and fails if any is unset.
2. Checks `EVAL_DATABASE_URL` with the shared function `checkEvalDatabaseUrl` from `packages/eval-fixtures/src/database-identity.ts`. Reset guard 2 calls the same function. It parses the URL and fails unless all of these hold:
   - The URL names exactly one host, and that host is one of the two pinned `neonHosts`, compared in full and lowercased. A comma-separated host list fails. A host that only starts with the endpoint ID fails.
   - The port is empty or `5432`.
   - The path is exactly `/garden-eval`.
   - `sslmode` is present and is `require`, `verify-ca` or `verify-full`. Neon only accepts TLS connections, so `require` is enough to refuse a plain-text connection to anything else.
   - The query string holds only `sslmode` and `channel_binding`. Any other parameter fails, in particular `host`, `hostaddr`, `port`, `dbname`, `options` and `service`, because libpq lets each of them change where the connection goes or how it behaves.
   - The environment does not set `PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGSERVICE` or `PGOPTIONS`.

   Dev and staging use other hosts, so their URLs always fail here.
3. Checks `EVAL_HELIX_URL` with `helixUrlRefusal` from `deploy-targets.mjs` against `deploymentTargets.eval.helixHostSha256` (decision 16). It fails unless the protocol is `https`; the URL has no username, password, query or fragment and no path other than `/`; the port is empty or `443`; and the SHA-256 of the hostname, lowercased with any trailing dot removed, equals the pin. The refusal names the failed rule and never echoes the URL. The script runs this after the child process for steps 2 and 5, and before `deploy:migrate`.
4. Copies the eval values onto `DATABASE_URL`, `HELIX_URL` and `HELIX_API_KEY` for its child processes only.
5. Runs the reset's database check against `EVAL_DATABASE_URL`. It fails unless every `organization` slug starts with `garden-eval`. This is a second guard behind step 2, and the same function as reset guard 5. An empty database passes, so the first deploy works. A dev or staging database fails, because it holds real workspaces.
6. Runs `deploy:migrate`, then `deploy:eval:alchemy`. Both database checks run before the migration, so a wrong URL is caught before any schema change.

Steps 2 and 5 run in one child process. A root script cannot import a workspace package: `import('@garden/db')` from `scripts/` fails with `ERR_MODULE_NOT_FOUND`, because the repo's hoisted install puts only `@garden/connectors` in the root `node_modules/@garden`. So `deploy-eval.mjs` starts `node --import tsx packages/eval-fixtures/src/check-database.ts`, which runs `checkEvalDatabaseUrl` and then the workspace check, and exits 0 to accept or 2 to refuse. The reset calls the same functions directly. Both were proven by running them on `dbb9bd58`. If the organization table does not exist yet, the database has no workspaces, so the check passes before the first migration.

Add two scripts to the root `package.json`:

- `deploy:eval`: `pnpm typecheck && node scripts/deploy-eval.mjs`
- `deploy:eval:alchemy`: `GARDEN_DEPLOY_TARGET=eval ALCHEMY_TELEMETRY_DISABLED=1 alchemy deploy --stage eval --yes`

`deploy-ci.mjs` does not change. `eval.branch` is `null`, so Workers Builds still skips it.

Files: `scripts/deploy-eval.mjs`, `package.json`. The checks live in `packages/eval-fixtures/src/database-identity.ts`, `workspace-guard.ts` and `check-database.ts`, which the deploy script starts as a child process.

### 3. The test company (phase 3)

Add a package, `packages/eval-fixtures`, that holds the made-up company as typed TypeScript data with fixed UUIDs. The sizes below are a proposal for Samuel to change:

- one workspace and one agent, `Garden Eval Agent`, whose IDs are new for every trial (see "The eval agent's and workspace's IDs" below);
- 14 people (the eval account plus 13 members without passwords), in 3 teams;
- 4 projects and about 40 tasks, with fixed assignees, statuses and due dates;
- 6 meetings with notes;
- 8 documents (Markdown, plus one CSV);
- 5 recorded decisions, each linked to a project and a meeting.

Every reset seeds the same IDs and the same content. Timestamps are relative to the run date. Each fixture stores a date as an offset in days from a `SEED_EPOCH`, and the seed script sets `SEED_EPOCH` to the start of the run's day (UTC). A task due "3 days from now" is due 3 days after every run.

Fixture text also mentions dates, for example "decided at the 12 March planning meeting". Such text uses a token like `{{date:-14}}` instead of a literal date. The seed script replaces each token with the date it names, formatted the same way every time. A unit test fails if any fixture string contains a literal date or a weekday name. So the text and the structured dates always agree.

#### The eval agent's and workspace's IDs (phase 1)

This rule is phase 1 even though it sits under part 3. Phase 1's minimal seed creates the agent with it.

Decision 8 chose a new agent ID, decision 10 chose a reset before every trial, and decision 14 chose a new workspace ID. So every trial gets its own agent, its own empty `AgentDO` and its own workspace. The seed script derives both IDs from the trial, so the same trial always gets the same IDs:

- The run key is `${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}` in GitHub Actions. A local run makes a new run key by default: `local-<UTC timestamp>-<8 random hex characters>`. So two local runs never share agent or workspace IDs. `--run-key` exists only to reproduce one CI trial. The docs say that a reused run key gives the same IDs, so the trial may open the `AgentDO` that the earlier trial left behind, with its state.
- The trial key is `<runKey>:<taskId>:<repeat>`. `taskId` is the task's ID in PR #263's registry, such as `answers.uploaded-brief-facts`. `repeat` is the repeat number, starting at 1. The script refuses to start without `--task` and `--repeat`.
- The agent ID is a UUID version 5 of `agent:<trialKey>`, and the workspace ID is a UUID version 5 of `workspace:<trialKey>`. Both use one fixed namespace UUID stored in `packages/eval-fixtures`. UUID version 5 is a hash of a namespace plus a name, so the same key always gives the same ID and different keys give different IDs. The prefixes keep the two IDs apart.
- The workspace slug is `garden-eval-<short id>`, where the short ID is the first 8 hex characters of the workspace ID. PR #263's runner accepts it. Its check is `if (!workspace || !/^garden-eval(?:-|$)/i.test(workspace.slug)) {` (`packages/evals/src/runner/garden-api.ts:242`). `garden-eval-` followed by any characters matches `garden-eval` then `-`.

Fixtures never contain the agent's UUID. A fixture that points at the agent (a task assignee, an agent owner, a meeting attendee) uses the symbol `EVAL_AGENT`. The seed script replaces every `EVAL_AGENT` with the trial's agent ID before it writes. A unit test fails if any fixture contains a literal UUID in an agent field.

When it finishes, the reset prints one JSON line to stdout: `{"agentId": "...", "workspaceId": "...", "resetStartedAt": "...", "resetMs": 0}`. Part 6 shows how the `beforeEach` hook reads it.

Files: `packages/eval-fixtures/**`.

### 4. The reset-and-seed script (phase 1, except the company seed)

Add the script to `packages/eval-fixtures` as `src/reset.ts`, with a root alias `pnpm eval:reset` and a `--dry-run` flag. It must live in a workspace package that lists `@garden/brain` and `@garden/db` as dependencies. A file under the root `scripts/` folder cannot import `@garden/brain`: in Claude Code's import experiment, Node, tsx and vitest failed with `ERR_MODULE_NOT_FOUND` or a failed import. That experiment is not in the repo. From `packages/agent-runtime`, which depends on both packages, `@garden/brain` and `@garden/db` load under `node --import tsx`. Plain `node --experimental-strip-types` cannot load `@garden/db` (part 6). It runs in GitHub Actions, not in the Worker. It reaches the eval Neon branch through Drizzle, eval Helix through `@garden/brain`'s Helix client, and the eval R2 buckets through R2's S3-compatible API with `@aws-sdk/client-s3`, which lists and bulk-deletes objects. It runs only in GitHub Actions, never in the Worker. No Worker code changes.

#### Guards (phase 1)

Before it touches anything, it runs these guards in order. If any fails, it exits with code 2 and deletes nothing.

1. `GARDEN_DEPLOY_TARGET` must equal `eval`.
2. `EVAL_DATABASE_URL` must be set and must pass `checkEvalDatabaseUrl`, the same function as deploy step 2: one pinned host, the `garden-eval` database, `sslmode=require` or stronger, and no option that could change the target. The script never reads `DATABASE_URL` or `DEV_DATABASE_URL`.
3. `EVAL_HELIX_URL` must be set and must pass `helixUrlRefusal` against `helixHostSha256`, the same check as deploy step 3.
4. Bucket names come from `deploymentTargets.eval`, never from the environment.
5. Every row in `organization` must have a slug that starts with `garden-eval`. A dev or staging database has real workspaces, so this check fails there even if a URL is wrong. The check reserves the exact slug and its hyphen-delimited namespace. A workspace like `garden-eval-test` passes it, and the wipe deletes it with the rest.
6. Helix must hold exactly one marker node: label `eval_target`, with properties `target: "eval"` and `marker_id: "garden-eval-helix-v1"`. The reset never drops it, so the check still passes after a wipe that stopped halfway. Dev and staging Helix never get this node, so the reset refuses there even if `EVAL_HELIX_URL` is wrong. Step M2 creates it.

#### Wipe (phase 1)

Then it wipes. Every store here belongs to eval alone, so the wipe is not scoped to one workspace ID.

Postgres: it deletes every workspace whose slug is `garden-eval` or starts with `garden-eval-`, not one fixed ID. That includes any workspace someone made by hand with that prefix, such as `garden-eval-test`. Guard 5 has already checked that every workspace has such a slug. It first deletes rows that would block the cascade, for all of those workspaces. These are the rows in the two `brain-telemetry` tables that reference the workspace without `ON DELETE CASCADE` (`packages/db/src/schema/brain-telemetry.ts:27,85`). They also include every `document_version` row of the workspaces' documents, because `document_version.document_id` references `document` without `ON DELETE CASCADE` (`packages/db/src/schema/documents.ts:75–77`), while `document` itself cascades from the workspace (`documents.ts:23–25`). Then it deletes the `organization` rows, which cascade to the rest. The eval user's `auth_user` and `auth_account` rows stay.

Helix: it drops every edge, then every `file`, `section` and `note` node, like the whole-bucket R2 wipe. It does not filter by `workspace_id`. The `eval_target` marker node from guard 6 has a different label, so the node drops never select it. `@garden/brain` has no query for this, and it should not get one. `@garden/brain` ships in the Worker on every target, so a delete-everything function there could be called against dev or staging Helix by mistake. The wipe lives in `packages/eval-fixtures/src/helix-wipe.ts` as `dropAllHelix(client)`. It uses the Helix client package `@helix-db/helix-db` directly, at the same catalog version `@garden/brain` uses (`packages/brain/package.json:38`). It imports only the label and property names from `@garden/brain/helix` (`packages/brain/package.json:19`), which are constants and delete nothing. It follows the query style of `deleteFile` (`Brain.ts:1537–1576`). It first drops edges, one write per edge label, with `eWithLabel(label).drop()` (`node_modules/@helix-db/helix-db/dist/dsl.d.ts:523`). The labels are the three in `EDGES` (`packages/brain/src/helix/constants.ts:41–45`) and every `name` in `CORE_RELATIONSHIPS` (`packages/brain/src/domain/relationships.ts:13`), both imported from `@garden/brain`. The query language has no single selection for every edge, so the wipe then checks, with `nWithLabel(label).outE()` for each node label, that no edge is left. If one is, the wipe fails, so a new edge label cannot be missed silently. It waits for the edge writes to finish before it drops nodes. It then runs one node write per label, so each query stays simple, like `deleteFile`:

```ts
// The @helix-db/helix-db Client returns promises (dist/index.d.ts:88).
// The wipe wraps each write in better-result, not Effect.
for (const label of [LABELS.Section, LABELS.Note, LABELS.File]) {
  const request = writeBatch()
    .varAs('dropped', g().nWithLabel(label).drop())
    .returning(['dropped'])
    .toQueryRequest({ queryName: 'eval.drop_all' })
  const dropped = await retryOnWriteConflict(() =>
    client.run(request, { awaitDurability: true }),
  )
  if (dropped.isErr()) return dropped
}
```

The query name `'eval.drop_all'` and the small write-conflict retry are local to `helix-wipe.ts`. Nothing is added to `@garden/brain`. The dry run reads the same edge and node selections with `.count()` in a `readBatch` instead of deleting them. The client's type definitions declare `nWithLabel(label)`, `eWithLabel(label)` and `outE()` (`node_modules/@helix-db/helix-db/dist/dsl.d.ts:515,523,552`). The integration test runs them against local Helix and proves that no edge or node is left.

R2: after guard 4 confirms the bucket names, it empties all three eval buckets completely: `garden-files-eval`, `org-brain-eval` and `harnessy-connectors-blobs-eval`. It does not delete by prefix. The buckets belong to eval alone, and some keys hold no workspace ID (see "R2 keys"). Emptying them whole removes every kind of key, including large files from chat, issue-run and automation facets.

#### Seed (phase 1 minimal seed; phase 3 company seed)

Phase 1 seeds only what the two current tasks need: one workspace with the trial's workspace ID and slug `garden-eval-<short id>`, one agent named `Garden Eval Agent` with the trial's agent ID, and the eval account as the workspace owner. Phase 3 adds the test company. The seed writes Postgres rows in one transaction, then Helix nodes, then R2 objects. In phases 1 and 3, it ends by reading counts back and comparing them with what it wrote.

The dry run executes every guard and every read. It prints what it would delete, per store and per table, and exits without writing.

Durable Object state is not wiped by default. See open decision 8.

Files: `packages/eval-fixtures/src/reset.ts`, `packages/eval-fixtures/src/reset-guards.ts`, `packages/eval-fixtures/src/reset-guards.test.ts`, `packages/eval-fixtures/src/helix-wipe.ts`, `packages/eval-fixtures/src/database-identity.ts` (the URL parser shared with the deploy script), `packages/eval-fixtures/package.json` (depends on `@garden/brain` for constants, `@garden/db`, `@helix-db/helix-db` and `@aws-sdk/client-s3`; new direct dev dependency `tsx`, the reset's loader, at the version already in the lockfile; `"test": "vitest run"`), root `package.json` (`eval:reset` alias). No file in `packages/brain` changes.

### 5. Script sign-in (phase 1)

The nightly launcher signs in once with the eval account through Garden's email and password endpoint before starting Promptfoo. It passes the session cookie in memory to the Promptfoo process and signs out with a separate deadline after that process exits, including a failed run. It confirms the original session no longer resolves using a server-side session read that bypasses the cookie cache. The cookie stays out of the test variables, logs and reports. The reset preserves the eval account and the runner checks each new workspace through the authenticated Garden API.

### 6. The GitHub Actions workflow (phase 1)

Add `.github/workflows/evals.yml`. Its triggers and settings:

- `schedule` at 02:00 UTC every night. `dev` is the default branch, so the schedule runs from `dev`.
- `workflow_dispatch` with one boolean input, `reset`, default `true`. When it is `false`, the workflow deploys and checks health, then stops before the reset and the evals.
- No `pull_request` or `pull_request_target` trigger, so fork PRs cannot start it.
- `if: github.repository == 'Flow-Research/garden'`, so a fork's own schedule does nothing.
- A GitHub environment named `eval` that holds every secret.
- `concurrency: eval`, so two runs never reset the same data at once.
- `permissions: contents: read`.

Its steps:

1. Check out `dev` and record its commit SHA and the workflow start time.
2. Install with `pnpm install --frozen-lockfile`.
3. Run `pnpm deploy:eval`.
4. Check that `GET /api/health` returns 200. Try up to 5 times, 10 seconds apart, because a new Worker version can take a few seconds to serve. Fail the run if all 5 attempts fail.
5. If `reset` is `false`, stop here.
6. Run `pnpm eval:nightly`, one promptfoo run with the reset hook below.
7. Record the workflow end time and total elapsed time in `.artifacts/evals/workflow-timing.json`. Upload `.artifacts/evals/**` with `actions/upload-artifact`, kept 30 days, with the dev SHA in the name. This step runs even when the evals fail.

On the nightly schedule, `inputs.reset` is empty, so the workflow treats it as `true`.

#### The nightly promptfoo run (phase 1)

`pnpm eval:nightly` starts the nightly launcher in `packages/evals/scripts/eval-promptfoo.ts`. It runs Promptfoo once and writes `promptfoo.json` and `promptfoo.html` under `.artifacts/evals/`. Its config specifies:

- both tasks as tests, the chat task and the issue-run task (decision 12);
- a `beforeEach` extension, `packages/evals/src/promptfoo/reset-hook.ts` (new PR);
- `maxConcurrency: 1`, as PR #263 already sets (`promptfooconfig.yaml:27`). Trials run one at a time because each reset wipes every eval store.

Promptfoo calls the hook once for each test and each repeat. The hook:

1. Checks for a poisoned run and for any active provider or reset from a prior trial. If cleanup is unconfirmed, it marks the run poisoned and returns `vars.resetError` without starting a reset.
2. Starts the reset with `node --import tsx packages/eval-fixtures/src/reset.ts --run-key <runKey> --task <taskId> --repeat <n>`, not through `pnpm`. Plain `node --experimental-strip-types` cannot load `@garden/db`: its schema index imports `./users.js` (`packages/db/src/schema/index.ts:1`), and only `users.ts` exists. `tsx` maps those paths. `pnpm` would put its own process between the hook and the reset, and a signal to `pnpm` does not reliably reach the reset. `node --import tsx` loads `tsx` inside the same Node process, so the hook's child is the reset itself. The hook spawns it with `detached: true`, so the reset leads its own process group, and any process it starts joins that group. It reads the JSON line from the reset's stdout.

   Proof, run on `694b6b9e` with Node 24.4.1 from `packages/agent-runtime`, which depends on both packages: a one-line file, `import * as db from '@garden/db'; import * as brain from '@garden/brain'; console.log('ok', Object.keys(db).length > 0, Object.keys(brain).length > 0)`, printed `ok true true` under `node --import tsx`. The same file under `node --experimental-strip-types` failed with `ERR_MODULE_NOT_FOUND` for `packages/db/src/schema/index.js`. The file was deleted afterwards. `tsx` 4.23.15 is in the lockfile only as a transitive dependency (through `vite`), so `packages/eval-fixtures` must list it directly. The phase 1 PR repeats this proof as a test in `packages/eval-fixtures` with the exact spawn command.
3. Gives the reset a deadline, `EVAL_RESET_DEADLINE_MS`. When it passes, the hook sends `SIGTERM` to the whole group (`process.kill(-pid, 'SIGTERM')`). If the group is still alive after a 10-second grace period, it sends `SIGKILL` to the group. It then waits up to 5 seconds for the leader's `exit` event, and checks that the group is gone (`process.kill(-pid, 0)` fails with `ESRCH`). Promptfoo cannot do this itself: on a step timeout it stops waiting, but it does not stop the hook.
4. Confirms the reset process group is gone before clearing its active marker. The next trial checks that marker before it can reset.
5. On success, returns the test with `vars.agentId`, `vars.workspaceId`, `vars.resetStartedAt` and `vars.resetMs` set. On a failed or expired reset whose group is confirmed gone, it returns the test with `vars.resetError` set to a short message.
6. If cleanup cannot be confirmed, the hook marks the run poisoned. It writes a file, `reset-poisoned`, in the run's output folder under `.artifacts/evals/`, and returns the test with `vars.resetError`. A file is used instead of a variable in memory, because the hook does not rely on promptfoo keeping its module loaded between tests. Every later hook in the run finds the file in step 1, so every later trial is `invalid`, with no reset and no Garden call. A stray reset could still be writing, so no later trial can trust the stores.

The hook never throws. A thrown error would stop the whole promptfoo run (decision 11). It handles every failure with `better-result`, not `try/catch`, as the repo's code policy requires. `pnpm eval:reset` stays as an alias for people running the reset by hand. Run it through `scripts/run-with-root-env.mjs` to load root environment values. Set the deployment target only on the command.

The deadlines fit inside promptfoo's step timeout. The step timeout is `PROMPTFOO_EVAL_TIMEOUT_MS = GARDEN_EVAL_DEADLINE_MS + margin`, and the margin stays 5 minutes (decision 12). The runner's own deadline covers the trial. The margin must cover everything else in the step: the reset and its kill before the trial, sign-in and sign-out around it, and the issue-run cancellation after it. Sign-in and sign-out run outside Promptfoo. The margin still reserves their budgets. When the runner's deadline ends an issue run, the runner cancels the run and can wait up to 20 seconds to see it stop, so `ISSUE_RUN_CLEANUP_MS` (`packages/evals/src/runner/issue-run.ts`) is part of the sum:

`EVAL_RESET_DEADLINE_MS` + 10 s (`SIGTERM` grace) + 5 s (exit wait) + `EVAL_SIGN_IN_DEADLINE_MS` + `EVAL_SIGN_OUT_DEADLINE_MS` + `ISSUE_RUN_CLEANUP_MS` ≤ margin.

The margin does not grow. The poll interval is capped: the hook refuses a `GARDEN_EVAL_POLL_INTERVAL_MS` above 10 seconds. A longer margin would make every stuck trial cost more wall time, and a poll interval above 10 seconds adds little for a nightly run. The proposed values are a 225-second reset deadline, 15 seconds each for sign-in and sign-out, 20 seconds to stop an issue run, and a poll interval of at most 10 seconds. The sum is 290 seconds, which leaves 10 seconds of slack. At start, the hook computes the margin from `PROMPTFOO_EVAL_TIMEOUT_MS` and `GARDEN_EVAL_DEADLINE_MS` and checks the sum and the poll cap. If either fails, it marks the trial `invalid` and does not reset. So the hook always returns before promptfoo's timer fires.

The provider then:

1. Reads `vars.agentId` and `vars.workspaceId` instead of `GARDEN_EVAL_AGENT_ID` and `GARDEN_EVAL_WORKSPACE_ID` (today `garden-provider.ts:18–19,72–73`).
2. If `vars.resetError` is set, returns an `invalid` report with that message, and makes no Garden call.
3. Runs the selected task with the session established by the nightly launcher. The provider forwards Promptfoo's step abort signal to the task's HTTP requests and chat socket. Issue run cancellation has a separate bounded deadline so it can still attempt cleanup when the trial signal is aborted.
4. Adds `agentId`, `workspaceId`, `resetStartedAt` and `resetMs` to the report in `metadata.garden`.

Provider calls after a step timeout. Promptfoo stops waiting when a step times out, but the provider's code can still be running, for example a request that ignores the abort. The provider writes a file, `provider-active`, in the run's output folder when it starts and deletes it when it returns. The next trial's hook checks for that file (hook step 4). If it is there, the hook treats it like a reset whose cleanup cannot be confirmed: it poisons the run, and every later trial is `invalid` with no reset and no Garden call. A provider call that is still running could still write to the stores the next reset would wipe.

The promptfoo JSON and HTML results are the run's summary. Each row holds one trial's outcome, agent ID and reset time.

### 7. CI checks and docs (phase 1)

Changes to `scripts/verify-deploy-config.mjs`:

- Expect `['staging', 'dev', 'preview', 'eval']`.
- Add `aiGatewayId` and `workspaceRealtimeId` to the uniqueness list.
- Assert that `eval.databaseUrlEnv` is `EVAL_DATABASE_URL`, that `eval.branch` is `null`, and that `deploymentTargetFromBranch` never returns eval.
- Assert that `deploy:eval:alchemy` uses `GARDEN_DEPLOY_TARGET=eval` and `--stage eval`.
- Assert that `databaseEnvForTarget(eval)` throws without `EVAL_DATABASE_URL`.
- Assert that `helixEnvForTarget(eval)` throws without the eval Helix values or with a host that does not match `helixHostSha256`, that `eval.helixHostSha256` is a 64-character hex string, and that no shared-host denylist export exists.
- Assert that `.github/workflows/evals.yml` has no `pull_request` trigger.

Docs:

- Add `eval` to every table in `docs/reference/deploy-targets.md`.
- Add a "Deploy eval" section to `docs/guides/operate/deploy.md`.
- Add the new variables to `docs/reference/environment-and-bindings.md`.
- Add a feature doc at `docs/concepts/features/eval-environment.md` and a dated record in `docs/decisions/`, as `docs/README.md:48,52` requires.
- If `docs/diagrams/manifest.json` lists the deploy files, update that diagram too.

## What Samuel must do by hand

Samuel does the setup and every manual step below, not Michael. These steps need Cloudflare, Neon, Coolify or GitHub access. I will walk Samuel through them one at a time while phase 1 is built. They are in the order to run them.

- **M0. Confirm the Helix sharing.** In Cloudflare, open the `garden-staging` Worker, then Settings > Build > Variables and secrets. Check `HELIX_URL` on the production and non-production triggers. Tell me whether they match. **Done.** Samuel checked in the Cloudflare dashboard on 4 December 2026: they match, so dev and staging share one Helix.
- **M1. Create the Neon branch.** **Done.** Samuel created branch `garden-eval` (schema only, no expiry), database `garden-eval`, endpoint `ep-billowing-mode-abiagx2w` in `eu-west-2`. Its direct and pooled host names are pinned in `deploy-targets.mjs` (part 1). Copy its pooled connection string, with `sslmode=require`, for M5. Migrations run on deploy. If the branch is ever recreated, its endpoint changes, and the pin in `deploy-targets.mjs` changes in the same PR. Until then, the deploy and the reset refuse to run.
- **M2. Create the eval Helix stack and its marker.** In Coolify, create a second Docker Compose resource from `compose.brain.yaml`, named `garden-brain-eval`. Generate a secret with `openssl rand -hex 32` and set it as `BRAIN_API_SECRET`. Expose the `gateway` service only, on port 3000. Coolify serves it over https at a generated address. That address is not written anywhere in the repo, because it contains the IP of the server that also runs production; `deploy-targets.mjs` holds only its SHA-256 (decision 16). Run the `/healthz` and `/readyz` checks from `deploy-brain.md`. Hash the generated hostname (lowercase, no trailing dot) with `printf %s <host> | sha256sum`. If it differs from `deploymentTargets.eval.helixHostSha256`, update the pin in a PR before M6, because deploys refuse any other host. The marker sub-step needs the `mark-helix` command, which arrives with the reset in PR B; the first deploy (M6) does not read the marker, so run it after PR B merges. Then run `pnpm --filter @garden/eval-fixtures mark-helix` once from your machine, with `EVAL_HELIX_URL` and `EVAL_HELIX_API_KEY` set to the new stack's values. It refuses unless `EVAL_HELIX_URL` passes `helixUrlRefusal` (decision 16), or if Helix already holds any `file`, `section` or `note` node, so it can only mark an empty Helix. It creates the `eval_target` node from reset guard 6 and reads it back. Running it twice is safe: it does nothing if the marker exists.
- **M4. Create a Cloudflare API token** for the eval deploy. It needs the permissions Alchemy uses for Workers, R2, D1, Hyperdrive, Workflows, Containers and AI Gateway, plus whatever Alchemy's `Cloudflare.state()` store needs. I will confirm the exact list from the installed Alchemy source while phase 1 is built. Use a new token, not the Workers Builds one.
- **M5. Create the GitHub environment** `eval`, limited to the `dev` branch, and add these secrets:
  - `CLOUDFLARE_API_TOKEN`
  - `CLOUDFLARE_ACCOUNT_ID`
  - `EVAL_DATABASE_URL`
  - `EVAL_HELIX_URL`
  - `EVAL_HELIX_API_KEY`
  - `BETTER_AUTH_SECRET` (a new value, not dev's)
  - `EXECUTOR_SECRET_KEY` (a new value, not dev's)
  - `RESEND_API_KEY`
  - `GOOGLE_CLIENT_ID`
  - `GOOGLE_CLIENT_SECRET`
  - `GARDEN_EVAL_EMAIL`
  - `GARDEN_EVAL_PASSWORD`

  Also add one environment variable, not a secret: `GARDEN_EVAL_BASE_URL`, the `garden-eval` Worker URL, `https://garden-eval.<account subdomain>.workers.dev`. The account's `workers.dev` subdomain is shown in the Cloudflare dashboard before the first deploy. The workflow's health check calls it.
- **M6. Run the first deploy** from the Actions tab with `workflow_dispatch` and `reset` set to `false`. This creates the Worker and the eval buckets.
- **M3. Create an R2 API token** limited to Object Read & Write on `garden-files-eval`, `org-brain-eval` and `harnessy-connectors-blobs-eval`. The buckets exist now, after M6. Add two more secrets to the `eval` environment:
  - `EVAL_R2_ACCESS_KEY_ID`
  - `EVAL_R2_SECRET_ACCESS_KEY`
- **M7. Create the eval account.** Sign up once on the eval Worker's URL with `GARDEN_EVAL_EMAIL` and `GARDEN_EVAL_PASSWORD`. Use an address you control that no other Garden copy uses. Do not create a workspace in the UI after signing up. The reset script creates each trial's `garden-eval-<short id>` workspace and agent and adds this user as owner. Every reset deletes every workspace whose slug is `garden-eval` or starts with `garden-eval-`, including one made by hand such as `garden-eval-test`. A workspace without that prefix makes the reset guard refuse.
- **M8. Run the full workflow** once by hand. First run the reset with `--dry-run` against the real eval stores and read its plan, because the Helix proofs ran only against local Helix. Then run the workflow with `reset` set to `true`, and read the report.

The eval deploy needs the existing Google and Resend configuration. Eval omits PostHog (decision 6).

## Done when

Someone other than me can run each check below.

Phase 1:

1. `pnpm run verify:deploy-config` passes and lists four targets.
2. `pnpm --filter @garden/eval-fixtures test` passes, including the refusal tests below. It runs `vitest run`, the same runner `@garden/brain` and `@garden/agent-runtime` use.
3. `pnpm deploy:eval` exits non-zero before `deploy:migrate` in each of these cases: `EVAL_DATABASE_URL` unset; `EVAL_DATABASE_URL` that fails `checkEvalDatabaseUrl` (check 14); `EVAL_HELIX_URL` that fails `helixUrlRefusal`; a database with a workspace slug that does not start with `garden-eval`.
4. After M6, the Cloudflare dashboard shows `garden-eval`, `garden-eval-tail`, the three `-eval` buckets, `garden-database-eval`, `harnessy-connectors-eval`, three `-eval` Workflows, `garden-web-sandbox-eval` and the `garden-eval` AI Gateway. No dev or staging resource changed.
5. `curl -fsS https://garden-eval.<subdomain>.workers.dev/api/health` returns 200.
6. Two `pnpm eval:reset` runs with the same run key, task and repeat produce the same row, node and object counts and the same IDs. Two resets that differ in any of the three produce different agent and workspace IDs. Two local resets without `--run-key` produce different IDs.
7. A manual workflow run uploads an artifact with promptfoo's JSON and HTML results for both current tasks. The reports name the eval URL and the dev SHA.
8. The workflow has no `pull_request` trigger, and its secrets live only in the `eval` environment.
9. Every trial report records `resetStartedAt` and `resetMs`. The workflow artifact records total elapsed time from workflow start through the end of the eval step. A reader can see the per-trial reset cost and total nightly run time.
10. Two repeats of one task produce two reports with different `agentId` and `workspaceId` values. This proves the hook runs per repeat and its variables reach the provider.
11. A reset that fails marks only its own trial `invalid`. The other trials still run and report. A test makes the hook's reset fail once and checks this.
12. A reset that passes `EVAL_RESET_DEADLINE_MS` is killed with its whole process group, and the hook returns only after the group is gone. A test uses a reset that starts a child process and both sleep past the deadline. It checks that neither process is alive when the next trial's reset starts.
13. If the group cannot be confirmed gone, the run is poisoned. A test uses a reset whose group survives the kill (for example, the test stubs the group check to report it alive). It checks that the hook writes `reset-poisoned`, never throws, and that every later trial in the run is `invalid` with no reset started and no Garden call made.
14. `pnpm deploy:eval` and `pnpm eval:reset` refuse each of these `EVAL_DATABASE_URL` values before `deploy:migrate` runs: dev's URL; a host that starts with the endpoint ID but is not one of the pinned hosts; two hosts; a database other than `garden-eval`; no `sslmode` or `sslmode=prefer`; a `host`, `hostaddr` or `options` query parameter. They also refuse when `PGHOST` or `PGOPTIONS` is set. They accept the pinned direct and pooled hosts with `sslmode=require`.
15. A test spawns the reset with the hook's exact command, `node --import tsx packages/eval-fixtures/src/reset.ts --dry-run`, and checks that it loads `@garden/db` and `@garden/brain`.
16. If a provider call is still running when the next trial's hook starts, the run is poisoned. A test uses a provider that ignores the abort signal and outlives the step timeout. It checks that the next hook poisons the run, never throws, and that every later trial is `invalid` with no reset.
17. The hook refuses to reset when the margin sum does not fit or `GARDEN_EVAL_POLL_INTERVAL_MS` is above 10 seconds. A sign-in or sign-out that passes its deadline, or a step abort, ends that call.
18. After a reset stopped halfway, the next reset still passes guard 6 and finishes the wipe. A test kills a reset between the edge drop and the node drops.

Phase 3:

19. After a reset, the eval workspace holds exactly the fixture company's rows, Brain nodes and R2 objects, and check 6 still holds.
20. The seed refuses fixture vectors whose stored model name is not `WORKERS_AI_MODEL`, or whose length is not `EMBEDDING_DIM`.

## How to test it

The guards get unit tests that need no network. They use a fake environment, a fake database reader and a fake Helix reader:

- target `dev`, `staging`, `preview` or unset: refuses;
- `EVAL_DATABASE_URL` unset, or failing any rule of `checkEvalDatabaseUrl` (host, database, `sslmode`, query options, `PG*` variables): refuses;
- `EVAL_HELIX_URL` failing any rule of `helixUrlRefusal` (protocol, credentials, path, query, fragment, port, host hash): refuses;
- a database with any workspace slug that does not start with `garden-eval`: refuses;
- Helix with no `eval_target` marker, or with two: refuses;
- all checks pass: returns the plan.

An integration test runs the full reset twice. It follows the repo's test patterns: Postgres comes from `@garden/db/testing` (a Testcontainers Postgres, which CI runs), and Helix is the `pnpm offline:up` Helix, gated by `GARDEN_ITEST_HELIX=1` like `packages/brain/tests/ingest.test.ts:10`. CI does not run the Helix tests, so each PR says that its Helix proofs ran only locally. It checks that the counts match. It checks that `dropAllHelix` deletes every edge before the files, sections and notes, leaves no edge or node behind, and leaves the `eval_target` marker. A second test runs the reset against a local Helix with no marker and checks that it refuses and deletes nothing.

The dry run on the real eval copy prints a plan and writes nothing. The shape below is illustrative. The table names and counts will come from the real schema and fixtures.

```text
eval-reset --dry-run  target=eval  trial=local-20261207T0300Z-1a2b3c4d:answers.uploaded-brief-facts:1
guards: target ok · db url ok · helix host ok · db holds only garden-eval workspaces · helix eval marker ok
would delete:
  postgres  <brain-telemetry table A> N · <brain-telemetry table B> N · organization N (every garden-eval-* workspace; cascades: issue N, chat_thread N, …)
  helix     edges N (all, deleted first) · file N · section N · note N (all; marker kept)
  r2        garden-files-eval  (whole bucket)               N objects
            org-brain-eval     (whole bucket)               N objects
            harnessy-connectors-blobs-eval  (whole bucket)  N objects
would seed: workspace garden-eval-5f0c1a2b (<workspaceId>) · agent Garden Eval Agent (<agentId>) · owner membership for the eval account
no changes made (dry run)
```

## Rough cost

This adds the paid resources below. I have not priced them, because the prices depend on the account's plans.

- **Workers AI model tokens.** This is the main running cost. Every nightly run makes real model calls with Garden's default model. The cost grows with the number of tasks and repeats.
- **The daily model health check.** `alchemy.run.ts:179` schedules a cron at `0 8 * * *` on every target. On eval it makes model calls every day, even on days with no eval run. Open decision 7 covers whether to keep it.
- **Neon branch.** Compute time while the branch is awake during each run, plus storage for one small branch.
- **Coolify host for Helix.** A second HelixDB and Caddy pair. It can share the current host if the host has room. Otherwise it needs a second server.
- **Sandbox container.** Billed only while a trial runs code.
- **Workers, R2, D1, Hyperdrive, Workflows, AI Gateway.** Small amounts within the existing Workers paid plan.
- **GitHub Actions minutes.** One run a night, about the length of a deploy plus the evals.

## Open decisions

The handover below lists the decisions Samuel approved and the remaining Phase 3 questions.

**1. When to deploy. Decided: at the start of each eval run.**
GitHub Actions deploys before the trials. The report then names the exact commit it tested, and a merge cannot change the Worker in the middle of a run. It also leaves Workers Builds and `deploy-ci.mjs` alone, because a branch can map to only one target there. The cost is a few extra minutes per run.

**2. How the runner signs in. Decided: one email and password session per run.**
The launcher signs in at the start of each run and signs out at the end. It gets the existing account credentials from the GitHub `eval` environment.

**3. Fixtures in code or as a database snapshot? (phase 3) Decided: in code.**
Samuel decided on 21 Dec 2026 that fixtures live in `packages/eval-fixtures`, not a database snapshot. A Neon snapshot breaks whenever a migration changes a table, and it cannot hold Helix or R2 data. Typed fixtures fail typecheck when the schema moves, and a reviewer can read them in a diff.

**4. How the runner is pointed at the eval copy. Decided: allow the eval target and localhost.**
The shared URL check in `packages/evals/src/index.ts` accepts the dedicated eval Worker and loopback. It refuses Garden dev.

**5. Seed the Brain directly, or through Garden's upload path? (phase 3) Owned by the evals team.**
Proposed: write Brain nodes directly through `@garden/brain` with fixed content. Uploading through Garden runs model extraction, which gives different nodes on each run. Evals that test ingestion should upload their own file inside the trial.

`addItem` needs an embedding for every node, and the GitHub runner has no Workers AI binding. So the fixtures store precomputed vectors. They must come from the model the deployed Worker uses, Workers AI `@cf/baai/bge-small-en-v1.5` (`packages/brain/src/services/Embeddings.ts:5`). They must never come from `LocalEmbeddings`, which uses `Xenova/all-MiniLM-L6-v2` (`packages/brain/src/services/LocalEmbeddings.ts:7`). Both models return 384 numbers (`Embeddings.ts:4`), so the Brain's dimension check would accept the wrong model's vectors. Search would then quietly return poor matches, and nothing would fail.

To prevent that, the fixtures store the model name next to the vectors. A small script makes the vectors by calling Workers AI's REST API with that model, and Samuel or CI runs it only when fixture text changes. The seed script compares the stored model name with `WORKERS_AI_MODEL` from `Embeddings.ts`. It refuses to seed on a mismatch, and on any vector whose length is not `EMBEDDING_DIM`. A unit test covers both refusals.

The evals team decides and records the decision here.

**6. Does eval send PostHog events? Decided: no.**
The eval deployment omits PostHog bindings and disables build-time PostHog configuration and sourcemap uploads. Existing Google and Resend configuration stays as configured by the deployment owner.

**7. Do the Worker's cron jobs run on eval? Decided: keep them for now.**
Samuel will review their cost on 14 December.

**8. What to do about the `AgentDO` state that carries over between trials. Decided: option A.**
Samuel chose a new agent ID for every trial. The reason: common practice is that each trial starts from a clean, known state. Anthropic's "Demystifying evals for AI agents" says so, and Harbor, Inspect AI and SWE-bench isolate each trial, while tau-bench resets its database between runs. Option A gives a fresh `AgentDO` with no new runtime code. A fresh `AgentDO` alone does not give each trial a clean state, because the workspace, the Brain and Postgres are shared. Decisions 8 and 10 together do: decision 10 wipes the shared stores before each trial, and decision 8 gives each trial its own agent. Part 3, "The eval agent's and workspace's IDs", describes how the seed script makes the ID.

Old `AgentDO` instances pile up. With decision 10, one is left behind per trial, so each night leaves one per task and repeat. Nothing reads them again, and nothing deletes them. Each one keeps the facets and the MCP server list from its run.

Cleaning them up later is not cheap. The Agents SDK can delete one root AgentDO: its `destroy()` calls `this.ctx.storage.deleteAll()` (`agents` 0.34.0, `dist/src-BO1FdLK1.js:5887–5892`). Root `destroy()` does not clear facet storage. The SDK wipes facet storage with `ctx.facets.delete` (`dist/src-BO1FdLK1.js:5866–5879`), which its facet-destruction path calls (`dist/src-BO1FdLK1.js:3810–3822`). A cleanup needs code in the Worker to reach the named Durable Object and delete its root and facet storage. I found no Cloudflare API in the code or SDK that deletes one Durable Object from outside the Worker. Whether such an API exists is unverified.

The cost at one per trial each night is likely small, but I have not measured it. An inactive Durable Object has no duration charge only when it can hibernate and has no active work. It still has storage charges for the data it keeps ([Cloudflare Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)). Each old instance holds one trial's chat and run history. Measuring one instance's size after the first real run would settle the storage cost. If storage grows too much, the eval Worker's `AgentDO` namespace could be deleted and recreated with a Durable Object migration, which removes all instances at once. That is a deploy change that needs its own review.

Considered and not chosen:

- **B. Clear the `AgentDO` with a new server method.** Not chosen because it adds a destructive runtime path to a Worker that ships to every target. Clearing the root with `deleteAll()` alone leaves facet storage, so the method would also need to delete each facet.
- **C. Accept the carry-over.** Not chosen because a run on a fixture issue would open last run's facet and its history (`issues.ts:153–168`, `issue-agent-context.ts:13–17`), and state would leak between runs.
- **D. Accept the carry-over, plus a rule and a runner check.** Not chosen because it still leaks agent-level state such as the MCP server list, and it bans evals that work on existing fixture issues.

**9. Where the eval workspace slug rule lives. Decided: the deploy target module.**
The runner and reset guard use `isEvalWorkspaceSlug` from `deploy-targets.mjs`. The reserved slug is `garden-eval` or a slug starting with `garden-eval-`. The reset queries use the same exported slug and prefix.

**10. Trials in one run can see each other's output. Decided: option A, reset before every trial.**
Samuel chose to reset before every trial. The reason is the same standard as decision 8: each trial starts from a clean, known state, as tau-bench does when it reinitializes its database between runs. It reuses the reset script and needs no runtime code. Option B, one workspace per trial, is the upgrade path if nightly runs get too slow. Done-when check 9 measures that.

Without a reset, trials share one workspace, one agent and one Brain, and earlier trials leave output that later trials can read. The Brain is the clearest case. When an issue run ends with status `succeeded` or `blocked`, `RunWorkflow` writes the run back (`writeBackBrain` in `packages/agent-runtime/src/run-workflow.ts`): it submits a write-back turn through `AgentDO.submitBrainWriteBack`, waits for it, and closes it with `AgentDO.finishBrainWriteBack` (`packages/agent-runtime/src/agent-do.ts`). The write-back saves notes with `brain.addText` through `createBrainWriteBackTools` in `packages/agent-runtime/src/brain-write-back.ts`, in `org` scope unless the note is about a person or their preferences. Automation runs do the same when they end `completed` (`AUTOMATION_WRITE_BACK_STATUSES` in `agent-do.ts`). A chat turn does not trigger write-back, but the agent can write to the Brain itself with the `add_to_brain` tool (`packages/agent-runtime/src/agent-tools/brain.ts:525–562`). Later trials would read those notes through `brain_search` (`packages/agent-runtime/src/agent-tools/brain.ts:435–438`) and prompt injection (`packages/agent-runtime/src/brain-injection.ts:80–81`), which are scoped by workspace, not by trial. Issues and comments leak the same way, through `list_issues` and `read_issue` (`packages/agent-runtime/src/chat-sub-agent-tools.ts:1913–1920, 1892–1898`).

Considered and not chosen:

- **B. One workspace per trial, instead of a reset.** Not chosen. Without a reset, the seed would write a copy of the company per trial and nothing would clean up. Decision 14 later gave each trial its own workspace ID, but on top of the reset, not instead of it.
- **C. Turn write-back off on eval.** Not chosen because it plugs only one leak (not `add_to_brain`, issues or comments) and changes product behaviour on eval.
- **D. Record it and accept it.** Not chosen because it breaks trial independence: a result depends on the trials that ran before it.

**11. How the nightly run resets before each trial. Decided: option C, a promptfoo `beforeEach` hook.**
Samuel chose the hook. The reason: one runner and one report format cover every trial, and promptfoo gives each repeat its own reset.

The hook must catch its own errors and mark that trial `invalid`, so one failed reset never stops the run. The provider reads `vars.agentId`. Part 6, "The nightly promptfoo run", describes both.

I checked `beforeEach` in promptfoo 0.125.1, the version PR #263 pins (`packages/evals/package.json:31`). I downloaded the package with `npm pack promptfoo@0.125.1` into my scratchpad and read its published source. I ran no probe, because a full install timed out twice. These facts come from reading the source:

- **Once per test and per repeat.** Promptfoo makes one eval step per repeat of every test (`evaluator-BxCmvGtv.js:8902`). Each step runs the `beforeEach` hook first (`evaluator-BxCmvGtv.js:9554–9555`).
- **The hook can set vars.** Its return value replaces the test (`evaluatorHelpers-D1Tpc7gd.js:565–566`), and the step runs with that test (`evaluator-BxCmvGtv.js:9555`).
- **A thrown error stops the whole run.** The hook runner wraps the error and throws it again (`evaluatorHelpers-D1Tpc7gd.js:542–549`). The step-timeout wrapper rethrows any error that is not a timeout (`evaluator-BxCmvGtv.js:9656–9657`). The outer loop rethrows it too (`evaluator-BxCmvGtv.js:9710–9713`). This is why the hook must never throw.
- **The hook names its function in the config.** An extension written as `file://path:beforeEach` runs only for that hook, and is called with the context and `{ hookName }` (`evaluatorHelpers-D1Tpc7gd.js:534–543`).

Considered, not chosen:

- **A. A direct loop in `nightly.ts`.** Not chosen because it needs its own summary report and a second runner path next to promptfoo.
- **B. One promptfoo call per trial.** Not chosen because promptfoo would start once per trial, and the results would land in many files that need merging.

**12. Move the issue-run task into promptfoo. Decided: yes.**
Samuel chose to move it. The reason: one runner and one report then cover both tasks, and the `beforeEach` reset from decision 11 covers both.

Today the chat task runs through promptfoo, and the issue-run task runs only through the CLI (PR #263, `packages/evals/src/cli.ts:65–76`, which calls `runIssueRunTask`). The provider looks tasks up only in `chatEvalTasks` and returns `'Promptfoo named an unknown Garden chat task.'` for any other ID (`garden-provider.ts:52–60`). `promptfooconfig.yaml` lists only the chat test (lines 9–12).

The change, in the new PR:

- The provider gets a second branch. For the issue-run task, it calls `runIssueRunTask`, and on error `createInvalidTrialReport` (`src/runner/issue-run.ts:319`). It puts the report in the same `metadata.garden` field as the chat task.
- The provider's `id()` changes from `garden-chat` (`garden-provider.ts:39–41`) to a name that covers both, such as `garden`.
- `promptfooconfig.yaml` gets a second test for `durability.issue-run-status-succeeds`. Its assertion already reads only `report.outcome`, `report.invalidReason`, `report.diagnostic` and `report.checks` (`promptfooconfig.yaml:14–23`), which the issue-run report also carries.
- The CLI path is removed, so there is one way to run each task.

The step timeout must fit issue runs. In 0.125.1 the step timeout comes from the run's `timeoutMs` option or the `PROMPTFOO_EVAL_TIMEOUT_MS` variable, and it defaults to 0, which means no timeout (`evaluator-BxCmvGtv.js:9625–9626`; `logger-CNHLbG5Y.js:307–308`). The `beforeEach` hook runs inside the step, so the timeout covers the reset as well as the trial (`evaluator-BxCmvGtv.js:9541–9555`, raced at `9643–9655`). Proposed: set `PROMPTFOO_EVAL_TIMEOUT_MS` in the workflow to `GARDEN_EVAL_DEADLINE_MS` plus 5 minutes for the reset and sign-in, and set `EVAL_RESET_DEADLINE_MS` to 225 seconds, sign-in and sign-out to 15 seconds each, and cap `GARDEN_EVAL_POLL_INTERVAL_MS` at 10 seconds, so everything outside the trial fits in that margin (part 6). The runner's own deadline then ends a slow issue run first, and reports it with Garden's evidence. Promptfoo's timeout does not stop a stuck reset, because promptfoo gives the hook no abort signal and only stops waiting. The hook's own deadline is what stops it. The 5 minutes is a starting value. Done-when check 9 measures per-trial reset time and total nightly run time. Set the value from those measurements.

Considered, not chosen:

- **Keep the issue-run task on the CLI.** Not chosen because it keeps two runners and two report formats, and the CLI path would need its own per-trial reset.

**13. Trial output that the per-trial reset does not wipe. Decided: empty the R2 buckets, accept the rest.**
Samuel chose to empty all three eval R2 buckets completely on every reset, after the bucket-name guard passes, instead of deleting by prefix. Leftover Durable Object storage is accepted for now. The reason: whole-bucket wipes catch every key, including keys with no workspace ID, with no Postgres lookup.

Where trial output lives, and what happens to it:

- **Postgres `document` and `document_version` rows.** The reset deletes both (see "Wipe").
- **R2 objects.** Every object in the three eval buckets is deleted on every reset. This covers large files from chat, issue-run and automation facets (see "R2 keys").
- **Facet file stores in Durable Object SQL.** Files under 1.5 MB stay in the facet's DO storage. The reset does not clear DO storage. With decision 8, each trial has a new agent, so no later trial reads these files. They stay as orphaned storage, inside the old `AgentDO`s that decision 8 already accepts.

Without a reset, `listDocuments` can show a later trial the metadata for an earlier trial's document because it filters by workspace and owner, not thread (`packages/agent-runtime/src/documents/document-tools.ts:306–335`). Reading document bytes checks `threadId` (`document-tools.ts:1170–1193`). The reset deletes the old document rows before the next trial, so the per-trial reset keeps these documents apart. The facet file stores remain as orphaned DO storage and grow over time. Decision 8 describes how to clear that storage if it grows too much.

Considered, not chosen:

- **Delete R2 objects by prefix.** Not chosen because chat and issue-run facet keys hold no workspace ID. The reset would need a Postgres lookup of thread and issue IDs before the wipe, and any key shape it missed would be left behind.
- **Clear DO storage too.** Not chosen now because it needs a new Worker method (decision 8, option B).

**14. A late Brain write-back can land after the next reset. Decided: a new workspace ID for every trial.**
Samuel chose to give each trial its own workspace ID. It is derived from the trial key like the agent ID: a UUID version 5 under the same namespace, with slug `garden-eval-<short id>` (part 3, "The eval agent's and workspace's IDs"). The reason: Brain write-back runs after a run's row reports done. The facet writes the final status during the run's last turn, and `RunWorkflow` writes the run back to the Brain in a later step (`writeBackBrain` in `packages/agent-runtime/src/run-workflow.ts`, [#523](https://github.com/Flow-Research/garden/issues/523)). A provider that waits on the run row does not wait for it. So a late write-back can land after the next trial's reset. With a per-trial workspace, those late notes land under the old workspace ID. The next trial cannot see them, because Brain search and prompt injection are scoped by workspace (`packages/agent-runtime/src/brain-injection.ts:80–81`, `tenantId: WorkspaceId.make(args.workspaceId)`). The next reset drops them with the rest of Helix. No Garden runtime change is needed.

A late write-back may also fail outright, because the reset has already deleted its workspace in Postgres. That failure stays inside the old trial's Workflow and does not touch the next trial.

Considered, not chosen:

- **Make run completion await the write-back.** Not chosen because it changes product code that ships to every target, and makes every run's completion wait on Brain writes.
- **Make the hook wait for the write-back.** Not chosen when decided, because Garden had no signal that a run's write-back had finished. Since [#523](https://github.com/Flow-Research/garden/issues/523) the run's Workflow instance completes only after its write-back step, so a hook could wait on the instance instead of the run row.

**15. How the reset and the deploy prove they have the eval database. Decided: pin the Neon endpoint ID and database name in the repo.**
Samuel chose to pin them in `deploymentTargets.eval` (part 1): endpoint `ep-billowing-mode-abiagx2w` in `eu-west-2`, its full direct and pooled host names, and database `garden-eval`. `deploy-eval.mjs` and the reset refuse, before `deploy:migrate`, any URL that names another host or database, more than one host, no `sslmode=require` or stronger, or a query option that could change the target. Checking only the first label of the host was not enough, because another host could start with the same label. The reason: a URL comparison against `DATABASE_URL` and `DEV_DATABASE_URL` only helps when those are set, and in the `eval` GitHub environment they are not. A pinned identity needs no other URL to compare with. The check that every workspace slug starts with `garden-eval` stays as a second guard.

Considered, not chosen:

- **A marker row in the eval database.** Not chosen because it adds a manual step to create the row, and an empty database would have to be special-cased before the first migration.
- **Look the branch up through the Neon API.** Not chosen because it needs a new Neon API secret in the `eval` environment.

**16. How the deploy and the reset prove they have the eval Helix. Decided: pin the host by its SHA-256.**
The first build refused one shared gateway name. Production does not use that name, so the denylist protected nothing, and a denylist can only refuse the hosts someone thought to list. Now that the eval Helix exists (M2), `deploymentTargets.eval.helixHostSha256` pins it the way decision 15 pins the database: `helixUrlRefusal` accepts only an https URL, port empty or 443, with no credentials, path other than `/`, query or fragment, whose lowercased hostname without a trailing dot hashes to the pin. The pin is a hash, not the hostname, because the repo is public and the eval Helix address contains the IP of the server that also runs production. A hash keeps that address out of the repo and still refuses every other host. The deploy and the reset call the same function. The `eval_target` marker (reset guard 6) stays as a second guard.

Considered, not chosen:

- **Keep the shared-host denylist.** Not chosen because it refused a name production does not use.
- **Pin the hostname in plain text.** Not chosen because it would publish the production server's IP.

**17. How reset failures are reported. Decided: safe causes.**
Report the stage and a classified reason such as timeout, authentication failure or foreign-key rejection. Do not print raw error messages, addresses or credentials.

**18. When to retry the store safety checks. Decided: both read-only checks retry twice, with a 500 ms delay, for retryable errors.**
The read-only Neon safety check retries transient connection failures. The read-only Helix marker check retries network failures and HTTP 429 or 5xx responses. Each check makes up to two retries, 500 ms apart. The Neon delay follows [Neon’s documented cold-start latency](https://neon.com/faster#cold-starts). A safety refusal or authentication failure stops at once. Once deletion begins there is no retry loop. Both reads use the same policy in `packages/eval-fixtures/src/reset-guards.ts`: `times: 2`, `delayMs: 500`, and retry only errors marked retryable.

**19. How to grade the uploaded brief answer. Decided: a code gate followed by Jev with two thresholds.**
The code gate requires the expected owner and date in an accepted format. It rejects any other written date. If the gate fails, the criterion fails without a model call. If it passes, Jev decides whether both facts are plainly stated, the date is the launch date, and the launch was not cancelled or moved. The question calls out go-live and release as names for launch.

Jev must report model version `jev-1.13.0`. A missing response, error, unexpected response shape, or different model version makes the trial invalid with `grader_unavailable`. A score of `0.7` or higher passes. A score of `0.1` or lower fails. A score between those thresholds makes the trial invalid with `grader_unsure`. The check details record the score and model version for every Jev score, including unsure trials. They record a safe reason for code-gate rejections and unavailable calls.

The two thresholds follow a 14-answer simulation. Every wrong answer scored at most `0.03`. Every right answer scored at least `0.77`, except the right go-live answer, which scored between `0.34` and `0.43`. The middle band keeps an unsure grade out of agent failure counts. Revisit the thresholds after a few weeks of nightly runs.

The nightly workflow reads `EVAL_CLOUDFLARE_AI_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token needs Workers AI Read access. The live check runs with `node --env-file=.env --experimental-strip-types packages/evals/scripts/check-jev-grader.ts` and prints one verdict per case.

## Handover to the evals team

This section is for someone who has not read the discussion behind this spec. Read it first, then the parts it points to.

### Start here

Garden's evals give Garden real tasks through its public APIs and score the results. They need a copy of Garden that shares nothing with dev or staging and starts every trial from the same state. That copy is the `eval` deploy target. Samuel builds phase 1. Phase 2 builds the broad task bank in the [evaluation system design](../features/evaluation-system-design.md). Phase 3 builds the context system on top of phase 1.

### What phase 1 delivers

- A Cloudflare deploy target named `eval`, with its own Worker (`garden-eval`), buckets, Hyperdrive, D1, Workflows, sandbox and AI Gateway (part 1).
- Its own Neon branch and its own Helix stack on Coolify. Nothing is shared with dev or staging (manual steps M1 and M2).
- `pnpm deploy:eval`, which refuses to run without the eval database and Helix values, migrates the eval database and deploys (part 2).
- `pnpm eval:reset`, which checks it is pointed at eval, wipes every eval workspace from Postgres, wipes eval Helix except its marker node, empties the three eval R2 buckets, and seeds a new workspace, one agent and the eval account's membership. It gives every trial a new agent ID and workspace ID (part 3, "The eval agent's and workspace's IDs").
- Script sign-in with an eval account's email and password (part 5).
- A nightly GitHub Actions workflow that deploys `dev` and runs both current tasks in one promptfoo run. A `beforeEach` hook resets before every trial. The workflow uploads promptfoo's results (part 6).
- CI checks that keep the four targets apart (part 7).

### What phase 2 adds

- The broad task bank: about 20 tasks across five suites, plus tasks for Automations, Decide, meeting notes, GitHub issue sync, and Brain sync. Start from known failures and follow the [initial task bank plan](../features/evaluation-system-design.md#initial-task-bank).

### What phase 3 adds

- The test company in `packages/eval-fixtures`: people, teams, projects, tasks, meetings, documents and decisions, with fixed IDs and dates relative to the run date (part 3).
- Brain seeding with precomputed vectors from Workers AI `@cf/baai/bge-small-en-v1.5`, and a check that refuses any other model (decision 5).
- New evals of the context system that read the company's data.

### Decided

- **Decisions 1, 2 and 4:** deploy at the start of the run, sign in once per run, and restrict the runner to the eval Worker and loopback.
- **Decisions 6, 7 and 9:** disable PostHog, keep the scheduled jobs for now, and share the workspace slug rule in the deploy target module.
- **Decisions 17 and 18:** report safe causes; both read-only store checks retry twice, with a 500 ms delay, only for retryable errors.
- **Decision 19:** the uploaded brief uses a code gate and Jev with pass, fail, and unsure thresholds.
- **Decision 8:** a new agent ID for every trial.
- **Decision 10:** reset before every trial.
- **Decision 11:** the reset runs in a promptfoo `beforeEach` hook that never throws. A failed reset marks only its own trial `invalid`.
- **Decision 12:** the issue-run task runs through promptfoo, like the chat task.
- **Decision 13:** every reset empties the three eval R2 buckets. Leftover Durable Object storage is accepted for now.
- **Decision 14:** a new workspace ID for every trial, so a late Brain write-back cannot reach the next trial.
- **Decision 15:** the eval database's full Neon host names and database name are pinned in `deploy-targets.mjs`, with `sslmode=require` and no target-changing options.
- **Decision 16:** the eval Helix host is pinned by its SHA-256 in `deploy-targets.mjs`, over https on port 443 with no credentials, path, query or fragment.

### Owned by the evals team

- **Decision 5:** decide whether to seed the Brain directly with precomputed vectors or use Garden's upload path. The direct seed proposal and embedding-model warning above are the starting point. Record the decision here.

Read each decision's entry for the reason.

### Still open

- **Two repeats not proved:** Done-when check 10 has not been run on the eval target. `packages/evals/promptfooconfig.yaml` now repeats the uploaded brief task three times, so the next Evals run can prove it. Run 50740238954 had one repeat of each of two different tasks, so it does not prove that two repeats of one task get separate IDs.
- **Step timeout margin not set from measurements:** decision 12's margin is still the five-minute starting value, `STEP_MARGIN_MS = 300_000` (`packages/evals/src/promptfoo/nightly-config.ts:12`). Across the 16 trials in the eight Evals runs from 16 to 21 Dec 2026 that reached a reset, resets took 9,987 to 15,768 ms. Someone still needs to set the margin from these measurements.
- **Queued forever:** an issue run whose workflow fails before its first turn stays queued. [PR #612](https://github.com/Flow-Research/garden/pull/612) fixed the cause that exposed this behavior, missing agent permissions, but it did not fix the stuck status. Nothing moves the run to a failed state.

The first fully green run was Evals run 50740238954 on 21 Dec 2026.

### Where things live

- **This spec:** `docs/specs/eval-copy.md`.
- **The eval runner and tasks:** `packages/evals` on dev, from PR #263. Design doc: `docs/features/evaluation-system-design.md`.
- **Reset hook:** `packages/evals/src/promptfoo/reset-hook.ts` (new).
- **Reset, seed and fixtures:** `packages/eval-fixtures` (new).
- **Deploy target names:** `deploy-targets.mjs`. Resources are declared in `alchemy.run.ts`. CI checks live in `scripts/verify-deploy-config.mjs`.
- **Workflow:** `.github/workflows/evals.yml` (new).
- **Secrets:** the GitHub environment `eval`. The full list is in "What Samuel must do by hand", step M5 and step M3. Samuel owns the Cloudflare, Neon, Coolify and GitHub access, and changes to secrets go through him.
- **Reports:** promptfoo's JSON and HTML results in the GitHub Actions artifact of each run, kept 30 days.

### First steps for phase 3

1. Read "What is true today" and parts 3 and 4 of this spec.
2. Run one nightly workflow by hand and read promptfoo's results. Check each trial's reset time and the total nightly run time (Done-when check 9).
3. Design the company within the sizes in part 3. Keep every date as an offset and every agent reference as `EVAL_AGENT`.
4. Write the vector script. It calls Workers AI with `WORKERS_AI_MODEL` and stores the model name next to the vectors.
5. Extend the seed in `packages/eval-fixtures` and meet Done-when checks 19 and 20.
6. Write the first context-system eval against that data.
