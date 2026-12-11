import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  MIGRATIONS_DIR,
  startTestDb,
  type TestDb,
} from '../testing/container.js'

/** The forward recovery migration that spec section 9 describes. */
const DROP_TRIGGERS = `
  set local lock_timeout = '5s';
  drop trigger if exists brain_sync_user_update on public."user";
  drop trigger if exists brain_sync_member_write on public.member;
  drop trigger if exists brain_sync_team_write on public.team;
  drop trigger if exists brain_sync_team_update on public.team;
  drop trigger if exists brain_sync_team_member_write on public.team_member;
  drop trigger if exists brain_sync_issue_write on public.issue;
  drop trigger if exists brain_sync_issue_update on public.issue;
  drop trigger if exists brain_sync_project_write on public.project;
  drop trigger if exists brain_sync_project_update on public.project;
  drop function if exists public.brain_sync_enqueue_user();
  drop function if exists public.brain_sync_enqueue_member();
  drop function if exists public.brain_sync_enqueue_team();
  drop function if exists public.brain_sync_enqueue_team_member();
  drop function if exists public.brain_sync_enqueue_issue();
  drop function if exists public.brain_sync_enqueue_project();
`

describe('brain sync trigger migration', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb({ migrationsUpTo: 76 })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  const triggers = async () =>
    (
      await testDb.pool.query<{ tgname: string }>(
        `select tgname from pg_trigger where tgname like 'brain_sync_%' order by tgname`,
      )
    ).rows.map((row) => row.tgname)

  const functions = async () =>
    (
      await testDb.pool.query<{ proname: string }>(
        `select proname from pg_proc where proname like 'brain_sync_%'`,
      )
    ).rows

  it('gives up after the lock timeout and leaves nothing installed', async () => {
    const holder = await testDb.pool.connect()
    await holder.query('begin')
    await holder.query('lock table issue in row exclusive mode')
    const startedAt = Date.now()
    const failed = await migrate(testDb.db, {
      migrationsFolder: MIGRATIONS_DIR,
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    const waitedMs = Date.now() - startedAt
    await holder.query('rollback')
    holder.release()

    expect(failed).toMatchObject({
      cause: expect.objectContaining({ code: '55P03' }),
    })
    expect(waitedMs).toBeGreaterThanOrEqual(4_500)
    expect(waitedMs).toBeLessThan(15_000)
    expect(await triggers()).toEqual([])
    expect(await functions()).toEqual([])
  })

  it('installs once the lock is free, and the drop migration keeps the notes', async () => {
    await migrate(testDb.db, { migrationsFolder: MIGRATIONS_DIR })
    expect(await triggers()).toEqual([
      'brain_sync_issue_update',
      'brain_sync_issue_write',
      'brain_sync_member_write',
      'brain_sync_project_update',
      'brain_sync_project_write',
      'brain_sync_team_member_write',
      'brain_sync_team_update',
      'brain_sync_team_write',
      'brain_sync_user_update',
    ])

    const workspaceId = randomUUID()
    await testDb.pool.query(
      'insert into organization (id, name, slug) values ($1, $2, $3)',
      [workspaceId, 'Workspace', workspaceId],
    )
    await testDb.pool.query(
      'insert into project (workspace_id, title) values ($1, $2)',
      [workspaceId, 'Q1'],
    )
    const notes = () => testDb.pool.query('select kind from brain_sync_outbox')
    expect((await notes()).rows).toEqual([{ kind: 'project' }])

    const client = await testDb.pool.connect()
    await client.query('begin')
    await client.query(DROP_TRIGGERS)
    await client.query('commit')
    client.release()

    expect(await triggers()).toEqual([])
    expect(await functions()).toEqual([])
    expect((await notes()).rows).toEqual([{ kind: 'project' }])
    await testDb.pool.query(
      'insert into project (workspace_id, title) values ($1, $2)',
      [workspaceId, 'Q2'],
    )
    expect((await notes()).rows).toHaveLength(1)
  })
})
