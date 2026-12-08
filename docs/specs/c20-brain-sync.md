# C20: Keep the Brain in sync with Garden's database

Status: draft GitHub issue. Not opened.
Owner: Samuel.
Read against `dev` at `dbb9bd58` (docs(evals): spec for the eval deploy target, #520). Open PRs read: #518 (meeting source), #521 (eval deploy target), #522 (projects).

## Why

People, teams, projects and tasks live in Postgres. The Brain needs a short copy of each one so that meetings and decisions can link to them, search can find them, and agents can see them. Today none of these copies exist. The shared Person writer (`writeBrainPerson`) is on `dev`, but nothing outside its own test calls it. Open PR #518, the Google Calendar meeting source, is its first caller.

Take one task. Ada creates "Ship invoice export" on the Payments team and assigns it to Bola. The Brain should then hold a Task item labelled "Ship invoice export", scoped to the Payments team, with a `BELONGS_TO` link to the Payments Team item and an `ASSIGNED_TO` link to Bola's Person item. When Ada moves the task to the Billing team, the `BELONGS_TO` link must move and the scope must change. When she deletes the task, the item and every link must go. If Helix is down when she does any of this, her save must still succeed at once, and the Brain must catch up later without anyone noticing.

The question this spec answers: how does every change to those four kinds of record reach the Brain, without losing any, without slowing down the save, and without paying for an idle database?

## Decisions already made

These were approved on the first draft and are written into the sections below.

- **Postgres triggers write the outbox.** This is an approved exception to `AGENTS.md:34` ("Do not hand-write raw schema SQL"), for the trigger functions only. The outbox table stays in Drizzle and is generated with `db:generate`. The trigger functions go in a migration created with `drizzle-kit generate --custom`.
- **A Person copy stays when its user leaves the workspace.** Its `MEMBER_OF` links are removed.
- **Writers call Helix inside the Postgres transaction**, as `writeBrainPerson` does (section 3, "Connection hold time").
- **Workspace deletion keeps its Brain items, as a known gap** (section 5).
- Cron only, with no after-save drain. Tuning numbers come from a measured local run. Removed members' leftover `team_member` rows are fixed in a separate PR. PR #522 calls nothing. Agents get no `MEMBER_OF` links until they have Brain items.
- **Drain cadence per deploy target:** production every minute, `dev` every 30 minutes, `eval` and `preview` with no cron (section 3).

## 1. What is true today

### Brain types and links

- `packages/brain/src/domain/items.ts:22` declares `BrainItemType` from `CORE_ITEM_TYPES`. Lines 76-77 add the task-only fields `taskStatus` and `assigneeAgentId`. Line 140 rejects those fields on any item whose type is not `task`.
- `packages/brain/src/domain/relationships.ts:13-44` declares the five links C20 writes, all with `originClass: 'garden'`:
  - `MEMBER_OF`: person to team
  - `ASSIGNED_TO`: task to person
  - `BELONGS_TO`: task to team
  - `SUBTASK_OF`: task to task
  - `PART_OF`: task to project
- `packages/brain/src/domain/scope.ts` has four scopes: `org`, `team` (one team id), `user`, and `members` (up to 50 user ids, PR #516). `canViewScope` checks a `ScopeViewer` of `{ teamIds, userId }`.
- `docs/concepts/features/brain-item-types.md`, "Thin-copy fields", defines what each copy holds. Line 31 lists "Sync native records through an outbox" as out of scope. C20 is that work.

### Brain service

- `addItem` (`packages/brain/src/services/Brain.ts:89`, implementation at `:1711`). With a canonical key, it looks for a node with the same `source_key` (the canonical value) in the same storage label and workspace. On a match it replaces the stored fields, including scope and task fields (`:1762-1773`). Without a key, every call creates a new node.
- Thin copies are stored as `Note` nodes (`storageLabelOf`, `:804`), so every C20 key shares one namespace with every other Note key.
- `linkItems` (`:198`, implementation `:1024`) is the only place link type rules are checked. It returns `created: false` when the link already exists, so repeating it is safe.
- `unlinkItems` (`:214`, implementation `:1160`) removes one directed link and returns `removed: false` when nothing was there. Also safe to repeat.
- `neighborhood` (`:230`) reads one hop, filtered by edge and direction. C20 uses it to read which links a copy has now.
- C20 needs Helix server v0.0.21 and SDK 4.1.0 (PR #525). On v0.0.4, deleting an indexed Note without a vector fails (HelixDB #1327). The deployed Brain has run v0.0.21 since 8 Dec 2026.
- There is no function to delete a Note. The only delete is `deleteFile` (`:122`, implementation `:1537`), which only matches `File` nodes.

### Person writer

- `upsertPerson` (`packages/brain/src/services/person.ts`) writes a Person with canonical `{ type: 'user', value: 'user:<userId>' }`, label = name, `org` scope.
- `writeBrainPerson` (`apps/web/src/lib/server/brain-person.ts`) opens a Postgres transaction and takes `pg_advisory_xact_lock` on `['garden.brain-person', workspaceId, userId]`. It reads the name through `member` join `user`, returns `not_member` if the user is not in the workspace, and calls `upsertPerson` while still holding the lock. The lock exists because the Helix `source_key` index allows duplicates. The cost: one Postgres connection stays checked out until Helix answers (comment at `brain-person.ts:52`).

### Database

- `user` (`packages/db/src/schema/users.ts:4`): `name` is `not null default ''`.
- `member` (`packages/db/src/schema/workspaces.ts:67`): workspace membership, unique per `(organization_id, user_id)`, `role in (owner, admin, member)`.
- `team` (`packages/db/src/schema/teams.ts:28`): `name`, nullable `description`, cascades on workspace delete.
- `team_member` (`teams.ts:70`): exactly one of `user_id` or `agent_id`. Cascades on team delete, user delete, agent delete and workspace delete.
- `issue` (`packages/db/src/schema/issues.ts:45`): nullable `team_id` (RESTRICT on team delete), `parent_id` with `ON DELETE SET NULL`, nullable `project_id` with no foreign key on `dev`, and `assignee_type` + `assignee_id`.

### Visibility

- `packages/db/src/team-issue-visibility.ts`: owners and admins see every team issue. Anyone with a `team_member` row sees that team's issues. Issues with no team are visible to every workspace member.
- `apps/web/src/lib/server/teams.ts:301` (`listTeams`): the same rule applies to teams. A plain member sees only the teams they belong to.
- `loadBrainViewerTeamIds` (`packages/db/src/brain-viewer.ts`, #524) gives each Brain reader its teams. Owners and admins see all team items. Regular members see only their teams' items. Issue runs still read with the org audience and an empty team list on purpose.

### Existing background patterns

- `packages/server/src/issues/run-service.ts:793-850`: an issue run is queued by inserting `issue_run` rows inside the data transaction, then starting a Workflow after commit. If the start fails, `markStartFailed` records it. A 12-hour cron reconciler (`apps/web/src/lib/server/issue-run-reconciler.ts`) cleans up stale rows.
- Crons are declared twice. `alchemy.run.ts:177-179` sets `crons: ['0 */12 * * *', '0 8 * * *']` for every deployed target, with a comment saying it must match `apps/web/wrangler.jsonc:53-57`, which only local development reads. `apps/web/src/server.ts:361` maps each cron string to a job in `scheduledJobs`, and logs `scheduled.unknown_cron` for anything else.
- `deploy-targets.mjs` holds per-target metadata for `staging` (deployed from `main`, Alchemy stage `production`), `dev` and `preview`. The `eval` target does not exist there yet. It comes from PR #521.
- `scripts/verify-deploy-config.mjs` reads `alchemy.run.ts` and checks selected target fields. It knows nothing about crons per target. `brainSyncCron` and its check are new C20 work.
- There is no outbox table. `packages/db/src/inbox.ts` is the notification inbox, not an outbox.
- There are no persistent triggers in the schema or the migrations. One integration test, `apps/web/src/routes/api/-default-agent-recovery.test.ts:245, 265`, creates triggers to force a failure. Migration `0058_issue_position_fractional_index.sql` creates a temporary function that disappears when its session ends.

## 2. Every write path

Missing one write path means the Brain drifts with no error. This list was built by searching for every Drizzle `insert`, `update` and `delete` on the five tables, every Better Auth call that touches them, every foreign-key cascade, and every migration that writes them. No raw SQL writes to these tables exist outside migrations.

### `user.name`

| Path                                     | Where                                                                                                                                                                                                                                         | In our transaction? |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Profile edit, `PATCH /api/me`            | `apps/web/src/routes/api/me.ts:76`                                                                                                                                                                                                            | No transaction      |
| Sign-up, `authClient.signUp.email`       | Better Auth adapter, configured at `apps/web/src/lib/auth/instance.ts:533`                                                                                                                                                                    | Better Auth's own   |
| Google sign-in creating a user           | Better Auth adapter                                                                                                                                                                                                                           | Better Auth's own   |
| Better Auth `POST /api/auth/update-user` | Defined as `createAuthEndpoint("/update-user")` in `better-auth/dist/api/routes/update-user.mjs:14`. Reached through the auth catch-all route `apps/web/src/routes/api/auth/$.ts`. The Garden UI does not call it, but any signed-in user can | Better Auth's own   |

### `member` (workspace membership)

| Path                              | Where                                                                                                                             | Needs sync?                                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Workspace creation adds the owner | `apps/web/src/lib/server/workspaces/create-service.ts:134` (`auth.api.createOrganization`)                                        | Yes                                                                                                                |
| Invitation accepted               | `apps/web/src/lib/server/invitation-acceptance.ts:280` (`auth.api.acceptInvitation`)                                              | Yes                                                                                                                |
| Member removed                    | `apps/web/src/routes/api/workspaces/$id/members/$memberId.ts:231` (`auth.api.removeMember`)                                       | Yes                                                                                                                |
| Role change                       | `$memberId.ts:156` (`auth.api.updateMemberRole`)                                                                                  | No change to the copy. It changes who can see team copies, which `loadBrainViewerTeamIds` reads live from Postgres |
| GitHub identity                   | `apps/web/src/lib/server/workspace-members.ts:170` (`updateMemberGithubIdentity`) and `:229` (`refreshMemberGithubLoginByUserId`) | No                                                                                                                 |
| Workspace deleted                 | `organization` cascade                                                                                                            | No (out of scope)                                                                                                  |

### `team`

| Path                       | Where                                                                            |
| -------------------------- | -------------------------------------------------------------------------------- |
| Create                     | `apps/web/src/lib/server/teams.ts:488` (`createTeam`)                            |
| Rename or edit description | `teams.ts:590` (`updateTeam`)                                                    |
| Transfer owner             | `teams.ts:696` (`transferTeamOwner`). Owner is not copied, so no sync            |
| Delete                     | `teams.ts:1023` (`deleteTeam`). Refused while the team has issues (`has_issues`) |
| Workspace deleted          | `organization` cascade                                                           |

### `team_member`

| Path                                   | Where                                             |
| -------------------------------------- | ------------------------------------------------- |
| Team creation adds the owner           | `teams.ts:503`                                    |
| Add member                             | `teams.ts:797` (`addTeamMember`)                  |
| Remove member                          | `teams.ts:919` (`removeTeamMember`)               |
| Invitation with teams                  | `apps/web/src/lib/server/invitation-teams.ts:215` |
| Team, user, agent or workspace deleted | Postgres cascades on `team_member`                |

### `issue`

Inserts:

| Path                                                                                                      | Where                                              |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `createIssue` service, used by `POST /api/issues`, the agent `create_issue` tool and `create_child_issue` | `packages/server/src/issues/server.ts:1051`        |
| GitHub repository import and issue sync                                                                   | `apps/web/src/lib/server/github-issue-sync.ts:263` |

Updates that change a copied field or a link (title, description, status, assignee, team, parent, project):

| Path                                                                   | Fields                                   | Where                                                                                                                  |
| ---------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `PUT /api/issues/:id` via `updateIssueRow`                             | any, including `team_id` and `parent_id` | `apps/web/src/routes/api/issues/$id.ts:246`, `apps/web/src/lib/server/queries/issues/issue-rows.ts:36`. No transaction |
| GitHub webhook apply                                                   | title, description, status               | `apps/web/src/lib/server/github-webhook-apply.ts:236`                                                                  |
| GitHub pull request webhook                                            | status                                   | `apps/web/src/lib/server/github-webhook-pull-request.ts:302`                                                           |
| Work product review                                                    | status                                   | `apps/web/src/lib/server/work-products.ts:645`                                                                         |
| Agent proposal approval                                                | assignee                                 | `apps/web/src/lib/server/agent-proposal-request.ts:210`                                                                |
| Team member removal reassigns open issues to the owner                 | assignee                                 | `apps/web/src/lib/server/teams.ts:988`                                                                                 |
| Issue run finishing                                                    | status                                   | `packages/agent-runtime/src/issue-run-sub-agent.ts:1368`                                                               |
| `update_issue_status` tool                                             | status                                   | `packages/agent-runtime/src/agent-tools/update-issue-status.ts:109`                                                    |
| `mark_blocked` tool                                                    | status                                   | `packages/agent-runtime/src/agent-tools/mark-blocked.ts:78`                                                            |
| `create_work_product`, `revise_work_product` tools                     | status                                   | `packages/agent-runtime/src/agent-tools/create-work-product.ts:74`, `revise-work-product.ts:95`                        |
| Chat sub-agent tools: assign to member, assign to agent, change status | assignee, status                         | `packages/agent-runtime/src/chat-sub-agent-tools.ts:1257, 1376, 1472`                                                  |
| Project delete clears `project_id` (PR #522)                           | project                                  | `apps/web/src/lib/server/projects.ts` in #522                                                                          |
| Parent deleted                                                         | parent (`SET NULL`)                      | Postgres cascade                                                                                                       |

Updates that change nothing the Brain holds. The trigger skips these: `active_run_id` (`run-service.ts:482, 622, 810`, `issue-run-reconciler.ts:181`, `issue-run-sub-agent.ts:1758, 1838`, `issue-run-tool-context.ts:242`), `source_summary` (`github-issue-sync.ts:605`, `packages/server/src/issues/source-binding.ts:155, 183`), `position`, `priority`, `due_date`, `labels`.

Deletes:

| Path                                          | Where                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------- |
| `DELETE /api/issues/:id` via `deleteIssueRow` | `apps/web/src/routes/api/issues/$id.ts:370`, `issue-rows.ts:54`. No transaction |
| Workspace deleted                             | `organization` cascade                                                          |

### Migrations and scripts

| Migration                                  | Writes                                                       | Effect on the Brain                                      |
| ------------------------------------------ | ------------------------------------------------------------ | -------------------------------------------------------- |
| `0039_sloppy_morgan_stark.sql`             | `issue`                                                      | Already applied before C20. Covered by the one-time copy |
| `0054_not_null_timestamps.sql`             | `user` (`created_at`, `updated_at`), `member` (`created_at`) | None. No copied column changes                           |
| `0058_issue_position_fractional_index.sql` | `issue.position`                                             | None                                                     |
| `0072_backfill_product_tour_completed.sql` | `user` (`product_tour_completed_at`)                         | None                                                     |

All four ran before the triggers exist. A future data migration that changes a copied column will enqueue its rows automatically, because triggers fire for migrations like any other writer. No script in `scripts/` writes these tables. Test fixtures insert rows directly and will enqueue outbox rows. That is harmless in tests that never drain.

### Existing bug found on the way

Removing someone from a workspace (`auth.api.removeMember`) does not delete their `team_member` rows. Nothing in `instance.ts` hooks member removal, and `team_member.user_id` references `user`, not `member`. A removed user stays on their teams in Postgres. C20 does not copy that into the Brain (section 5). It is fixed in a separate PR (approved).

## 3. The sync mechanism: an outbox

In plain words: when a row changes, Postgres also writes a small note saying "task 42 in workspace W changed". The note and the change are saved together, so neither exists without the other. A scheduled job later reads the notes, makes the Brain match Postgres, and throws each note away only after the Brain write succeeds.

### Why triggers (approved)

A trigger is a small function that Postgres runs automatically when a row is inserted, updated or deleted. An `AFTER ... FOR EACH ROW` trigger runs once per changed row, after the change, as part of the same statement. If the trigger fails, the statement fails and nothing is saved. If the transaction rolls back, the trigger's write rolls back with it. ([CREATE TRIGGER](https://www.postgresql.org/docs/current/sql-createtrigger.html), [trigger behavior](https://www.postgresql.org/docs/current/trigger-definition.html))

Writing the note from application code was rejected for four reasons:

1. **Better Auth writes outside our transactions.** Sign-up, invitation acceptance, member removal and `update-user` write `user` or `member` through Better Auth's adapter. There is no transaction to join, and its `after` hooks run separately, so a crash between the two loses the note.
2. **Cascades are invisible to TypeScript.** Deleting a parent issue clears `parent_id` on its children. Deleting a team, user or workspace deletes `team_member` rows. No application code sees those rows change.
3. **Two of the busiest paths have no transaction.** `updateIssueRow` and `deleteIssueRow` run as single statements.
4. **There are about 30 write sites today.** Each is a place to forget, and a missed call drifts silently.

The trigger only records which entity changed. Every decision about what the Brain should hold stays in TypeScript, in the drainer.

### What each trigger records

The note does not carry the change. It carries the name of the entity that changed. The drainer reads the current Postgres row and makes the Brain match it. This makes ordering stop mattering, makes retries safe, and collapses many edits to one task into one Brain write.

| Table                  | Fires on                                                                                                                                                | Enqueues                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `user`                 | `UPDATE` when `name` changes                                                                                                                            | one `person` row per workspace in `member` for that user |
| `member`               | `INSERT`, `DELETE`                                                                                                                                      | `person` for `(organization_id, user_id)`                |
| `team`                 | `INSERT`, `DELETE`, `UPDATE` when `name` or `description` changes                                                                                       | `team` for `(workspace_id, id)`                          |
| `team_member`          | `INSERT`, `DELETE`, only when `user_id` is set                                                                                                          | `person` for `(workspace_id, user_id)`                   |
| `issue`                | `INSERT`, `DELETE`, `UPDATE` when any of `title`, `description`, `status`, `assignee_type`, `assignee_id`, `team_id`, `parent_id`, `project_id` changes | `task` for `(workspace_id, id)`                          |
| `project` (after #522) | `INSERT`, `DELETE`, `UPDATE` when `title` or `description` changes                                                                                      | `project` for `(workspace_id, id)`                       |

`UPDATE` triggers use a `WHEN (OLD.x IS DISTINCT FROM NEW.x OR ...)` clause. Postgres checks it before calling the function, so run bookkeeping (`active_run_id`), drag reordering (`position`) and `source_summary` writes cost nothing. `IS DISTINCT FROM` treats two nulls as equal, which plain `<>` does not. ([CREATE TRIGGER, `WHEN`](https://www.postgresql.org/docs/current/sql-createtrigger.html), [comparison operators](https://www.postgresql.org/docs/current/functions-comparison.html))

Agent rows in `team_member` enqueue nothing. Agents have no Brain item, and an agent assignee is stored as the `assigneeAgentId` field on the task.

### The outbox table

Defined in Drizzle (`packages/db/src/schema/brain-sync.ts`) and generated with `pnpm --filter @garden/db db:generate`.

```ts
export const brainSyncOutbox = pgTable(
  'brain_sync_outbox',
  {
    // No foreign key to organization. See "Workspace deletion" below.
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').notNull(), // 'person' | 'team' | 'task' | 'project'
    entityId: uuid('entity_id').notNull(),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    lastError: text('last_error'),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.kind, t.entityId] }),
    index('brain_sync_outbox_due_idx').on(t.nextAttemptAt),
    check(
      'brain_sync_outbox_kind_check',
      sql`${t.kind} in ('person', 'team', 'task', 'project')`,
    ),
  ],
)
```

What each column is for:

- **`(workspace_id, kind, entity_id)`** is the primary key, so there is at most one note per entity.
- **`version`** goes up by one on every change. The drainer remembers the version it read, and only deletes the note if the version is still the same. A change made during a Brain write is never lost.
- **`lease_until` and `lease_token`** mark a note as "being worked on until this time, by this drain run". Another drain run skips it until the lease runs out. The token proves which run owns the lease.
- **`attempts`, `next_attempt_at`, `last_error`** drive retries.

### What the trigger writes

```sql
insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
values ($1, $2, $3)
on conflict (workspace_id, kind, entity_id) do update
  set version = o.version + 1,
      next_attempt_at = least(o.next_attempt_at, now()),
      attempts = 0,
      last_error = null;
```

In plain words: add a note, or if one already exists, bump its version and make it due now. `ON CONFLICT ... DO UPDATE` does this as one atomic step, even when two transactions touch the same entity at once. ([INSERT, `ON CONFLICT`](https://www.postgresql.org/docs/current/sql-insert.html#SQL-ON-CONFLICT))

It deliberately leaves `lease_until` and `lease_token` alone. If a drain run is writing this entity right now, it keeps its lease. When it finishes, its delete fails the version check, it clears its lease, and the next run picks up the newer state. A new edit to an entity that was failing resets `attempts`, because the new state may succeed where the old one failed.

### Trigger function rules

Each trigger function follows these rules. They live in one hand-written migration, `packages/db/drizzle/00NN_brain_sync_triggers.sql`, created with `drizzle-kit generate --custom --name=brain_sync_triggers`. Drizzle documents this command for SQL it cannot generate. The file goes through the normal migration journal. ([Drizzle custom migrations](https://orm.drizzle.team/docs/kit-custom-migrations))

```sql
create function public.brain_sync_enqueue_issue() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (old.workspace_id, 'task', old.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  else
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (new.workspace_id, 'task', new.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  return null;
end
$$;

revoke all on function public.brain_sync_enqueue_issue() from public;

create trigger brain_sync_issue_write
  after insert or delete on public.issue
  for each row execute function public.brain_sync_enqueue_issue();
create trigger brain_sync_issue_update
  after update on public.issue
  for each row
  when (old.title is distinct from new.title
     or old.description is distinct from new.description
     or old.status is distinct from new.status
     or old.assignee_type is distinct from new.assignee_type
     or old.assignee_id is distinct from new.assignee_id
     or old.team_id is distinct from new.team_id
     or old.parent_id is distinct from new.parent_id
     or old.project_id is distinct from new.project_id)
  execute function public.brain_sync_enqueue_issue();
```

What each rule does:

- **`SECURITY INVOKER`** runs the function with the rights of whoever made the change, not the function's owner. It is the Postgres default, and stating it stops anyone changing it to `SECURITY DEFINER` without noticing. ([CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html))
- **`SET search_path = pg_catalog, pg_temp`** plus schema-qualified names (`public.brain_sync_outbox`). The function always finds the real outbox table, never a same-named table someone created in another schema. Postgres recommends a fixed search path with `pg_temp` last. ([CREATE FUNCTION, "Writing SECURITY DEFINER Functions Safely"](https://www.postgresql.org/docs/current/sql-createfunction.html#SQL-CREATEFUNCTION-SECURITY))
- **No `EXCEPTION` block.** If the outbox insert fails, the error goes up, and the user's change fails with it. A change must never commit without its note. The body is one insert into a table with no foreign keys and only the primary key and a `kind` check that the literal always passes, so a valid row has no expected way to fail.
- **Grants.** `revoke all ... from public` stops other roles calling the functions directly (Postgres grants `EXECUTE` on new functions to `PUBLIC` by default). The Worker and the migrator connect with the same `DATABASE_URL` for each target (`alchemy.run.ts` comment beside `HYPERDRIVE`), so the app role owns the table and needs no extra table grant. The migration still states `grant insert, update on public.brain_sync_outbox to current_user` so the rights a trigger needs are written down where it is defined. Open decision 1 covers the case where Garden later splits the migrating role from the app role. ([GRANT](https://www.postgresql.org/docs/current/sql-grant.html))

The `user` function inserts one row per membership with `insert ... select organization_id, 'person', new.id from public.member where user_id = new.id`, using the same conflict clause.

### Workspace deletion

I tested this on a throwaway database in the local `garden-postgres-local` container (Postgres 16.14), then dropped it. With a foreign key from `brain_sync_outbox.workspace_id` to the workspace, a trigger on a child table (`team`) tries to insert an outbox row while the workspace is being deleted in the same statement. Postgres rejects it:

```
ERROR:  insert or update on table "outbox_fk" violates foreign key constraint "outbox_fk_ws_fkey"
DETAIL:  Key (ws)=(1) is not present in table "org".
```

The whole workspace delete rolls back. Without the foreign key, the delete succeeds and leaves one leftover outbox row.

**Design choice: no foreign key on `workspace_id`.** The drainer handles leftovers. When a claimed row's workspace no longer exists in `organization`, the drainer deletes the row and writes nothing to the Brain. The Brain keeps that workspace's copies. This is a known gap (section 5). The C20 PR adds this as a real test in `packages/db/src/__tests__/brain-sync-triggers.test.ts`: create a workspace with members, a team and issues, install the triggers, delete the workspace, assert the delete succeeds, then drain and assert the leftover rows are gone.

### How notes are drained

A drain run does four things.

**1. Claim a batch.** One statement picks due notes nobody holds, and leases them:

```sql
with due as (
  select workspace_id, kind, entity_id
  from public.brain_sync_outbox
  where next_attempt_at <= now()
    and (lease_until is null or lease_until < now())
  order by next_attempt_at
  limit $batch_size
  for update skip locked
)
update public.brain_sync_outbox o
set lease_until = now() + $lease_interval,
    lease_token = $run_token
from due
where (o.workspace_id, o.kind, o.entity_id)
    = (due.workspace_id, due.kind, due.entity_id)
returning o.workspace_id, o.kind, o.entity_id, o.version;
```

In plain words: `FOR UPDATE` locks the chosen rows, and `SKIP LOCKED` makes a second drain run skip rows the first one is locking instead of waiting. Postgres documents `SKIP LOCKED` for exactly this kind of work queue. The lease then marks the rows as taken after the statement commits, so a slow Brain write is not picked up twice. ([SELECT, locking clause](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE))

**2. Write the Brain.** For each claimed note, run the writer for its kind (section 4). At most `$writer_concurrency` writers run at once (see "Connection hold time").

**3a. On success, delete the note only if nothing changed and the lease is still ours:**

```sql
delete from public.brain_sync_outbox
where workspace_id = $1 and kind = $2 and entity_id = $3
  and version = $4 and lease_token = $run_token;
```

If an edit arrived during the write, `version` moved and nothing is deleted. The run then clears its lease so the next run drains the newer state:

```sql
update public.brain_sync_outbox
set lease_until = null, lease_token = null
where workspace_id = $1 and kind = $2 and entity_id = $3
  and lease_token = $run_token;
```

**3b. On failure:**

```sql
update public.brain_sync_outbox
set attempts = attempts + 1,
    last_error = $error,
    next_attempt_at = now() + $backoff,
    lease_until = null, lease_token = null
where workspace_id = $1 and kind = $2 and entity_id = $3
  and lease_token = $run_token;
```

I ran the claim, the trigger upsert during an active lease, the stale-version delete and the lease release on the same throwaway database. The second claim found nothing while the lease was active. The upsert raised `version` to 2 without clearing the lease. The delete with version 1 removed nothing, and after the lease release the row was due again at version 2.

### Drain cadence per deploy target

Neon suspends a database compute after five minutes with no activity, and Garden is billed for the time the compute is awake ([Neon scale to zero](https://neon.com/docs/introduction/scale-to-zero)). A drain that runs every minute runs a query every minute, so that database never suspends. Garden is on Neon's Launch plan and wants no idle cost where it is not needed.

| Target                 | Deployed from  | Cron                              | Why                                                                                                                                         |
| ---------------------- | -------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `staging` (production) | `main`         | `* * * * *` (every minute)        | Users expect edits to reach search within a minute. Takes effect only when C20 reaches `main`, so it costs nothing until then               |
| `dev` (garden-dev)     | `dev`          | `*/30 * * * *` (every 30 minutes) | Lets the dev compute sleep between drains                                                                                                   |
| `eval` (PR #521)       | GitHub Actions | none                              | The eval run drains once itself, after loading the test company and before running tasks                                                    |
| `preview`              | any branch     | none                              | Preview shares the live Postgres origin (`deploy-targets.mjs` comment), so a preview drain would write production rows to the preview Brain |
| local                  | `pnpm dev`     | none                              | Tests call the drainer directly                                                                                                             |

How the schedule is set:

1. **`deploy-targets.mjs`** gets a required `brainSyncCron` field on every target: a cron string, or `null` for no drain cron. This is the one place to change a cadence.
2. **`alchemy.run.ts:177-179`** builds the Worker's crons from the shared ones plus the target's value:

   ```ts
   crons: [
     ...SHARED_CRONS, // '0 */12 * * *', '0 8 * * *'
     ...(deployTarget.brainSyncCron === null ? [] : [deployTarget.brainSyncCron]),
   ],
   ```

   Alchemy always sends a full list, and Cloudflare replaces a Worker's crons with the list it is given. An empty list removes them all. A missing list would leave old crons in place, which is why the field is required, not optional. ([Cloudflare cron triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/))

3. **`apps/web/wrangler.jsonc`** is for local development only. It keeps its two crons and gets no drain cron. The comment at `alchemy.run.ts:177` changes from "must match" to "shared crons must match; the drain cron is per target".
4. **`apps/web/src/server.ts:361`** registers the drain job under every distinct non-null `brainSyncCron` value, read from one exported constant so the job map and the targets cannot disagree. A cron string with no job already logs `scheduled.unknown_cron`.
5. **`scripts/verify-deploy-config.mjs`** gains checks that fail the build when:
   - a target has no `brainSyncCron` key (so every schedule is a deliberate choice, including `null`);
   - a value is neither `null` nor a valid five-field cron;
   - `preview` or `eval` has a non-null value;
   - `alchemy.run.ts` does not read `deployTarget.brainSyncCron`;
   - a non-null value has no job in `scheduledJobs`.

**Eval drain.** The eval target has no cron, so the eval runner asks for one drain. The drain route exists only on the `eval` target. The eval runner calls it after its writes. Other targets do not have it (Open decision 2).

### Retries

- Every failure is retried. Notes are never dropped. That meets "retried until it succeeds".
- Every failure is logged with an error type and code, not only as text in `last_error`.
- Backoff is `min(2^attempts, 30)` minutes. The floor is the cron tick, so shorter delays would not help. On `dev`, the 30-minute cron is the effective floor. Batch size, lease length and the ceiling are set from the first measured local drain (approved).
- A failure that cannot fix itself (a writer bug, a rejected link type) keeps retrying and keeps logging. After 10 attempts the drainer logs `brain_sync.stuck` with the entity and `last_error` at error level. A stuck note does not block others, because each note is independent.
- **A link target that can never exist is not a failure.** See "Missing link targets" in section 4.

### Ordering

The drainer always reads the current Postgres state, so order between changes to the same entity does not matter. Whatever Postgres says now wins.

Order between entities matters in one way: a link needs both ends. If a task links to a team whose copy does not exist yet, the task writer writes the team copy first, from Postgres, through the team writer. The same goes for Person (through `writeBrainPerson`), parent tasks and projects. Writers can safely run twice, so writing the team again from its own note is harmless.

### Writing twice gives the same result

- Copies use canonical keys, so `addItem` updates instead of duplicating.
- `linkItems` and `unlinkItems` do nothing when the link is already in the wanted state.
- Links are set by comparison. The writer reads the copy's current outgoing links of each edge type with `neighborhood`, links what is missing, and unlinks what should not be there.
- Duplicate nodes: the Helix `source_key` index allows duplicates. The outbox has one note per entity and the lease gives it to one drain run, so two drain runs never write the same entity at once. Team, task and project writers also take `pg_advisory_xact_lock(['garden.brain-sync', workspaceId, kind, id])`, the same kind of lock `writeBrainPerson` uses, so a future direct caller cannot create a duplicate. A transaction-level advisory lock is released automatically when its transaction ends. ([Advisory locks](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS))

### Connection hold time

`writeBrainPerson` keeps one Postgres connection open while Helix answers, because the advisory lock lives inside a transaction. The team, task and project writers do the same. This is a deliberate choice. Other code writes Person items outside the outbox, such as the meeting writer in #518. Without the lock, a late write from one of those could bring back a person the drainer just removed. The cost is bounded by the writer cap and shown by `pg_hold_ms`. If `pg_hold_ms` shows connections held too long, we revisit this. Each writer running at once holds one connection. Unbounded, a large drain could take every connection Hyperdrive has for the Worker and slow down user requests.

- **Bound:** the drainer runs at most `$writer_concurrency` writers at once (`Effect.forEach` with a fixed `concurrency`). 4 is a starting value, tuned from `pg_hold_ms` measurements.
- **Measurement:** each writer logs `brain_sync.write` with `kind`, `outcome`, `pg_hold_ms` (from transaction start to commit) and `helix_ms`. Each drain run logs `brain_sync.drain` with claimed, done, retried, skipped, and the p50 and max of `pg_hold_ms`. The first local drain over the one-time copy produces the numbers that set batch size, lease length and concurrency. The lease must be longer than `batch_size / concurrency * max(pg_hold_ms)`, so a batch finishes before its lease runs out.

### If Helix is down for an hour

1. Every save keeps working. The only extra cost is one outbox upsert per changed row.
2. Each drain run claims a batch, fails, and backs off those notes. After a few attempts each note waits up to 30 minutes, so the drainer does not hammer a service that is down.
3. The table grows by at most one row per changed entity, not per change.
4. When Helix returns, every note drains within the backoff ceiling plus one batch per tick. Each note writes the latest state, not a replay of every change.
5. Search and agents see slightly stale copies during the outage. Nothing is lost.

## 4. The writers

Each writer lives in `apps/web/src/lib/server/brain-sync/`, takes `(db, brain, workspaceId, entityId)`, and returns a typed outcome: `written`, `deleted` or `skipped`, plus any skipped links. Writers are the only code that writes these copies.

### Canonical keys

| Kind    | `canonical.type` | `canonical.value`                              |
| ------- | ---------------- | ---------------------------------------------- |
| Person  | `user`           | `user:<user.id>` (existing, `personSourceKey`) |
| Team    | `team`           | `team:<team.id>`                               |
| Task    | `task`           | `task:<issue.id>`                              |
| Project | `project`        | `project:<project.id>`                         |

The proposed keys do not collide with any writer that exists today:

- `brain:<workspace>:<filename>` is stored on `File` nodes, a different storage label.
- `gcal:<iCalUID>` and `gcal:<iCalUID>:<start>` (PR #518) start with `gcal:`.
- `gdrive:...` is planned and starts with `gdrive:`.
- `brain-write-back-claim` values (`packages/agent-runtime/src/brain-write-back.ts:270`) are 64-character hex SHA-256 digests with no colon.
- `file` paths from `PageIndex.ts:81` are stored on `File` nodes.

The ids after each prefix are UUIDs, so two keys of one kind cannot collide either.

**Reserved prefixes, enforced in code.** A future Note writer could still pick `team:` by accident. C20 adds `RESERVED_NOTE_KEY_PREFIXES` in `packages/brain/src/domain/keys.ts`:

```ts
/** Note key prefixes owned by the Garden database sync. */
export const RESERVED_NOTE_KEY_PREFIXES = {
  'user:': 'user',
  'team:': 'team',
  'task:': 'task',
  'project:': 'project',
} as const
```

`NewBrainItemForWrite` (the schema `addItem` decodes, `Brain.ts:1713`) rejects a Note whose `canonical.value` starts with a reserved prefix unless `canonical.type` is the matching type. Each prefix has exactly one writer: `user:` belongs to `upsertPerson`, the rest to the C20 writers. A unit test proves `addItem` rejects `{ type: 'gcal', value: 'task:...' }`.

### Person

- Key: `user:<userId>`.
- Fields: `label` = `user.name`. No email, no role.
- Scope: `org`. Every workspace member can see every other member, matching the members list.
- Links: `MEMBER_OF` to the Team copy of each team where `team_member.user_id` is this user.
- Writer: calls `writeBrainPerson` for the copy. That is required, because it is the only Person writer. It then reads `team_member` rows for this user in this workspace and sets `MEMBER_OF` by comparison.
- If `writeBrainPerson` returns `not_member`, the user has left the workspace. The writer removes every `MEMBER_OF` from the existing Person copy (found by key) and keeps the copy (approved). Outcome: `written`, with no retry.

### Team

- Key: `team:<teamId>`.
- Fields: `label` = `team.name`, `body` = `team.description` (empty string if null). Owner is not copied.
- Scope: `teamScope(team.id)`, matching `listTeams`.
- Links: none from the team side. `MEMBER_OF` and `BELONGS_TO` point at it.

### Task

- Key: `task:<issueId>`.
- Fields: `label` = `issue.title`, `body` = `issue.description` (empty string if null), `taskStatus` = `issue.status`, and `assigneeAgentId` = `issue.assignee_id` only when `assignee_type = 'agent'`. Team, parent, project and human assignee are links, not fields.
- Scope: `teamScope(issue.team_id)` when the task has a team, `org` when it does not. Owners and admins see all team items. Regular members see only their teams' items.
- Links, each set by comparison with at most one target:
  - `BELONGS_TO` to the Team copy, when `team_id` is set.
  - `ASSIGNED_TO` to the Person copy, when `assignee_type = 'user'`.
  - `SUBTASK_OF` to the parent Task copy, when `parent_id` is set.
  - `PART_OF` to the Project copy, when `project_id` is set and the `project` table exists.

### Project (after #522)

- Key: `project:<projectId>`.
- Fields: `label` = `project.title`, `body` = `project.description`. Status, priority, icon and lead are not copied. None of the 13 link names covers a project lead today.
- Scope: `org`. Projects belong to the workspace, and PR #522 lets every member read every project.
- Links: none from the project side. `PART_OF` points at it from tasks.

### Missing link targets

Some link targets will never exist, no matter how often the writer retries:

| Case                                                                                  | Why it cannot exist                                                        |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Task assignee is not a workspace member (`writeBrainPerson` returns `not_member`)     | The user left. Postgres still has them as assignee                         |
| `parent_id` points at an issue in another workspace, or `project_id` points at no row | The Postgres reference is broken. `project_id` has no foreign key on `dev` |

For these, the writer saves the copy and every other link, removes any stale link of that edge type, and leaves the missing link out. It returns `written` with `skippedLinks: [{ edge, target, reason }]`. The drainer logs `brain_sync.link_skipped` once, with an error type and code, and deletes the note like any success. There is no retry. The note comes back only when the task changes again, and then the writer checks again.

A target that is missing only for now (a team created a moment ago whose copy is not written yet) is not in this list. The writer creates that copy itself, as described in "Ordering".

### Body indexing

`addItem` sets `indexed = false` on update (`Brain.ts:1778`). The Person writer never calls `index`, and Person search works through the Note label index. The current tests do not prove whether a Note `body` is searchable without calling `brain.index`. The first implementation step is an integration test that writes a Task with a body and searches for a word that only appears in the body. If it fails, writers call `brain.index` after `addItem`.

## 5. Deletes and moves

Each writer starts by reading the Postgres row. A missing row means "delete". That covers deletes from any source, including cascades.

### A new Brain function: `deleteItemByKey`

The Brain has no way to delete a Note. C20 adds one.

```ts
/** Deletes every workspace Note with this canonical key, with its links. */
readonly deleteItemByKey: (input: {
  tenantId: WorkspaceId
  canonicalValue: string
}) => Effect.Effect<{ readonly deleted: number }, HelixError | WriteConflict>
```

- Matches `Note` nodes by `source_key` and `workspace_id`, so it cannot touch Files or another workspace.
- Deletes every match, which also cleans up any duplicate that slipped through.
- Returns `deleted: 0` when nothing matched, so a retry is safe.
- Removes incoming and outgoing links. PR 1 must include a test that proves the deleted item's links are gone. #525's delete test does not cover links.

### Each case

| Case                                    | Postgres                                                                       | Notes enqueued                                 | Brain result                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task deleted                            | `issue` row gone. Children get `parent_id = null` by cascade                   | `task` for the deleted task and for each child | Task copy deleted with all its links. Each child's writer finds no parent, and the `SUBTASK_OF` link is already gone                                       |
| Task moved to another team              | `team_id` changes                                                              | `task`                                         | Scope changes to the new team. `BELONGS_TO` to the old team unlinked, to the new team linked                                                               |
| Task moved from a team to the workspace | `team_id` becomes null                                                         | `task`                                         | Scope becomes `org`. `BELONGS_TO` unlinked                                                                                                                 |
| Task moved to another project           | `project_id` changes                                                           | `task`                                         | `PART_OF` to the old project unlinked, to the new one linked                                                                                               |
| Task reassigned                         | `assignee_*` changes                                                           | `task`                                         | `ASSIGNED_TO` set by comparison. `assigneeAgentId` set or cleared                                                                                          |
| Person leaves a team                    | `team_member` row gone                                                         | `person`                                       | `MEMBER_OF` to that team unlinked. Open issues reassigned to the owner in the same transaction (`teams.ts:988`) enqueue `task`, so `ASSIGNED_TO` moves too |
| User removed from the workspace         | `member` row gone. `team_member` rows stay until the separate fix              | `person`                                       | `not_member`: every `MEMBER_OF` removed, Person copy kept. Tasks still assigned to them in Postgres keep `ASSIGNED_TO` to the kept Person                  |
| Team deleted                            | `team` row gone, `team_member` rows cascade. Issues block the delete           | `team`, and `person` for each former member    | Team copy deleted with its incoming `MEMBER_OF` links                                                                                                      |
| Project deleted (#522)                  | `project` row gone. Its issues get `project_id = null` in the same transaction | `project`, and `task` for each of its tasks    | Project copy deleted with every incoming `PART_OF`                                                                                                         |
| Workspace deleted                       | Everything cascades. Outbox rows stay, because they have no foreign key        | Child-table notes for the workspace            | Drainer finds no workspace and deletes the notes. The Brain keeps the workspace's items (known gap below)                                                  |

### Known gap: workspace deletion

Deleting a workspace leaves its Brain items in Helix. Cleanup needs a bulk delete by workspace, which is separate work. It must ship before real customers can delete workspaces. Tracked in issue #TBD.

## 6. The one-time copy

Existing rows were written before the triggers existed, so they have no copies. The one-time copy does not write to the Brain. It fills the outbox, and the drainer does the work. This reuses the writers, the retries and the duplicate protection, and the copy cannot race with live edits.

`scripts/brain-sync-backfill.mjs`:

- `--dry-run` (default): reads Postgres and prints counts per workspace and kind: members, teams, tasks (with and without a team), and projects if the table exists. Prints how many outbox rows already exist. Writes nothing.
- `--apply`: runs one `insert into brain_sync_outbox ... select ... on conflict do nothing` per kind, in one transaction, and prints the counts inserted.
- `--workspace <id>` limits either mode to one workspace. `--kind <kind>` limits it to one kind (used for projects later).
- Reads `DATABASE_URL` only. It never talks to Helix.
- On `dev`, the 30-minute cron then drains the backlog over several ticks.
- Following the repo rule on one-time migrations, the script is deleted in a follow-up PR after it has run on every environment.

## 7. The contract for projects

PR #522 says in "Brain synchronization": "C20 will provide the canonical `recordBrainChange(...)` contract". With triggers, Kolar's code calls nothing (approved).

- C20 adds a trigger on `project`, in C20's migration if #522 has merged by then, or in a follow-up migration if not.
- `deleteProject` already clears `issue.project_id` in its transaction. The `issue` trigger enqueues each task, and the `project` trigger enqueues the project.
- #522 should not add a `recordBrainChange` call or a placeholder. Samuel tells Kolar before C20 PR 2 opens.

C20 needs only `project.id`, `workspace_id`, `title` and `description` from #522. The PR has those.

## 8. Order of delivery

People, teams and tasks ship first. Projects follow #522.

Team lists for Brain readers shipped in #524.

1. **`deleteItemByKey` and reserved key prefixes** in `@garden/brain`, with Helix integration tests. Needs Helix v0.0.21 and SDK 4.1.0 (#525).

**Prerequisite before PR 2 writes team items:** automations can keep team items in their saved history after the owner leaves the team (`packages/agent-runtime/src/automation-run-sub-agent.ts:400-402`, `packages/agent-runtime/src/brain-run-authority.ts:307-310`). That must be fixed first.

2. **The sync.** Outbox table, trigger migration, drainer, three writers, per-target cron and its config checks, the eval-only drain route, docs, diagram, and the one-time copy script.
3. **Projects.** Trigger and writer, after #522 merges.

## 9. Migration safety

### Locks

`CREATE TRIGGER` takes a SHARE ROW EXCLUSIVE lock on its table. That lock conflicts with the ROW EXCLUSIVE lock that every `INSERT`, `UPDATE` and `DELETE` takes. While the migration holds it, writes to that table wait. ([Explicit locking, table-level lock modes](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-TABLES))

Creating a trigger is fast once it has the lock. The danger is the wait to get the lock. If a long transaction is using `issue`, the migration waits for it, and every new write to `issue` queues behind the migration. A short wait in the migration becomes a pause for every user.

The migration therefore starts with:

```sql
set local lock_timeout = '5s';
```

In plain words: if the migration cannot get a lock within 5 seconds, it gives up with an error instead of waiting and blocking everyone behind it. `lock_timeout` applies to each lock wait separately. ([lock_timeout](https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-LOCK-TIMEOUT))

Why 5 seconds: Garden's request transactions are short, so a healthy database grants the lock in well under a second. Five seconds is long enough to ride out one slow request. It is also short enough that a stuck migration fails before users notice writes hanging. If it times out, nothing was changed (see below), and the deploy can be retried at a quieter moment. Open decision 4 asks whether this number should come from measured lock waits instead.

### One transaction

Drizzle's Postgres migrator runs every pending migration inside one transaction. Verified in `node_modules/drizzle-orm/pg-core/dialect.js:60` (drizzle-orm 0.45.2): `await session.transaction(async (tx) => { for (const migration of migrations) { ... } })`. `pnpm --filter @garden/db db:migrate` runs `drizzle-kit migrate` (`packages/db/package.json:30`), which uses that migrator.

What this means:

- If any statement fails, including a `lock_timeout`, the whole run rolls back. No half-installed triggers.
- `set local` lasts until the end of that transaction, so the 5-second limit also applies to any later migration in the same run. That is acceptable for schema changes. It is written in the migration comment.
- The locks are held until the whole run commits. The custom migration should therefore ship in a deploy with no other slow migrations.
- Statements that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`, cannot be used here. None are needed.

### Recovery

If the triggers misbehave in production, recovery is a new forward migration, never an edit to the applied one. Create it with `drizzle-kit generate --custom --name=drop_brain_sync_triggers`:

```sql
set local lock_timeout = '5s';
drop trigger if exists brain_sync_user_update on public."user";
drop trigger if exists brain_sync_member_write on public.member;
drop trigger if exists brain_sync_team_write on public.team;
drop trigger if exists brain_sync_team_update on public.team;
drop trigger if exists brain_sync_team_member_write on public.team_member;
drop trigger if exists brain_sync_issue_write on public.issue;
drop trigger if exists brain_sync_issue_update on public.issue;
drop function if exists public.brain_sync_enqueue_user();
drop function if exists public.brain_sync_enqueue_member();
drop function if exists public.brain_sync_enqueue_team();
drop function if exists public.brain_sync_enqueue_team_member();
drop function if exists public.brain_sync_enqueue_issue();
```

The outbox table stays, so no pending note is lost. Once the triggers are fixed, the one-time copy refills the outbox for anything missed in between.

**Proving it on a disposable database:**

1. Create a database in the local `garden-postgres-local` container (`create database c20_migration_check`) and point `DATABASE_URL` at it for one command only.
2. Run `db:migrate`. Insert, update and delete an `issue`, a `team` and a `team_member`. Check the outbox rows.
3. Hold a lock on `issue` in a second `psql` session (`begin; lock table issue in row exclusive mode;`) and run the trigger migration. Confirm it fails after about 5 seconds and leaves no triggers (`select tgname from pg_trigger where tgname like 'brain_sync_%'` returns nothing).
4. Release the lock, run the migration, then apply the drop migration. Confirm no `brain_sync_%` triggers or functions remain, the outbox rows are still there, and writes succeed.
5. Drop the database.

### Hyperdrive check on garden-dev (Samuel runs this)

Local `wrangler dev` connects straight to Postgres, not through Hyperdrive ([Hyperdrive local development](https://developers.cloudflare.com/hyperdrive/configuration/local-development/)). Hyperdrive pools connections per transaction: a connection goes back to the pool after each transaction, and session settings do not survive. Cloudflare documents that transaction-level advisory locks (`pg_advisory_xact_lock`) work and session-level ones do not. ([How Hyperdrive works](https://developers.cloudflare.com/hyperdrive/configuration/how-hyperdrive-works/))

C20 only uses transaction-level locks, and the claim is one statement. The design should work. It must still be proven on the real path before production. After C20 PR 2 deploys to `dev`, Samuel runs:

1. Two drain requests at the same moment through the drain route for one workspace with at least 20 pending notes. Expected: no note is processed by both. Check the `brain_sync.write` logs for duplicate `entity_id`s in one tick, and check that `lease_token` values in the outbox differ between the two runs.
2. One note held under a lease. Edit the same task during the drain. Expected: the note survives with a higher `version` and drains on the next run.
3. Two writers for one person at once (drain plus a meeting sync from #518, or two drain calls). Expected: one Person node for that key. Check with `neighborhood` or a key lookup.
4. Logs show `pg_hold_ms` values close to `helix_ms`, which confirms the lock and the Helix call share one transaction through Hyperdrive.

This is the only step that touches garden-dev, and Samuel runs it.

## 10. Done when, and how to test it

### Done when

- Each person, team, task, and (after #522) project in a workspace has exactly one copy in the Brain with the fields in section 4.
- A change and its outbox note commit together or not at all, for every path in section 2, including Better Auth writes and cascades.
- A failed Brain write is retried until it succeeds. A link target that can never exist is skipped once and logged, not retried.
- No user-facing request waits on Helix for sync. Save time changes only by the trigger insert.
- Deleting a task removes its copy and all its links. Moving it between teams, to the workspace, or between projects changes its scope and links.
- Removing a person from a team removes their `MEMBER_OF` link. Removing them from the workspace removes all of them and keeps the Person.
- Deleting a project removes its copy and every `PART_OF` link to it.
- Deleting a workspace succeeds with the triggers installed.
- Each deploy target has a deliberate `brainSyncCron`, checked by `scripts/verify-deploy-config.mjs`.
- `docs/concepts/features/brain-item-types.md` loses the outbox line from "Out of scope". A new `docs/concepts/features/brain-sync.md` describes the outbox, the drainer, the cadence per target and the failure behavior. `docs/reference/deploy-targets.md` lists `brainSyncCron`. The storage diagram in `docs/diagrams/` gains the outbox and the drain path, per `docs/diagrams/manifest.json`.

### How to test it

All tests run on a local Postgres and a local Helix. Nothing runs against garden-dev, staging or production, except the Hyperdrive check in section 9, which Samuel runs.

**Trigger tests** (`packages/db/src/__tests__/brain-sync-triggers.test.ts`, real Postgres):

- Each row of the trigger table in section 3 enqueues the right `(kind, entity)`.
- `UPDATE issue` of `active_run_id`, `position` or `source_summary` enqueues nothing.
- A rolled-back transaction leaves no note.
- Ten updates to one issue leave one note with `version = 10`.
- An update during an active lease raises `version` and keeps `lease_until` and `lease_token`.
- Deleting a parent issue enqueues every child. Deleting a team enqueues its former members. A `user.name` change enqueues one note per workspace.
- Deleting a workspace with members, a team and issues succeeds, and the drainer then removes its leftover notes.
- An outbox insert that fails (forced in the test by revoking `INSERT` on the outbox for the test role) makes the user's write fail too.

**Drainer tests** (fake Brain, real Postgres):

- Success deletes the note. Failure keeps it, raises `attempts`, sets `next_attempt_at` by the backoff and clears the lease.
- A note whose `version` moves during the write is not deleted, and its lease is cleared.
- Two drains at once never claim the same note. A note with an unexpired lease is not claimed. A note with an expired lease is.
- No more than `$writer_concurrency` writers run at once.
- `not_member` for an assignee completes the note with one `brain_sync.link_skipped` log and no retry.

**Writer tests against local Helix** (`GARDEN_ITEST_HELIX=1`, following `packages/brain/tests/brain-graph.test.ts:43`. Brain-only tests go in `packages/brain/tests/`. Postgres-plus-Helix tests go next to `apps/web/src/lib/server/brain-person.integration.test.ts`):

- Each done-when case, end to end: write Postgres, drain, then check the copy's fields, scope and links with `read` and `neighborhood`.
- A task body word is found by search (section 4, "Body indexing").
- `deleteItemByKey` removes the node and its incoming and outgoing links, and returns `0` on a second call.
- Running a writer twice leaves the same graph and one node.
- `addItem` rejects a reserved prefix with the wrong `canonical.type`.
- Helix stopped: the drain fails, notes stay, saves still succeed. Helix restarted: the next drain writes the latest state.

**Deploy config test:** `scripts/verify-deploy-config.mjs` fails when a target lacks `brainSyncCron`, when `preview` or `eval` has one, and when a value has no job in `scheduledJobs`.

**Migration test:** the disposable-database steps in section 9.

**Backfill test:** `--dry-run` counts match seeded rows and write nothing. `--apply` twice inserts each note once.

## 11. Open decisions

1. **Grants if roles are ever split.** Today the migrator and the Worker use one role per target, so the app role owns the outbox. Proposal: the migration grants `INSERT, UPDATE` on the outbox to `current_user` and revokes function `EXECUTE` from `PUBLIC`, and nothing more. If Garden later gives the Worker its own role, that change adds the grant. Why: a grant to a role name that does not exist would fail the migration on every target.

2. **The drain route for eval.** The route exists only on the `eval` target. The eval runner calls it after its writes. Other targets do not have it.

3. **`lock_timeout` value.** Proposal: 5 seconds, as reasoned in section 9. Alternative: measure the longest transaction on `issue` in production logs first. Why 5 seconds now: no lock-wait measurement exists, and a wrong guess only fails a deploy safely, with no data changed.

4. **Production drain every minute keeps the production compute awake around the clock.** This is the cost of one-minute freshness, accepted in the cadence decision. Proposal: revisit after a month of `brain_sync.drain` logs. If most ticks find nothing, move production to every 10 minutes or more. A gap longer than five minutes is what lets Neon suspend in quiet hours. The cadence is one value in `deploy-targets.mjs`.
