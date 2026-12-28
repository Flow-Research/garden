---
title: Deploy targets
description: The Garden deploy targets, the scripts that deploy each one, and the Cloudflare Workers Builds triggers that run them.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-07
---

Garden deploys with Alchemy. `alchemy.run.ts` declares the resources. `deploy-targets.mjs` names them per target. `scripts/deploy-ci.mjs` picks the target in Cloudflare Workers Builds. To deploy, see [Deploy Garden](../guides/operate/deploy.md).

## Targets

| Target    | Branch      | Alchemy stack       | Alchemy stage | Worker           | Tail Worker            | `ENVIRONMENT` | Runs migrations |
| --------- | ----------- | ------------------- | ------------- | ---------------- | ---------------------- | ------------- | --------------- |
| `staging` | `main`      | `garden-production` | `production`  | `garden-staging` | `garden-staging-tail`  | `production`  | Yes             |
| `dev`     | `dev`       | `garden-dev`        | `dev`         | `garden-dev`     | `garden-dev-tail`      | `development` | Yes             |
| `preview` | Manual only | `garden-preview`    | `preview`     | `garden-preview` | `garden-preview-tail`  | `development` | Yes             |
| `eval`    | Manual only (GitHub Actions) | `garden-eval` | `eval` | `garden-eval` | `garden-eval-tail` | `development` | Yes |

Each target also sets `brainSyncCron`, the Brain sync drain schedule ([Brain sync](../concepts/features/brain-sync.md)). The field is required; `null` means no drain cron. `scripts/verify-deploy-config.mjs` enforces it. The Worker receives the target key as `DEPLOY_TARGET`.

| Target    | `brainSyncCron`  |
| --------- | ---------------- |
| `staging` | `* * * * *`      |
| `dev`     | `*/30 * * * *`   |
| `preview` | `null`           |
| `eval`    | `null`           |

The `staging` target keeps the `garden-production` stack and `production` stage so that Alchemy keeps ownership of the existing resources.

## Resources per target

| Resource                 | `staging`                                 | `dev`                                 | `preview`                                 | `eval` |
| ------------------------ | ----------------------------------------- | ------------------------------------- | ----------------------------------------- | --- |
| `FILES` bucket           | `garden-files-staging`                    | `garden-files-dev`                    | `garden-files-preview`                    | `garden-files-eval` |
| `BRAIN_FILES` bucket     | `org-brain`                               | `org-brain-dev`                       | `org-brain-preview`                       | `org-brain-eval` |
| Hyperdrive               | `garden-database-staging`                 | `garden-database-dev`                 | `garden-database-preview`                 | `garden-database-eval` |
| `EXECUTOR_DB` (D1)       | `harnessy-connectors`                     | `harnessy-connectors-dev`             | `harnessy-connectors-preview`             | `harnessy-connectors-eval` |
| `EXECUTOR_BLOBS` bucket  | `harnessy-connectors-blobs`               | `harnessy-connectors-blobs-dev`       | `harnessy-connectors-blobs-preview`       | `harnessy-connectors-blobs-eval` |
| `RUN_WORKFLOW`           | `garden-run-workflow-staging`             | `garden-run-workflow-dev`             | `garden-run-workflow-preview`             | `garden-run-workflow-eval` |
| `DECIDE_ANALYSIS_WORKFLOW` | `garden-decide-analysis-workflow-staging` | `garden-decide-analysis-workflow-dev` | `garden-decide-analysis-workflow-preview` | `garden-decide-analysis-workflow-eval` |
| `GITHUB_REPO_IMPORT_WORKFLOW` | `garden-github-repo-import-workflow-staging` | `garden-github-repo-import-workflow-dev` | `garden-github-repo-import-workflow-preview` | `garden-github-repo-import-workflow-eval` |
| Sandbox container        | `garden-web-sandbox-staging`              | `garden-web-sandbox-dev`              | `garden-web-sandbox-preview`              | `garden-web-sandbox-eval` |
| AI Gateway               | `garden-staging`                          | `garden-dev`                          | `garden-preview`                          | `garden-eval` |
| Empty buckets on destroy | No                                        | No                                    | Yes                                       | Yes |

The `staging` target reads its Postgres origin from `DATABASE_URL`. The `dev` target reads `DEV_DATABASE_URL`, the `preview` target reads `PREVIEW_DATABASE_URL`, and the `eval` target reads `EVAL_DATABASE_URL`. Each target's script fails if its variable is unset instead of falling back to another target's database. `databaseEnvForTarget` in `deploy-targets.mjs` also refuses a preview URL that names the same Postgres server as `DATABASE_URL`, `DEV_DATABASE_URL`, or `EVAL_DATABASE_URL`, and `alchemy.run.ts` runs the same check before declaring resources. Preview has its own disposable Postgres database and credentials as well as its own Cloudflare resources and Executor storage.

The `eval` target reads `EVAL_DATABASE_URL`, `EVAL_HELIX_URL` and `EVAL_HELIX_API_KEY`. It shares no database, Helix stack or Cloudflare resource with another target. `deploy-targets.mjs` pins its database identity: the direct and pooled host names of Neon endpoint `ep-billowing-mode-abiagx2w` (`eu-west-2`) and the database name `garden-eval`. It pins the eval Helix host by SHA-256 only (`helixHostSha256`), so the address stays out of the repo. `scripts/deploy-eval.mjs` refuses any other database before it migrates. See [Eval environment](../concepts/features/eval-environment.md).

## Scripts

These scripts are in the root `package.json`.

| Script                   | Runs                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| `deploy`                 | `pnpm typecheck`, then `deploy:migrate`, then `deploy:alchemy`.                               |
| `deploy:migrate`         | `pnpm --filter @garden/db db:migrate`                                                         |
| `deploy:alchemy`         | `alchemy deploy --stage production --yes` with `GARDEN_DEPLOY_TARGET=staging`.               |
| `deploy:dev`             | `pnpm typecheck`, then `scripts/deploy-dev.mjs`: requires `DEV_DATABASE_URL`, runs `deploy:migrate` against it, then `deploy:dev:alchemy`. |
| `deploy:dev:alchemy`     | `alchemy deploy --stage dev --yes` with `GARDEN_DEPLOY_TARGET=dev`.                           |
| `deploy:preview`         | `pnpm typecheck`, then `scripts/deploy-preview.mjs`: requires `PREVIEW_DATABASE_URL`, refuses a server shared with staging, dev, or eval, runs `deploy:migrate` against it, then `deploy:preview:alchemy`. |
| `deploy:preview:alchemy` | `alchemy deploy --stage preview --yes` with `GARDEN_DEPLOY_TARGET=preview`.                   |
| `deploy:eval`            | `pnpm typecheck`, then `scripts/deploy-eval.mjs`: requires the eval database and Helix values, runs the eval database checks, checks `EVAL_HELIX_URL` against the pinned host hash, then `deploy:migrate` and `deploy:eval:alchemy`. |
| `deploy:eval:alchemy`    | `alchemy deploy --stage eval --yes` with `GARDEN_DEPLOY_TARGET=eval`.                         |
| `destroy:preview`        | `alchemy destroy --stage preview --yes` with `GARDEN_DEPLOY_TARGET=preview`.                  |
| `deploy:ci`              | `node scripts/deploy-ci.mjs`                                                                  |
| `verify:deploy-config`   | `node scripts/verify-deploy-config.mjs`. Checks the deploy configuration. Runs in `.github/workflows/ci.yml`. |

Every Alchemy script also sets `ALCHEMY_TELEMETRY_DISABLED=1`.

## `deploy:ci` branch dispatch

`scripts/deploy-ci.mjs` reads `WORKERS_CI_BRANCH`:

| `WORKERS_CI_BRANCH` | Result                                 |
| ------------------- | -------------------------------------- |
| `main`              | Runs `pnpm run deploy` (staging).       |
| `dev`               | Runs `pnpm run deploy:dev`.             |
| Any other branch    | Prints `Skipping automatic deployment` and exits 0. Workers Builds never deploys `eval`. |
| Unset               | Fails.                                 |

## Workers Builds triggers

Cloudflare Workers Builds has a production trigger and a non-production trigger for `Flow-Research/garden`. Both use root directory `/apps/web`. These settings live in the Cloudflare dashboard, not in the repository.

| Trigger        | Branches            | Build command                      |
| -------------- | ------------------- | ---------------------------------- |
| Production     | `main`              | `cd ../.. && pnpm run deploy`      |
| Non-production | Every other branch  | `cd ../.. && pnpm run deploy:ci`   |

Build secrets are set separately on each trigger. Turning on non-production builds copies plain variables only. Cloudflare stores the GitHub repository id. After a repository transfer or replacement, reconnect the trigger. See the Cloudflare [Workers Builds configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/).

## Migrations in CI

The `Verify migrations` job in `.github/workflows/ci.yml` runs `pnpm --filter @garden/db db:check` and then applies the checked-in migrations with the same runner that the staging deploy uses.
