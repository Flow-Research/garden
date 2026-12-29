---
title: Eval environment
description: The isolated eval deploy target that Garden's evals run against, and the checks that keep it apart from dev and staging.
status: current
owner: "@Umoren"
last_reviewed: 2026-12-24
---

Design: [Spec: an `eval` deploy target for Garden's evals](https://github.com/Flow-Research/garden/blob/dev/docs/specs/eval-copy.md). Decision: [Isolated eval deploy target](../../decisions/2026-12-eval-deploy-target.md).

## What the feature does

Garden's evals give Garden real tasks through its public APIs and score the results. They run against `garden-eval`, a fourth deploy target with its own Worker, Cloudflare resources, Neon branch and Helix stack. A maintainer deploys the current `dev` commit to it from the **Evals** GitHub Actions workflow.

The deploy target and the reset command are available. The reset checks all store identities, wipes the eval stores, and seeds a fresh workspace, agent and owner membership. The seeded agent receives `DEFAULT_AGENT_PERMISSIONS`, matching agents created by the app, and the reset verifies that value. The nightly workflow calls this command before each trial.

Eval has no Brain drain cron. An owner or admin can call the eval workspace’s Brain sync drain route to process one batch of approved decisions after syncing that workspace. Reset removes publication jobs before their proposals. The reset test verifies that both row counts reach zero.

Reset refusals report the failed check and a classified cause. The classifier does not include raw Helix errors because their messages and details can include the Helix URL. The database check retries connection failures up to two times. The Helix marker read retries network failures and HTTP 429 or 5xx responses up to two times. Each retry waits 500 ms. Authentication failures and other safety refusals stop without a retry.

## Why it works this way

- **Nothing is shared with dev or staging.** An eval writes issues, chats, documents and Brain notes. A shared database or Helix stack would mix test data with the team's real data. Each eval resource has its own name in `deploy-targets.mjs`, and `scripts/verify-deploy-config.mjs` fails CI if two targets share one.
- **The deploy proves it has the eval database before it migrates.** `deploy-targets.mjs` pins the database identity: the direct and pooled host names of Neon endpoint `ep-billowing-mode-abiagx2w` and the database name `garden-eval`. A URL with another host, a host list, no `sslmode=require` or stronger, or a query option that can redirect the connection is refused. A second guard refuses any database that holds a workspace whose slug is outside the reserved `garden-eval` and `garden-eval-` namespace. Comparing against dev's URL was rejected because the eval environment does not hold dev's URL.
- **The deploy proves it has the eval Helix.** `deploy-targets.mjs` pins the eval Helix host by its SHA-256, not by name, because the address contains the IP of a server that also runs production and the repo is public. `helixUrlRefusal` accepts only an https URL on port 443 with no credentials, path, query or fragment whose host hashes to the pin. Refusals name the failed rule and never print the URL.
- **The eval AI Gateway uses authentication.** Cloudflare rejects new gateways without authentication (error 7001), and authentication cannot be turned off later. `deploy-targets.mjs` enables it only for eval. Existing staging, dev and preview gateways keep their current setting. Worker calls through the AI binding are pre-authenticated; HTTP callers need a `cf-aig-authorization` token.
- **The two guards live in one place.** `packages/eval-fixtures` owns them. A root script cannot import a workspace package, so `scripts/deploy-eval.mjs` starts `packages/eval-fixtures/src/check-database.ts` with `node --import tsx`. The reset calls the same functions.
- **GitHub Actions deploys eval, not Workers Builds.** `eval.branch` is `null`, so `scripts/deploy-ci.mjs` never selects it. Deploying at the start of a run lets the report name the exact `dev` commit it tested.

## Scope

In scope:

- the `eval` entry in `deploy-targets.mjs` and `helixEnvForTarget`;
- `pnpm deploy:eval` and its guards;
- the scheduled and manual **Evals** workflow, with a health check and a report for each task;
- the database checks, Helix marker, and per-trial reset and minimal seed.

Out of scope here, and specified in the spec:

- the test company and Brain seeding (phase 3).

## What the user sees

1. A maintainer opens **Actions > Evals > Run workflow** on `dev`.
2. The workflow deploys `dev` to `garden-eval`, then calls `/api/health` up to 5 times, 10 seconds apart.
3. A refused deploy stops before `deploy:migrate` and prints the rule that failed, never the connection string.

## Where it lives

- `deploy-targets.mjs`: the `eval` target, the pinned database identity, the pinned Helix host hash (`helixHostSha256`), `helixUrlRefusal` and `helixEnvForTarget`.
- `scripts/deploy-eval.mjs`: the deploy script.
- `packages/eval-fixtures/src/database-identity.ts`: `checkEvalDatabaseUrl`.
- `packages/eval-fixtures/src/workspace-guard.ts`: `checkOnlyEvalWorkspaces`.
- `packages/eval-fixtures/src/check-database.ts`: the command the deploy script starts.
- `packages/eval-fixtures/src/reset-guards.ts`: verifies deployment and store identity before the reset can write.
- `.github/workflows/evals.yml`: the workflow.

## Run the nightly suite

**Evals** deploys `dev` at 02:00 UTC or on demand. It signs in once, runs the issue status, waiting run and uploaded brief tasks in one Promptfoo process, and resets the stores before each trial. GitHub Actions uploads JSON and HTML reports and the deployed commit timing even when a trial fails. A poisoned run skips later trials when earlier work may still be active. Each trial report carries `cleanupUnconfirmed`, which is true when Garden never confirmed that run had stopped. Set the manual workflow's **reset** input to false for a deploy and health check only.

The uploaded brief task runs three times because the model words its answer differently each time. The issue status and waiting run tasks run once. Every trial must pass: one failed or invalid trial fails the run. The GitHub run page shows a table with each task's verdict under that rule, its passed, failed and invalid trials, the slowest graded trial, and the time limit.

| Limit | Value | Reason |
| --- | --- | --- |
| One trial | 240 s, `GARDEN_EVAL_DEADLINE_MS` | The most that any task can have. Three graded issue status trials took 42 to 56 s, too few to set a shorter limit. |
| One uploaded brief trial | 90 s, `deadlineMs` in the task | Three times the slowest of 10 graded trials in Evals runs from 16 to 22 Dec 2026, which took 17 to 30 s. The factor of three is a judgment call. 7 of the 10 passed; `chat-tasks.ts` names the runs. |
| The whole job | 60 min, `timeout-minutes` in `evals.yml` | Promptfoo writes its report only when it ends. Before it signs in, the runner checks that every trial at its full step cap, plus sign-in and sign-out, fits in the job after the longest measured setup, 187 s. |

No limit stops Promptfoo in the middle of a trial, so each trial finishes its own cancel and records the result. If the budget check fails, the runner stops before sign-in with a message naming the worst case and the time the job allows.

When a chat trial reaches its limit, the runner sends Garden a cancel and waits one poll interval for Garden to end the turn. If Garden does not end it, the cancel is unconfirmed and every later trial in that run is marked invalid, because earlier work may still be active.

The uploaded brief grader first checks that the answer contains the expected owner and date, in an accepted date format, and no other written date. If that check passes, Jev grades whether both facts are plain, correct, and current. The grader requires model version `jev-1.13.0`. A score of `0.7` or higher passes. A score of `0.1` or lower fails. A score between those values makes the trial invalid with `grader_unsure`. Jev errors, invalid responses, or another model version make the trial invalid with `grader_unavailable`. Reports keep each Jev score and model version in the check details.

The waiting run task (`durability.waiting-run-resumes-once`) checks that a run waiting for an answer resumes once. The agent must ask for a launch code. The runner posts one comment with a new code through the comment API, then watches the same run. The trial passes when the run succeeds, resumes exactly once after the reply, stays the only run on the issue, and creates a work product that contains the code.

| After the reply | Outcome |
| --- | --- |
| The run still waits at the deadline | `failed` |
| The run resumes twice, or a second run exists | `failed` |
| The run ends in another status, asks again, or ignores the code | `failed` |
| The run resumed once but is still running at the deadline | `invalid` |

The trial is also `invalid` when the agent never asks, Garden refuses the reply, or the stored events are incomplete. The runner caps the question phase at half of the trial deadline. Posting the reply and observing the resume share the remaining time. The reply must finish before the reserved time for the final status read and run list. A reply that times out leaves the trial invalid and cleanup unconfirmed. It identifies resumes by the `Run resumed` event text and counts a retried Workflow turn once. Older events without a turn number still count individually. The runner reserves time for a fresh final status read and for the run list. It gives cleanup up to 20 seconds to confirm a stop, and flags cleanup as unconfirmed if the trial found a duplicate run. If that text changes, a run that succeeds becomes `invalid` with `resume_event_missing`. The task sends one reply. It does not cover two replies sent close together.

## Reset a trial

Run `GARDEN_DEPLOY_TARGET=eval node scripts/run-with-root-env.mjs pnpm eval:reset --dry-run --task <task-id> --repeat 1` to check the eval stores and count records without deleting them. The Helix stack must be marked first with `pnpm --filter @garden/eval-fixtures mark-helix`. The marker command accepts an empty eval graph, or the existing valid marker. Remove `--dry-run` to perform the reset with the same guards. The successful reset prints one JSON line with the workspace and agent IDs and reset timing.

The nightly runner requires `GARDEN_EVAL_BASE_URL`, `GARDEN_EVAL_EMAIL`, `GARDEN_EVAL_PASSWORD`, `EVAL_SUITE_DEADLINE_MS`, `EVAL_SIGN_IN_DEADLINE_MS` and `EVAL_SIGN_OUT_DEADLINE_MS`; the workflow sets the deadlines. It signs out after the eval and checks that the original session no longer exists. To check the live sign-out path without printing credentials or cookies, run `GARDEN_EVAL_BASE_URL="$(gh variable get GARDEN_EVAL_BASE_URL --env eval)" node --env-file=.env --experimental-strip-types packages/evals/scripts/check-sign-out.ts`. The check needs only the base URL, email and password; its two deadlines default to 15 s. It prints only the sign-in status, sign-out status and whether the session is gone. The uploaded brief grader also requires `EVAL_CLOUDFLARE_AI_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token needs Workers AI Read access. To check all 14 Jev cases, run `node --env-file=.env --experimental-strip-types packages/evals/scripts/check-jev-grader.ts`. It prints each case ID and its pass, fail, unsure, or `invalid (<reason>)` verdict. An invalid verdict means Jev is unreachable or returned an unusable result.

## Data and permissions

The deploy reads the `organization` table of the eval database and then migrates it. It writes nothing else outside Alchemy's own resources. CI secrets for the nightly workflow live in the GitHub `eval` environment, limited to the `dev` branch. This includes `EVAL_CLOUDFLARE_AI_TOKEN`, which has Workers AI Read access. The workflow has no `pull_request` trigger, so forks cannot reach them.

## How to verify it

- `pnpm verify:deploy-config` checks the target list, unique names, the eval branch, the eval scripts, the eval Helix pin, `helixEnvForTarget` refusals and the workflow's triggers.
- `pnpm --filter @garden/eval-fixtures test` covers every database refusal and every Helix URL refusal, runs the workspace guard against a test Postgres, and runs `scripts/deploy-eval.mjs` to check it stops before `deploy:migrate`.
- The same suite runs the Postgres wipe twice against a test Postgres, with rows in every table whose foreign key can block the organization delete, and checks the database catalog for any new such key. It also covers the paged R2 wipe and every reset refusal.
- With `GARDEN_ITEST_HELIX=1` and an empty local Helix on port 6968, `src/helix-wipe.helix.test.ts` seeds real nodes and edges, then proves that a Helix without the marker is refused untouched, the marker reads back with both properties, `dropAllHelix` leaves no edge or data node and keeps the marker, and a wipe stopped after the edge drop finishes. CI runs it against its Helix service. It refuses a Helix that already holds data, so do not point it at the `pnpm offline:up` volume with dev data.
- After the first deploy, `curl -fsS <eval URL>/api/health` returns 200.

## Gaps and follow-up

- The first full nightly run on the dedicated target must verify both task reports and sign-out.
- The reset's dry run and first real run on the eval stack are manual. The URL guards refuse every host except the pinned eval ones, so no test can run the whole `reset.ts` end to end.
- The end-to-end path where a pinned-host URL reaches a database with a non-eval workspace runs only on the real eval branch. Tests cover the workspace guard against a test Postgres.
