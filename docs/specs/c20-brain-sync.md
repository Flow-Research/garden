# C20: Keep the Brain in sync with Garden's database

Status: draft GitHub issue. Not opened.
Owner: Samuel.
Read against `dev` at `dbb9bd58` (docs(evals): spec for the eval deploy target, #520). PR #522 (projects) and PR #518 (meeting source) were read as open PRs.

## Why

People, teams, projects and tasks live in Postgres. The Brain needs a short copy of each one so that meetings and decisions can link to them, search can find them, and agents can see them. Today none of these copies exist except Person, and Person is only written when a meeting names someone (PR #518).

Take one task. Ada creates "Ship invoice export" on the Payments team and assigns it to Bola. The Brain should then hold a Task item labelled "Ship invoice export", scoped to the Payments team, with a `BELONGS_TO` link to the Payments Team item and an `ASSIGNED_TO` link to Bola's Person item. When Ada moves the task to the Billing team, the `BELONGS_TO` link must move and the scope must change. When she deletes it, the item and every link must go. If Helix is down when she does any of this, her save must still succeed at once, and the Brain must catch up later without anyone noticing.

The question this spec answers: how does every change to those four tables reach the Brain, in order, exactly once in effect, without slowing down the save?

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

- `addItem` (`packages/brain/src/services/Brain.ts:89`, implementation at `:1711`). With a canonical key, it looks up a node with the same `source_key` (the canonical value) in the same storage label and workspace. On a match it replaces the stored fields, including scope and task fields (`:1762-1773`). Without a key, every call creates a new node.
- Thin copies are stored as `Note` nodes (`storageLabelOf`, `:804`), so every C20 key shares one namespace with every other Note key.
- `linkItems` (`:198`, implementation `:1024`) is the only place link type rules are checked. It returns `created: false` when the link already exists, so it is safe to repeat.
- `unlinkItems` (`:214`, implementation `:1160`) removes one directed link and returns `removed: false` when nothing was there. Also safe to repeat.
- `neighborhood` (`:230`) reads one hop filtered by edge and direction. C20 uses it to read which links a copy has now.
- There is no function to delete a Note. The only delete is `deleteFile` (`:122`, implementation `:1537`), which only matches `File` nodes.

### Person writer

- `upsertPerson` (`packages/brain/src/services/person.ts`) writes a Person with canonical `{ type: 'user', value: 'user:<userId>' }`, label = name, `org` scope.
- `writeBrainPerson` (`apps/web/src/lib/server/brain-person.ts`) opens a Postgres transaction, takes `pg_advisory_xact_lock` on `['garden.brain-person', workspaceId, userId]`, reads the name through `member` join `user`, returns `not_member` if the user left, and calls `upsertPerson` while still holding the lock. The lock exists because the Helix `source_key` index allows duplicates.
- On `dev`, nothing calls `writeBrainPerson` outside its own test. PR #518 is the first caller.

### Database

- `user` (`packages/db/src/schema/users.ts:4`): `name` is `not null default ''`.
- `member` (`packages/db/src/schema/workspaces.ts:67`): workspace membership, unique per `(organization_id, user_id)`, `role in (owner, admin, member)`.
- `team` (`packages/db/src/schema/teams.ts:28`): `name`, nullable `description`, cascades on workspace delete.
- `team_member` (`teams.ts:70`): exactly one of `user_id` or `agent_id`. Cascades on team delete, user delete, agent delete and workspace delete.
- `issue` (`packages/db/src/schema/issues.ts:45`): nullable `team_id` (RESTRICT on team delete), `parent_id` with `ON DELETE SET NULL`, nullable `project_id` with no foreign key on `dev`, `assignee_type` + `assignee_id`.

### Visibility

- `packages/db/src/team-issue-visibility.ts`: owners and admins see every team issue. Anyone with a `team_member` row sees that team's issues. Issues with no team are visible to every workspace member.
- `apps/web/src/lib/server/teams.ts:301` (`listTeams`): the same rule applies to teams themselves. A plain member sees only teams they belong to.

### Existing background patterns

- `packages/server/src/issues/run-service.ts:793-850`: an issue run is queued by inserting `issue_run` rows inside the data transaction, then starting a Workflow after commit. If the start fails, `markStartFailed` records it. The 12-hour cron reconciler (`apps/web/src/lib/server/issue-run-reconciler.ts`) cleans up stale rows.
- `apps/web/wrangler.jsonc:53-57` declares two crons. `apps/web/src/server.ts:361` maps each cron string to a job in `scheduledJobs`.
- `apps/web/wrangler.jsonc:98-112` declares three Workflows. There are no Cloudflare Queues.
- There is no outbox table. `packages/db/src/inbox.ts` is the notification inbox, not an outbox.
- The repo has no Postgres triggers. `packages/db/drizzle/0058_issue_position_fractional_index.sql` creates one `pg_temp` function for a data migration and drops it with the session.

## 2. Every write path

Missing one write path means the Brain drifts with no error. This list was built by searching for every Drizzle `insert`, `update` and `delete` on the five tables, every Better Auth call that touches them, and every foreign-key cascade. No raw SQL writes to these tables exist outside migrations.

### `user.name`

| Path | Where | In our transaction? |
| --- | --- | --- |
| Profile edit, `PATCH /api/me` | `apps/web/src/routes/api/me.ts:76` | No transaction |
| Sign-up, `authClient.signUp.email` | Better Auth adapter, `apps/web/src/lib/auth/instance.ts:533` | Better Auth's own |
| Google sign-in creating a user | Better Auth adapter | Better Auth's own |
| Better Auth `update-user` endpoint | Better Auth adapter | Better Auth's own |

### `member` (workspace membership)

| Path | Where | In our transaction? |
| --- | --- | --- |
| Workspace creation adds the owner | `apps/web/src/lib/server/workspaces/create-service.ts:134` (`auth.api.createOrganization`) | Better Auth's own |
| Invitation accepted | `apps/web/src/lib/server/invitation-acceptance.ts:280` (`auth.api.acceptInvitation`) | Better Auth's own |
| Member removed | `apps/web/src/routes/api/workspaces/$id/members/$memberId.ts:231` (`auth.api.removeMember`) | Better Auth's own |
| Role change | `apps/web/src/lib/server/workspace-members.ts:180, 238` | Ours. Role does not change the copy, but it changes who can see team copies (see Open decision 3) |
| Workspace deleted | `organization` cascade | Postgres cascade |

### `team`

| Path | Where |
| --- | --- |
| Create | `apps/web/src/lib/server/teams.ts:488` (`createTeam`) |
| Rename or edit description | `teams.ts:590` (`updateTeam`) |
| Transfer owner | `teams.ts:696` (`transferTeamOwner`). Owner is not copied, so this needs no sync |
| Delete | `teams.ts:1023` (`deleteTeam`). Refused while the team has issues (`has_issues`) |
| Workspace deleted | `organization` cascade |

### `team_member`

| Path | Where |
| --- | --- |
| Team creation adds the owner | `teams.ts:503` |
| Add member | `teams.ts:797` (`addTeamMember`) |
| Remove member | `teams.ts:919` (`removeTeamMember`) |
| Invitation with teams | `apps/web/src/lib/server/invitation-teams.ts:215` |
| Team deleted, user deleted, agent deleted, workspace deleted | Postgres cascades on `team_member` |

### `issue`

Inserts:

| Path | Where |
| --- | --- |
| `createIssue` service, used by `POST /api/issues`, the agent `create_issue` tool and `create_child_issue` | `packages/server/src/issues/server.ts:1051` |
| GitHub repository import and issue sync | `apps/web/src/lib/server/github-issue-sync.ts:263` |

Updates that change a copied field or a link (title, description, status, assignee, team, parent, project):

| Path | Fields | Where |
| --- | --- | --- |
| `PUT /api/issues/:id` via `updateIssueRow` | any, including `team_id` and `parent_id` | `apps/web/src/routes/api/issues/$id.ts:246`, `apps/web/src/lib/server/queries/issues/issue-rows.ts:36`. No transaction |
| GitHub webhook apply | title, description, status (from `patch`) | `apps/web/src/lib/server/github-webhook-apply.ts:236` |
| GitHub pull request webhook | status | `apps/web/src/lib/server/github-webhook-pull-request.ts:302` |
| Work product review | status | `apps/web/src/lib/server/work-products.ts:645` |
| Agent proposal approval | assignee | `apps/web/src/lib/server/agent-proposal-request.ts:210` |
| Team member removal reassigns open issues to the owner | assignee | `apps/web/src/lib/server/teams.ts:988` |
| Issue run finishing | status | `packages/agent-runtime/src/issue-run-sub-agent.ts:1368` |
| `update_issue_status` tool | status | `packages/agent-runtime/src/agent-tools/update-issue-status.ts:109` |
| `mark_blocked` tool | status | `packages/agent-runtime/src/agent-tools/mark-blocked.ts:78` |
| `create_work_product`, `revise_work_product` tools | status | `packages/agent-runtime/src/agent-tools/create-work-product.ts:74`, `revise-work-product.ts:95` |
| Chat sub-agent tools: assign to member, assign to agent, change status | assignee, status | `packages/agent-runtime/src/chat-sub-agent-tools.ts:1257, 1376, 1472` |
| Project delete clears `project_id` (PR #522) | project | `apps/web/src/lib/server/projects.ts` in #522 |
| Parent deleted | parent (`SET NULL`) | Postgres cascade |

Updates that change nothing the Brain holds (no sync needed, and the trigger in section 3 skips them): `active_run_id` (`run-service.ts:482, 622, 810`, `issue-run-reconciler.ts:181`, `issue-run-sub-agent.ts:1758, 1838`, `issue-run-tool-context.ts:242`), `source_summary` (`github-issue-sync.ts:605`, `packages/server/src/issues/source-binding.ts:155, 183`), `position`, `priority`, `due_date`, `labels`.

Deletes:

| Path | Where |
| --- | --- |
| `DELETE /api/issues/:id` via `deleteIssueRow` | `apps/web/src/routes/api/issues/$id.ts:370`, `issue-rows.ts:54`. No transaction |
| Workspace deleted | `organization` cascade |

### Scripts and migrations

- No script in `scripts/` writes these tables.
- Migrations `0039`, `0054` and `0058` rewrote `issue` rows (data repairs and the position backfill). Future data migrations will too. Only a trigger catches those.
- Test fixtures (`apps/web/src/routes/api/teams/-fixtures.ts` and others) insert rows directly. With triggers, fixtures enqueue outbox rows like any other writer. That is correct and costs nothing in tests that never drain.

### Pre-existing gap found on the way

Removing someone from a workspace (`auth.api.removeMember`) does not delete their `team_member` rows. Nothing in `instance.ts` hooks member removal, and `team_member.user_id` references `user`, not `member`. A removed user stays on their teams in Postgres. C20 must not copy that into the Brain (see section 5), and the gap should be fixed on its own (Open decision 7).

## 3. The sync mechanism: an outbox

A row saying "this record changed" is written in the same Postgres transaction as the change. A background job reads those rows later, makes the Brain match Postgres, and deletes the row only after the Brain write succeeds.

### (a) Application code in each write path, or (b) Postgres triggers

**Application code.** Each write path calls `recordBrainChange(tx, ...)` inside its transaction. This is what PR #522 assumes.

The strongest case for it: the change is visible in TypeScript, reviewable in the diff, typed, and needs no raw SQL migration. Drizzle cannot generate triggers, and the repo rule says "do not hand-write raw schema SQL". It is also how `run-service.ts` already queues work.

It fails on this list, for four reasons:

1. **Better Auth writes outside our transactions.** Sign-up, invitation acceptance, member removal and the `update-user` endpoint all write `user` or `member` through Better Auth's adapter. There is no transaction for us to join. Better Auth's `databaseHooks` run `after` the write, in a separate statement, so a crash between the two loses the change. That breaks "saved together or not at all".
2. **Cascades are invisible to TypeScript.** Deleting a parent issue sets `parent_id = null` on its children. Deleting a team, user or workspace deletes `team_member` rows. No application code sees those rows change.
3. **Two of the busiest paths have no transaction.** `updateIssueRow` and `deleteIssueRow` run as single statements. Each would need wrapping, and each new write path written next year must remember to call the function.
4. **There are about 30 write sites today.** Each is a place to forget. A missed call drifts silently, which is the failure this whole design exists to prevent.

**Triggers.** An `AFTER INSERT OR UPDATE OR DELETE ... FOR EACH ROW` trigger on each table inserts the outbox row. The trigger runs inside the same statement, so it commits or rolls back with the change, whoever made it: our code, Better Auth, a cascade, a migration or a `psql` session.

The strongest case against it: the logic lives in SQL that TypeScript readers do not see, and it needs a hand-written migration. Both are real. They are also small. The trigger only records `(workspace, kind, id)`. Every decision about what the Brain should hold stays in TypeScript, in the drainer. The migration is written with `drizzle-kit generate --custom`, so it lives in the normal migration chain and journal.

**Proposal: (b) triggers.** It is the only option that meets "saved together or not at all" for Better Auth writes and cascades, and it cannot be forgotten by a future write path. Open decision 1 asks for sign-off on the raw SQL exception.

### What the trigger records

The outbox does not carry the change. It carries the name of the thing that changed. The drainer reads the current Postgres state and makes the Brain match it. This one choice removes most of the hard parts: ordering stops mattering, retries are safe, and many changes to one task collapse into one Brain write.

| Table | Fires on | Enqueues |
| --- | --- | --- |
| `user` | `UPDATE` when `name` changes | one `person` row per workspace in `member` for that user |
| `member` | `INSERT`, `DELETE` | `person` for `(organization_id, user_id)` |
| `team` | `INSERT`, `DELETE`, `UPDATE` when `name` or `description` changes | `team` for `(workspace_id, id)` |
| `team_member` | `INSERT`, `DELETE`, only when `user_id` is set | `person` for `(workspace_id, user_id)` |
| `issue` | `INSERT`, `DELETE`, `UPDATE` when any of `title`, `description`, `status`, `assignee_type`, `assignee_id`, `team_id`, `parent_id`, `project_id` changes | `task` for `(workspace_id, id)` |
| `project` (after #522) | `INSERT`, `DELETE`, `UPDATE` when `title` or `description` changes | `project` for `(workspace_id, id)` |

`UPDATE` triggers use a `WHEN (OLD.x IS DISTINCT FROM NEW.x OR ...)` clause, so run bookkeeping (`active_run_id`), drag reordering (`position`) and `source_summary` writes enqueue nothing.

Agent rows in `team_member` enqueue nothing. Agents have no Brain item, and an agent assignee is stored as the `assigneeAgentId` field on the task.

### The outbox table

Defined in Drizzle (`packages/db/src/schema/brain-sync.ts`) and generated with `db:generate`. Only the trigger functions are hand-written.

```ts
export const brainSyncOutbox = pgTable(
  'brain_sync_outbox',
  {
    workspaceId: uuid('workspace_id').notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),          // 'person' | 'team' | 'task' | 'project'
    entityId: uuid('entity_id').notNull(),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull().default(sql`now()`),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().default(sql`now()`),
    lastError: text('last_error'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.kind, t.entityId] }),
    index('brain_sync_outbox_due_idx').on(t.nextAttemptAt),
    check('brain_sync_outbox_kind_check', sql`${t.kind} in ('person','team','task','project')`),
  ],
)
```

One row per entity. The trigger writes:

```sql
insert into brain_sync_outbox (workspace_id, kind, entity_id)
values ($1, $2, $3)
on conflict (workspace_id, kind, entity_id) do update
  set version = brain_sync_outbox.version + 1,
      next_attempt_at = now(),
      attempts = 0,
      last_error = null;
```

Ten edits to one task leave one row. A new edit to a task that was failing resets its backoff, because the new state may succeed where the old one failed.

The `workspace_id` foreign key cascades. Deleting a workspace deletes its outbox rows (see section 5).

### How rows are drained

**Proposal: a one-minute cron, added to the existing `scheduledJobs` map.**

- `apps/web/wrangler.jsonc` gains `"* * * * *"` in `triggers.crons`. `apps/web/src/server.ts:361` gains one entry calling `drainBrainSyncOutbox(env)`.
- Each run claims due rows in one statement:

  ```sql
  select workspace_id, kind, entity_id, version
  from brain_sync_outbox
  where next_attempt_at <= now()
  order by next_attempt_at
  limit $batch
  for update skip locked;
  ```

  and immediately pushes their `next_attempt_at` forward by a lease, then commits. The lease stops a second cron run from taking the same rows while the first is still working. `SKIP LOCKED` stops two runs from blocking on each other.
- For each claimed row the drainer runs the writer for its `kind` (section 4). On success it deletes the row only if nobody touched it meanwhile:

  ```sql
  delete from brain_sync_outbox
  where workspace_id = $1 and kind = $2 and entity_id = $3 and version = $4;
  ```

  If a new edit arrived during the Brain write, `version` moved, the delete matches nothing, and the row is drained again on the next run with the newer state.
- On failure it sets `attempts = attempts + 1`, `last_error`, and `next_attempt_at = now() + backoff(attempts)`.

Why not the alternatives:

- **A Workflow per change.** Something would have to start it after commit. A trigger cannot start a Workflow, and app code would bring back the "every write path must remember" problem. A sweeper cron would still be needed for missed starts. So a Workflow adds a second moving part on top of the cron.
- **Cloudflare Queues.** A new binding and a new product to operate, and the producer still has to run after commit, which is the same problem. The outbox table already is a durable queue.
- **An after-commit kick plus the cron.** This would cut lag from up to a minute to about a second for the API routes. It does not change correctness. It is Open decision 2.

### Retries

- Every failure is retried. Rows are never dropped. That is the "retried until it succeeds" requirement.
- Backoff is `min(2^attempts, 30)` minutes, measured from the failure. The floor is the cron's one-minute tick, so shorter delays would not help. The 30-minute ceiling means a fixed Helix catches up within half an hour without a manual step. These values are a proposal (Open decision 4).
- A failure that cannot fix itself (a writer bug, a rejected link type) keeps retrying and keeps logging. After 10 attempts the drainer logs `brain_sync.stuck` with the entity and `last_error` at error level, so it shows up in Workers logs. A stuck row does not block other rows, because rows are independent.

### Ordering

The drainer always reads the current Postgres state, so order between changes to the same entity does not matter. Whatever ran last wins, and "last" is whatever Postgres says now.

Order between entities matters in one way: a link needs both ends to exist. If a task links to a team whose copy has not been written yet, the task writer writes the team copy first, from Postgres, using the team writer. The same applies to Person (through `writeBrainPerson`), parent tasks, and projects. Writers are idempotent, so writing the team twice (once here, once from its own outbox row) is harmless.

### Idempotency

- Copies use canonical keys, so `addItem` updates instead of duplicating.
- `linkItems` and `unlinkItems` are no-ops when the link is already in the wanted state.
- Links are set by comparison, not by events. The writer reads the copy's current outgoing links of that edge type with `neighborhood`, links what is missing, and unlinks what should not be there. Running it twice gives the same graph.
- Duplicate nodes: the Helix `source_key` index allows duplicates, which is why `writeBrainPerson` takes an advisory lock. The outbox has one row per entity and `SKIP LOCKED` gives each row to one drainer, so two drainers never write the same entity at once. Other writers of the same keys (PR #518 for Person, the one-time copy in section 6) either share `writeBrainPerson`'s lock or go through the outbox. The team, task and project writers take the same kind of advisory lock (`['garden.brain-sync', workspaceId, kind, id]`) so a future direct caller cannot create a duplicate.

### If Helix is down for an hour

1. Every save keeps working. The only extra cost is one outbox upsert per changed row.
2. Each cron run claims a batch, fails, and pushes those rows back with backoff. After the first few attempts each row waits up to 30 minutes, so the drainer is not hammering a down service.
3. The table grows by at most one row per changed entity, not per change. An hour of a busy workspace is hundreds of rows, not hundreds of thousands.
4. When Helix returns, every row is drained within 30 minutes plus the time to work through the backlog at one batch per minute. Each row writes the latest state, not a replay of every change.
5. Search and agents see slightly stale copies during the outage. Nothing is lost.

## 4. The writers

Each writer lives in `apps/web/src/lib/server/brain-sync/`, takes `(db, brain, workspaceId, entityId)`, and returns a typed outcome (`written`, `deleted`, `skipped`). They are the only code that writes these copies.

### Canonical keys

| Kind | `canonical.type` | `canonical.value` |
| --- | --- | --- |
| Person | `user` | `user:<user.id>` (existing, `personSourceKey`) |
| Team | `team` | `team:<team.id>` |
| Task | `task` | `task:<issue.id>` |
| Project | `project` | `project:<project.id>` |

Collision check against every other Note key (Files and Sections have their own storage labels, and the lookup is per label and per workspace):

- `brain:<workspace>:<filename>`: File label, and prefix `brain:`. No overlap.
- `gcal:<iCalUID>` and `gcal:<iCalUID>:<start>` (PR #518): prefix `gcal:`.
- `gdrive:...`: planned, prefix `gdrive:`.
- `brain-write-back-claim` values (`packages/agent-runtime/src/brain-write-back.ts:270`): 64-character lowercase hex SHA-256 digests with no colon, so they cannot start with `team:`, `task:` or `project:`.
- `file` paths from `PageIndex.ts:81`: File label.

The ids after the prefix are UUIDs, so two keys of one kind cannot collide either.

### Person

- Key: `user:<userId>`.
- Fields: `label` = `user.name`. No email, no role.
- Scope: `org`. Every workspace member can see every other member, which matches the members list.
- Links written: `MEMBER_OF` to the Team copy of each team where `team_member.user_id` is this user.
- Writer: calls `writeBrainPerson` for the copy (required, it is the only Person writer). Then reads `team_member` rows for the user in this workspace and sets `MEMBER_OF` by comparison.
- If `writeBrainPerson` returns `not_member`, see section 5.

### Team

- Key: `team:<teamId>`.
- Fields: `label` = `team.name`, `body` = `team.description` (empty string if null). Owner is not copied.
- Scope: `team` (`teamScope(team.id)`). This matches `listTeams`: plain members see only their teams.
- Links written: none from the team side. `MEMBER_OF` and `BELONGS_TO` point at it and are written by the Person and Task writers.

### Task

- Key: `task:<issueId>`.
- Fields: `label` = `issue.title`, `body` = `issue.description` (empty string if null), `taskStatus` = `issue.status`, `assigneeAgentId` = `issue.assignee_id` only when `assignee_type = 'agent'`. Team, parent, project and human assignee are links, not fields.
- Scope: `teamScope(issue.team_id)` when the task has a team, `org` when it does not. This matches `teamIssueVisibilityCondition` for plain members. For owners and admins it depends on Open decision 3.
- Links written:
  - `BELONGS_TO` to the Team copy, when `team_id` is set.
  - `ASSIGNED_TO` to the Person copy, when `assignee_type = 'user'`.
  - `SUBTASK_OF` to the parent Task copy, when `parent_id` is set.
  - `PART_OF` to the Project copy, when `project_id` is set and the `project` table exists.
- Each edge is set by comparison: at most one target for each, and any other existing target of that edge is unlinked.

### Project (after #522)

- Key: `project:<projectId>`.
- Fields: `label` = `project.title`, `body` = `project.description`. Status, priority, icon and lead are not copied. Lead could become a link later; none of the 13 link names covers it today.
- Scope: `org`. Projects belong to the workspace, and PR #522 lets every member read every project.
- Links written: none from the project side. `PART_OF` points at it from tasks. `ABOUT` from meetings and decisions is written by other sources.

### Body indexing

`addItem` sets `indexed = false` on update (`Brain.ts:1778`). The Person writer never calls `index`, and Person search works through the Note label index. Whether a Note `body` is searchable without calling `brain.index` is not proven in the current tests. The first implementation step is an integration test that writes a Task with a body and searches for a word that only appears in the body. If it fails, writers call `brain.index` after `addItem`.

## 5. Deletes and moves

The writer for each kind starts by reading the Postgres row. A missing row means "delete". That covers deletes from any source, including cascades.

### A new Brain function: `deleteItem`

The Brain has no way to delete a Note. C20 needs one.

```ts
/** Deletes one workspace Note by canonical key, with every link in and out. */
readonly deleteItemByKey: (input: {
  tenantId: WorkspaceId
  canonicalValue: string
}) => Effect.Effect<{ readonly deleted: number }, HelixError | WriteConflict>
```

- Matches `Note` nodes by `source_key` and `workspace_id`, so it cannot touch Files or another workspace.
- Deletes every match, not just the first, which also cleans up any duplicate that slipped through.
- Returns `deleted: 0` when nothing matched, so a retry is safe.
- Removes incoming and outgoing edges. The integration test must prove Helix drops edges with the node. If it does not, the function drops `in_e()` and `out_e()` first, in the style of `deleteFile`.

### Each case

| Case | Postgres | Outbox rows | Brain result |
| --- | --- | --- | --- |
| Task deleted | `issue` row gone. Children get `parent_id = null` by cascade | `task` for the deleted task, `task` for each child | Task copy deleted with all its links. Each child's writer finds no parent and unlinks `SUBTASK_OF` (already gone with the node, so a no-op) |
| Task moved to another team | `team_id` changes | `task` | Copy scope changes to the new team. `BELONGS_TO` to the old team unlinked, to the new team linked |
| Task moved from a team to the workspace | `team_id` becomes null | `task` | Scope becomes `org`. `BELONGS_TO` unlinked, nothing linked |
| Task moved to another project | `project_id` changes | `task` | `PART_OF` to the old project unlinked, to the new one linked |
| Task reassigned (human to human, human to agent, unassigned) | `assignee_*` changes | `task` | `ASSIGNED_TO` set by comparison. `assigneeAgentId` set or cleared |
| Person leaves a team | `team_member` row gone | `person` | `MEMBER_OF` to that team unlinked. Open issues reassigned to the owner in the same transaction (`teams.ts:988`) each enqueue `task`, so `ASSIGNED_TO` moves too |
| User removed from the workspace | `member` row gone, `team_member` rows stay (section 2 gap) | `person` | `writeBrainPerson` returns `not_member`. The writer removes every `MEMBER_OF` from that Person. The Person copy stays (Open decision 5). `ASSIGNED_TO` links from tasks stay, because the tasks in Postgres are still assigned to that user |
| Team deleted | `team` row gone. `team_member` rows cascade. Issues block the delete | `team`, and `person` for each former member | Team copy deleted with its incoming `MEMBER_OF` links. Person writers find no team and have nothing to unlink |
| Project deleted (#522) | `project` row gone. Its issues get `project_id = null` in the same transaction | `project`, and `task` for each of its tasks | Project copy deleted with every incoming `PART_OF`. Task writers find no project and have nothing to unlink |
| Workspace deleted | everything cascades, including outbox rows | none survive | Nothing. Out of scope (Open decision 6) |

## 6. The one-time copy

Existing rows were written before the triggers existed, so they have no copies. The one-time copy does not write to the Brain itself. It fills the outbox, and the drainer does the work. This reuses the writers, the retries, and the duplicate protection, and it means the copy and live edits can never race.

`scripts/brain-sync-backfill.mjs`:

- `--dry-run` (default): reads Postgres and prints counts per workspace and kind: members, teams, tasks (with and without team), and projects if the table exists. Writes nothing. Also prints how many outbox rows already exist.
- `--apply`: runs one `insert into brain_sync_outbox ... select ... on conflict do nothing` per kind, in one transaction. Prints the counts inserted.
- `--workspace <id>`: limits either mode to one workspace.
- Reads `DATABASE_URL` only. Needs no Helix credentials, because it never talks to Helix.
- Order does not matter, because writers create missing link targets.
- Following the repo rule on one-time migrations, the script is deleted in a follow-up PR once it has run on every environment.

A full copy of a workspace with a few thousand tasks drains in a few minutes at one batch per minute. The batch size is tuned with the first local run (Open decision 4).

## 7. The contract for projects

PR #522 says, in "Brain synchronization": "C20 will provide the canonical `recordBrainChange(...)` contract and add synchronization for existing and new projects." Its `createProject`, `updateProject` and `deleteProject` (`apps/web/src/lib/server/projects.ts` in #522) each run in one `db.transaction`, so a call would fit.

With triggers, Kolar's code calls nothing. The contract becomes:

- C20 adds a trigger on `project`, in C20's migration if #522 has merged by then, or in a follow-up migration if not.
- `deleteProject` already clears `issue.project_id` in its transaction. The `issue` trigger enqueues each task, and the `project` trigger enqueues the project. Nothing to add.
- #522 should not add a `recordBrainChange` call or a placeholder. If it already has one when C20 lands, C20 removes it.

The one thing C20 needs from #522 is unchanged: `project.id`, `workspace_id`, `title` and `description`. The PR has those.

This changes what #522's description promises, so Kolar should agree before C20 starts (Open decision 8).

## 8. Order of delivery

**Proposal: ship people, teams and tasks first. Add projects after #522 merges.**

People, teams and tasks do not depend on #522. Waiting would leave the Brain without any native copies for no gain. The task writer already handles `project_id` as "link if the project table exists", so adding projects later is one trigger, one writer, and one backfill run with `--kind project`.

Split into three PRs, each provable on its own:

1. `deleteItemByKey` in `@garden/brain`, with Helix integration tests.
2. Outbox table, triggers on `user`, `member`, `team`, `team_member`, `issue`, the drainer cron, the three writers, docs, and the backfill script.
3. Project trigger and writer, after #522.

## 9. Done when, and how to test it

### Done when

- Each person, team, task, and (after #522) project in a workspace has exactly one copy in the Brain with the fields in section 4.
- A change and its outbox row commit together or not at all, for every path in section 2, including Better Auth writes and cascades.
- A failed Brain write is retried until it succeeds. No outbox row is deleted without a successful write.
- No user-facing request calls Helix for sync. Save latency is unchanged apart from the trigger insert.
- Deleting a task removes its copy and all its links. Moving it between teams, to the workspace, or between projects changes its scope and links.
- Removing a person from a team removes their `MEMBER_OF` link.
- Deleting a project removes its copy and every `PART_OF` link to it.
- `docs/concepts/features/brain-item-types.md` loses the outbox line from "Out of scope". A new `docs/concepts/features/brain-sync.md` describes the outbox, the drainer and the failure behavior. The storage diagram in `docs/diagrams/` gains the outbox table and the drain path, per `docs/diagrams/manifest.json`.

### How to test it

All tests run on a local Postgres and a local Helix. Nothing runs against garden-dev, staging or production.

**Trigger tests** (`packages/db/src/__tests__/brain-sync-triggers.test.ts`, real Postgres):

- Each row in the trigger table in section 3 enqueues the right `(kind, entity)`.
- `UPDATE issue set active_run_id = ...`, `position`, `source_summary`: no row.
- A rolled-back transaction leaves no outbox row.
- Ten updates to one issue leave one row with `version = 10`.
- Deleting a parent issue enqueues every child.
- Deleting a team enqueues its former members.
- `user.name` change enqueues one row per workspace.

**Drainer tests** (fake Brain, real Postgres):

- Success deletes the row. Failure keeps it, bumps `attempts`, and sets `next_attempt_at` by the backoff.
- A row whose `version` moves during the write is not deleted.
- Two concurrent drains never claim the same row.

**Writer tests against local Helix** (`GARDEN_ITEST_HELIX=1`, following `packages/brain/tests/brain-graph.test.ts:43`; Brain-only tests in `packages/brain/tests/`, Postgres-plus-Helix tests next to `apps/web/src/lib/server/brain-person.integration.test.ts`):

- Each done-when case, end to end: write Postgres, drain, then assert the copy's fields, scope, and links with `read` and `neighborhood`.
- Task body search finds a word only in the body (section 4, "Body indexing").
- `deleteItemByKey` removes the node and its incoming and outgoing edges, and returns `0` on a second call.
- Running a writer twice leaves the same graph and one node.
- Helix stopped: drain fails, rows stay, saves still succeed. Helix restarted: the next drain writes the latest state.

**Backfill test:** `--dry-run` counts match seeded rows and write nothing. `--apply` twice inserts each row once.

## 10. Open decisions

1. **Triggers, written by hand.** The repo rule says not to hand-write schema SQL. Trigger functions cannot be expressed in Drizzle. Proposal: allow it for these trigger functions only, written with `drizzle-kit generate --custom` so they stay in the migration journal, and keep the outbox table itself in Drizzle. Why: it is the only design that keeps Better Auth writes and cascades atomic with their outbox row.

2. **Latency: cron only, or cron plus an after-commit kick.** Cron only means a change reaches the Brain within about a minute. A best-effort `ctx.waitUntil(drain())` after the issue and team routes would cut that to about a second for user edits. Proposal: cron only for the first PR, then add the kick if a real flow (an agent reading a task it just created) needs it. Why: one mechanism is simpler to prove, and the kick never changes correctness.

3. **Owners and admins cannot see team-scoped copies today, and neither can agents.** `teamIssueVisibilityCondition` lets owners and admins see every team issue, but a Brain `team` scope only matches viewers whose `teamIds` contain that team. Worse, every Brain search caller on `dev` passes an empty `teamIds` (for example `packages/agent-runtime/src/agent-tools/brain.ts:439`), so team-scoped Task and Team copies would be invisible to everyone, agents included. That fails the "agents can see them" goal. Proposal: add one shared server function that builds a `ScopeViewer` from Postgres (all team ids for owners and admins, `team_member` team ids for everyone else) and use it in every Brain read. Why: it fixes the gap in one place, and it is the read-side half of the scope rule this spec writes. It crosses package boundaries, so it needs your call, and it could ship as its own PR before C20 PR 2.

4. **Tuning numbers.** Batch size per cron run, the claim lease length, and the backoff curve (`min(2^attempts, 30)` minutes, alert after 10 attempts). Proposal: start with those, and set batch size and lease from the first measured local drain against Workers CPU and subrequest limits rather than guessing now.

5. **Keep or delete the Person when a user leaves the workspace.** Proposal: keep the copy, remove its `MEMBER_OF` links. Why: meetings (`ATTENDED_BY`), documents (`AUTHORED_BY`) and old tasks still point at that person, and deleting the node would erase who attended or did the work. The name stays visible to remaining members, which matches how Postgres keeps the user row.

6. **Workspace deletion.** The outbox rows cascade away with the workspace, so the Brain keeps that workspace's copies. Proposal: leave it out of C20. Deleting a whole workspace's Brain data belongs to a workspace-deletion flow that also handles Files and every other source.

7. **Removed workspace members keep their `team_member` rows.** Found in section 2. Proposal: fix in a separate small PR that deletes a user's `team_member` rows for that workspace when they are removed. C20 does not depend on it, because the Person writer checks membership first and drops all `MEMBER_OF` links for a non-member.

8. **PR #522's contract.** #522 expects C20 to provide `recordBrainChange(...)`. With triggers, #522 calls nothing. Proposal: tell Kolar before C20 PR 2 opens, and ask #522 not to add a placeholder call. Why: a call that does nothing would mislead the next reader.

9. **Agent team membership.** Agents can be team members, but agents have no Brain item, so C20 writes no `MEMBER_OF` for them. Proposal: leave it until agents get Brain items. Why: there is nothing to link to.
