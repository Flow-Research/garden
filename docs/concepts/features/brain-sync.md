---
title: Brain sync of people, teams, tasks and projects
description: How changes to Garden's people, teams, issues and projects reach the Brain through a Postgres outbox.
status: current
owner: '@samuelumoren'
last_reviewed: 2026-12-11
---

Related issue [#528](https://github.com/Flow-Research/garden/issues/528).

## What the feature does

The Brain holds a short copy of every person, team, task (issue) and project in a workspace, so meetings and decisions can link to them, search can find them, and agents can see them. When Ada creates "Ship invoice export" on the Payments team and assigns it to Bola, the Brain gets a Task copy scoped to Payments, linked `BELONGS_TO` the Payments Team copy and `ASSIGNED_TO` Bola's Person copy. Saves never wait for the Brain. A scheduled drain catches the Brain up.

## How a change travels

1. A Postgres trigger on `user` (name), `member`, `team`, `team_member` (people only), `issue` or `project` upserts one note in `brain_sync_outbox` in the same transaction as the change. The note names the entity, not the change. Repeated edits to one entity raise the note's `version` instead of adding rows. Updates to columns the Brain does not hold, such as `active_run_id`, `position` and `source_summary`, enqueue nothing.
2. The drainer claims due notes with `FOR UPDATE SKIP LOCKED` and a lease, so two drains never work on one note.
3. For each note, a writer reads the current Postgres row and makes the Brain match. A missing row deletes the copy and its links with `deleteItemByKey`. Writers run at most 4 at a time.
4. A note is deleted only if its `version` and lease token are unchanged. An edit that arrives during the write keeps the note for the next drain.

| Kind    | Key                 | Copy                                                                 | Links set by comparison                               |
| ------- | ------------------- | -------------------------------------------------------------------- | ----------------------------------------------------- |
| Person  | `user:<user id>`    | Name, org scope, through `writeBrainPerson`                          | `MEMBER_OF` each team                                 |
| Team    | `team:<team id>`    | Name, description, team scope                                        | None                                                  |
| Task    | `task:<issue id>`   | Title, description, status, agent assignee; team scope or org scope  | `BELONGS_TO`, `ASSIGNED_TO`, `SUBTASK_OF`, `PART_OF`  |
| Project | `project:<id>`      | Title, description, org scope                                        | None                                                  |

A user who leaves the workspace keeps their Person copy and loses every `MEMBER_OF` link. A link target that can never exist, an assignee who left the workspace or a parent issue in another workspace, is left out and logged once as `brain_sync.link_skipped`. Each writer takes a transaction-level advisory lock and holds it while Helix answers, so no two writers create the same copy.

## Failures

Every failure is retried and logged as `brain_sync.write` with `outcome: failed`, an `error_type` and a `code`. A `HelixError` also logs its HTTP `status`. A failed note waits `min(2^attempts, 30)` minutes. After 10 attempts each failure also logs `brain_sync.stuck`. If Helix is down, saves keep working, the outbox grows by at most one row per changed entity, and the Brain catches up when Helix returns. Each drain logs `brain_sync.drain` with claimed, done, retried and skipped counts and the p50 and max `pg_hold_ms`.

## Cadence

`brainSyncCron` in `deploy-targets.mjs` sets the drain per target: every minute on `staging`, every 30 minutes on `dev`, none on `preview` (it shares the live Postgres origin) or `eval`. `scripts/verify-deploy-config.mjs` refuses a target without the field, a drain on `preview` or `eval`, and a cron with no job. On `eval`, owners and admins call `POST /api/workspaces/:id/brain-sync/drain` to drain their workspace once. That route does not exist on other targets.

## Known gaps

- Deleting a workspace leaves its Brain items. The drainer deletes the workspace's leftover notes without writing the Brain.
- Existing rows need the one-time copy: `node scripts/brain-sync-backfill.mjs` (dry run by default, `--apply` to fill the outbox).

## Where it lives

Outbox schema `packages/db/src/schema/brain-sync.ts`; triggers `packages/db/drizzle/0077_brain_sync_triggers.sql`; writers and drainer `apps/web/src/lib/server/brain-sync/`; cron wiring `apps/web/src/server.ts` and `alchemy.run.ts`. See [Brain item types](./brain-item-types.md).
