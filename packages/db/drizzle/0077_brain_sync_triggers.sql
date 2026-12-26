-- C20 Brain sync triggers (docs/concepts/features/brain-sync.md).
-- Each trigger only records which entity changed; the drainer reads Postgres
-- and makes the Brain match. Hand-written SQL is an approved exception to the
-- Drizzle-generated rule, for these trigger functions only.
--
-- Drizzle runs every pending migration in one transaction, so `set local`
-- applies to the rest of that run, and a lock timeout rolls everything back.
-- Ship this migration in a deploy with no other slow migration.
--
-- Recovery is a forward migration, never an edit to this one. Drop these
-- triggers and functions; keep the outbox so pending notes survive:
--   triggers  brain_sync_user_update (user), brain_sync_member_write (member),
--             brain_sync_team_write, brain_sync_team_update (team),
--             brain_sync_team_member_write (team_member),
--             brain_sync_issue_write, brain_sync_issue_update (issue),
--             brain_sync_project_write, brain_sync_project_update (project)
--   functions brain_sync_enqueue_user, _member, _team, _team_member, _issue, _project
set local lock_timeout = '5s';
--> statement-breakpoint
grant insert, update on public.brain_sync_outbox to current_user;
--> statement-breakpoint
create function public.brain_sync_enqueue_user() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    select m.organization_id, 'person', new.id
    from public.member m where m.user_id = new.id
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  return null;
end
$$;
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_user() from public;
--> statement-breakpoint
create function public.brain_sync_enqueue_member() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (old.organization_id, 'person', old.user_id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  else
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (new.organization_id, 'person', new.user_id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  return null;
end
$$;
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_member() from public;
--> statement-breakpoint
create function public.brain_sync_enqueue_team() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (old.workspace_id, 'team', old.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  else
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (new.workspace_id, 'team', new.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  return null;
end
$$;
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_team() from public;
--> statement-breakpoint
create function public.brain_sync_enqueue_team_member() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
  if old.user_id is not null then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (old.workspace_id, 'person', old.user_id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  else
  if new.user_id is not null then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (new.workspace_id, 'person', new.user_id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  end if;
  return null;
end
$$;
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_team_member() from public;
--> statement-breakpoint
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
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_issue() from public;
--> statement-breakpoint
create function public.brain_sync_enqueue_project() returns trigger
  language plpgsql
  security invoker
  set search_path = pg_catalog, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (old.workspace_id, 'project', old.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  else
    insert into public.brain_sync_outbox as o (workspace_id, kind, entity_id)
    values (new.workspace_id, 'project', new.id)
    on conflict (workspace_id, kind, entity_id) do update
      set version = o.version + 1, next_attempt_at = least(o.next_attempt_at, now()),
          attempts = 0, last_error = null;
  end if;
  return null;
end
$$;
--> statement-breakpoint
revoke all on function public.brain_sync_enqueue_project() from public;
--> statement-breakpoint
create trigger brain_sync_user_update
  after update on public."user"
  for each row
  when (old.name is distinct from new.name)
  execute function public.brain_sync_enqueue_user();
--> statement-breakpoint
create trigger brain_sync_member_write
  after insert or delete on public.member
  for each row
  execute function public.brain_sync_enqueue_member();
--> statement-breakpoint
create trigger brain_sync_team_write
  after insert or delete on public.team
  for each row
  execute function public.brain_sync_enqueue_team();
--> statement-breakpoint
create trigger brain_sync_team_update
  after update on public.team
  for each row
  when (old.name is distinct from new.name
     or old.description is distinct from new.description)
  execute function public.brain_sync_enqueue_team();
--> statement-breakpoint
create trigger brain_sync_team_member_write
  after insert or delete on public.team_member
  for each row
  execute function public.brain_sync_enqueue_team_member();
--> statement-breakpoint
create trigger brain_sync_issue_write
  after insert or delete on public.issue
  for each row
  execute function public.brain_sync_enqueue_issue();
--> statement-breakpoint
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
--> statement-breakpoint
create trigger brain_sync_project_write
  after insert or delete on public.project
  for each row
  execute function public.brain_sync_enqueue_project();
--> statement-breakpoint
create trigger brain_sync_project_update
  after update on public.project
  for each row
  when (old.title is distinct from new.title
     or old.description is distinct from new.description)
  execute function public.brain_sync_enqueue_project();
