---
title: Brain sync of people, teams, tasks and projects
description: How changes to Garden's people, teams, issues and projects reach the Brain through a Postgres outbox.
status: current
owner: '@samuelumoren'
last_reviewed: 2026-12-14
---

Related issues [#528](https://github.com/Flow-Research/garden/issues/528) and [#560](https://github.com/Flow-Research/garden/issues/560).

## What the feature does

The Brain holds a short copy of every person, team, task (issue) and project in a workspace, so meetings and decisions can link to them, search can find them, and agents can see them. When Ada creates "Ship invoice export" on the Payments team and assigns it to Bola, the Brain gets a Task copy scoped to Payments, linked `BELONGS_TO` the Payments Team copy and `ASSIGNED_TO` Bola's Person copy. Saves never wait for the Brain. A drain a few seconds later catches the Brain up.

## How a change travels

1. A Postgres trigger on `user` (name), `member`, `team`, `team_member` (people only), `issue` or `project` upserts one note in `brain_sync_outbox` in the same transaction as the change. The note names the entity, not the change. Repeated edits to one entity raise the note's `version` instead of adding rows. Updates to columns the Brain does not hold, such as `active_run_id`, `position` and `source_summary`, enqueue nothing.
2. The drainer claims due notes in batches with `FOR UPDATE SKIP LOCKED` and a lease, so two drains never work on one note. It keeps claiming until nothing is due or 60 seconds have passed. The 60-second budget sits well inside the 600-second lease, and the next drain continues where this one stopped.
3. For each note, a writer reads the current Postgres row and makes the Brain match. A missing row deletes the copy and its links with `deleteItemByKey`. Writers run at most 4 at a time.
4. A note is deleted only if its `version` and lease token are unchanged. An edit that arrives during the write keeps the note for the next drain.

| Kind    | Key                 | Copy                                                                 | Links set by comparison                               |
| ------- | ------------------- | -------------------------------------------------------------------- | ----------------------------------------------------- |
| Person  | `user:<user id>`    | Name, org scope, through `writeBrainPerson`                          | `MEMBER_OF` each team                                 |
| Team    | `team:<team id>`    | Name, description, team scope                                        | None                                                  |
| Task    | `task:<issue id>`   | Title, description, status, agent assignee; team scope or org scope  | `BELONGS_TO`, `ASSIGNED_TO`, `SUBTASK_OF`, `PART_OF`  |
| Project | `project:<id>`      | Title, description, org scope                                        | None                                                  |

A user who leaves the workspace keeps their Person copy and loses every `MEMBER_OF` link. A link target that can never exist, an assignee who left the workspace or a parent issue in another workspace, is left out and logged once as `brain_sync.link_skipped`. Each writer takes a transaction-level advisory lock for its own copy and for every copy it links to, and holds them while Helix answers, so no two writers create the same copy. It takes all of them at the start of its transaction, sorted by key, so two writers that share a team or a parent task never wait on each other in a cycle (Postgres error `40P01`).

## Failures

Every failure is retried and logged as `brain_sync.write` with `outcome: failed`, an `error_type` and a `code`. A `HelixError` also logs its HTTP `status`. A failed note waits `min(2^attempts, 30)` minutes. After 10 attempts each failure also logs `brain_sync.stuck`. If Helix is down, saves keep working, the outbox grows by at most one row per changed entity, and the Brain catches up when Helix returns. Each drain logs one `brain_sync.drain` with the number of batches, the claimed, done, retried and skipped counts, and the p50 and max `pg_hold_ms`.

## Cadence

A change reaches the Brain within about 5 seconds of the save on `staging` and `dev`. The `BrainSyncTicker` Durable Object drains the outbox, waits `brainSyncTickSeconds` (2 seconds), and drains again. Two seconds of waiting plus about 3 seconds for one write meets the 5-second goal. Because each drain runs until the outbox is empty, the ticker has one interval, not separate busy and idle ones. The ticker uses an Agents SDK interval schedule, which sets the next run after a drain ends, also when it fails, so drains never overlap and a failure never stops the ticker.

`brainSyncCron` in `deploy-targets.mjs` stays as the backstop: every minute on `staging` and `dev`. Each cron run first makes sure the ticker is scheduled, then drains. After a deploy, or if the ticker's schedule is lost, the next cron run restores it and logs `brain_sync.ticker_armed`. A broken ticker costs at most a minute of latency, never data. The ticker and the cron keep the Neon compute awake on both targets. If that cost becomes a problem, raise `brainSyncTickSeconds` for the target.

`preview` and `eval` have neither a ticker nor a cron. Preview is a disposable target with its own Postgres database. On `eval`, owners and admins call `POST /api/workspaces/:id/brain-sync/drain` to drain one batch of their workspace, so runs stay repeatable. That route does not exist on other targets. `scripts/verify-deploy-config.mjs` refuses a target without either field, a drain or ticker on `preview` or `eval`, a ticker without a cron, and a cron with no job.

## Known gaps

- Deleting a workspace leaves its Brain items. The drainer deletes the workspace's leftover notes without writing the Brain.
- Existing rows need the one-time copy: `node scripts/brain-sync-backfill.mjs` (dry run by default, `--apply` to fill the outbox).

## Where it lives

Outbox schema `packages/db/src/schema/brain-sync.ts`; triggers `packages/db/drizzle/0077_brain_sync_triggers.sql`; writers and drainer `apps/web/src/lib/server/brain-sync/`; ticker `apps/web/src/lib/server/brain-sync/ticker.ts`; cron wiring `apps/web/src/server.ts` and `alchemy.run.ts`. See the [decision record](../../decisions/2026-12-brain-sync-ticker.md). See [Brain item types](./brain-item-types.md).
