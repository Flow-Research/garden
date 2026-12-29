import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  MIGRATIONS_DIR,
  startTestDb,
  type TestDb,
} from '../testing/container.js'

describe('project migration', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb({ migrationsUpTo: 72 })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('clears legacy project references and enforces workspace-safe keys', async () => {
    const user = randomUUID()
    const workspace = randomUUID()
    const otherWorkspace = randomUUID()
    const agent = randomUUID()
    const issue = randomUUID()
    const automation = randomUUID()
    const orphan = randomUUID()
    const project = randomUUID()
    const notices: string[] = []
    const client = await testDb.pool.connect()
    client.on('notice', (notice) => notices.push(notice.message ?? ''))
    try {
      await client.query('INSERT INTO "user" (id, email) VALUES ($1, $2)', [
        user,
        `${user}@example.test`,
      ])
      await client.query(
        'INSERT INTO organization (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)',
        [
          workspace,
          'First',
          workspace,
          otherWorkspace,
          'Second',
          otherWorkspace,
        ],
      )
      await client.query(
        'INSERT INTO agent (id, workspace_id, owner_user_id, name, role_title) VALUES ($1, $2, $3, $4, $5)',
        [agent, workspace, user, 'Agent', 'Assistant'],
      )
      await client.query(
        'INSERT INTO issue (id, workspace_id, number, title, created_by, project_id) VALUES ($1, $2, 1, $3, $4, $5)',
        [issue, workspace, 'Issue', user, orphan],
      )
      await client.query(
        'INSERT INTO automation (id, workspace_id, title, assignee_agent_id, created_by, project_id) VALUES ($1, $2, $3, $4, $5, $6)',
        [automation, workspace, 'Automation', agent, user, orphan],
      )
    } finally {
      client.release()
    }
    await migrate(testDb.db, { migrationsFolder: MIGRATIONS_DIR })
    expect(notices).toContain(
      'Cleared orphan project references: 1 issues, 1 automations',
    )
    const rows = await testDb.pool.query(
      'SELECT project_id FROM issue WHERE id = $1 UNION ALL SELECT project_id FROM automation WHERE id = $2',
      [issue, automation],
    )
    expect(rows.rows.map((row) => row.project_id)).toEqual([null, null])
    await testDb.pool.query(
      'INSERT INTO project (id, workspace_id, title) VALUES ($1, $2, $3)',
      [project, otherWorkspace, 'Other project'],
    )
    for (const table of ['issue', 'automation']) {
      const id = table === 'issue' ? issue : automation
      await expect(
        testDb.pool.query(
          `UPDATE "${table}" SET project_id = $1 WHERE id = $2`,
          [project, id],
        ),
      ).rejects.toMatchObject({ code: '23503' })
      await expect(
        testDb.pool.query(
          `UPDATE "${table}" SET project_id = $1 WHERE id = $2`,
          [randomUUID(), id],
        ),
      ).rejects.toMatchObject({ code: '23503' })
    }
    await testDb.pool.query(
      'UPDATE project SET workspace_id = $1 WHERE id = $2',
      [workspace, project],
    )
    await testDb.pool.query('UPDATE issue SET project_id = $1 WHERE id = $2', [
      project,
      issue,
    ])
    await testDb.pool.query(
      'UPDATE automation SET project_id = $1 WHERE id = $2',
      [project, automation],
    )
    await expect(
      testDb.pool.query('DELETE FROM project WHERE id = $1', [project]),
    ).rejects.toMatchObject({ code: '23503' })
  })
})
