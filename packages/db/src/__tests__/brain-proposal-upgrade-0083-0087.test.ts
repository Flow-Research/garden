import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { expect, it } from 'vitest'
import { MIGRATIONS_DIR, startTestDb } from '../testing/container.js'

it('upgrades existing brain proposals through migrations 0083 to 0087', async (test) => {
  const testDb = await startTestDb({ migrationsUpTo: 82 })
  test.onTestFinished(() => testDb.cleanup())

  const workspaceId = randomUUID()
  const ownerId = randomUUID()
  const memberId = randomUUID()
  await testDb.pool.query(
    'INSERT INTO organization (id, name, slug) VALUES ($1, $2, $3)',
    [workspaceId, 'Garden upgrade test', `garden-${workspaceId}`],
  )
  await testDb.pool.query(
    'INSERT INTO "user" (id, email) VALUES ($1, $2), ($3, $4)',
    [
      ownerId,
      `owner-${ownerId}@example.test`,
      memberId,
      `member-${memberId}@example.test`,
    ],
  )
  await testDb.pool.query(
    `INSERT INTO "member" (id, organization_id, user_id, role, created_at)
     VALUES ($1, $2, $3, 'owner', '2026-01-01T00:00:00Z'),
            ($4, $2, $5, 'member', '2026-01-02T00:00:00Z')`,
    [randomUUID(), workspaceId, ownerId, randomUUID(), memberId],
  )

  const proposalInputs = [
    {
      name: 'pending fact',
      status: 'pending',
      kind: 'fact',
      scope: { kind: 'org' },
    },
    {
      name: 'pending legacy decision',
      status: 'pending',
      kind: ' Decision ',
      scope: { kind: 'org' },
    },
    {
      name: 'approved decision',
      status: 'approved',
      kind: 'decision',
      scope: { kind: 'org' },
    },
    {
      name: 'rejected fact',
      status: 'rejected',
      kind: 'fact',
      scope: { kind: 'org' },
    },
    {
      name: 'pending user fact',
      status: 'pending',
      kind: 'fact',
      scope: { kind: 'user', userId: memberId },
    },
  ] as const
  const proposalIds = new Map<string, string>()
  for (const [index, proposal] of proposalInputs.entries()) {
    const id = randomUUID()
    proposalIds.set(proposal.name, id)
    await testDb.pool.query(
      `INSERT INTO brain_write_proposal
        (id, workspace_id, run_id, operation_key, claim_hash, claim, kind,
         confidence, scope, evidence, status, decided_by, decided_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0.8, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        workspaceId,
        `upgrade-run-${index}`,
        `upgrade-operation-${index}`,
        `upgrade-hash-${index}`,
        proposal.name,
        proposal.kind,
        JSON.stringify(proposal.scope),
        JSON.stringify([{ source: `evidence-${index}` }]),
        proposal.status,
        proposal.status === 'pending' ? null : ownerId,
        proposal.status === 'pending' ? null : '2026-01-03T00:00:00Z',
        '2026-01-02T00:00:00Z',
      ],
    )
  }
  const before = await testDb.pool.query<{
    id: string
    value: Record<string, unknown>
  }>(
    'SELECT id, to_jsonb(proposal) AS value FROM brain_write_proposal proposal ORDER BY id',
  )

  await migrate(testDb.db, { migrationsFolder: MIGRATIONS_DIR })

  const after = await testDb.pool.query<{
    id: string
    value: Record<string, unknown>
  }>(
    'SELECT id, to_jsonb(proposal) AS value FROM brain_write_proposal proposal ORDER BY id',
  )
  expect(after.rows).toHaveLength(before.rows.length)
  expect(after.rows.map(({ id }) => id)).toEqual(
    before.rows.map(({ id }) => id),
  )

  const beforeById = new Map(before.rows.map(({ id, value }) => [id, value]))
  const afterById = new Map(after.rows.map(({ id, value }) => [id, value]))
  const originalColumns = Object.keys(before.rows[0]?.value ?? {})
  for (const [id, prior] of beforeById) {
    const current = afterById.get(id)
    expect(current).toBeDefined()
    const expectedStatus =
      id === proposalIds.get('pending legacy decision')
        ? 'superseded'
        : prior.status
    expect(
      Object.fromEntries(
        originalColumns.map((column) => [column, current?.[column]]),
      ),
    ).toEqual({ ...prior, status: expectedStatus })
  }

  const expectedReviewer = new Map([
    [proposalIds.get('pending fact')!, ownerId],
    [proposalIds.get('pending legacy decision')!, ownerId],
    [proposalIds.get('approved decision')!, null],
    [proposalIds.get('rejected fact')!, null],
    [proposalIds.get('pending user fact')!, memberId],
  ])
  for (const row of after.rows) {
    expect(row.value).toMatchObject({
      proposal_type: 'knowledge',
      review_version: 0,
      approved_version: null,
      publish_status: 'not_required',
      source_meeting_item_id: null,
      supporting_passage: null,
      links: null,
      source_document_key: null,
      source_document_revision: null,
      assigned_reviewer_id: expectedReviewer.get(row.id),
    })
  }
  expect(
    afterById.get(proposalIds.get('pending legacy decision')!)?.status,
  ).toBe('superseded')
  expect(after.rows.map(({ value }) => value.status).sort()).toEqual([
    'approved',
    'pending',
    'pending',
    'rejected',
    'superseded',
  ])

  const publishJobId = randomUUID()
  await testDb.pool.query(
    `INSERT INTO brain_publish_job (id, workspace_id, proposal_id, operation_key, approved_version)
     VALUES ($1, $2, $3, $4, 0)`,
    [
      publishJobId,
      workspaceId,
      proposalIds.get('approved decision'),
      'upgrade-publish',
    ],
  )
  const publishJob = await testDb.pool.query(
    'SELECT status, attempts, lease_until, lease_token, last_error, completed_at FROM brain_publish_job WHERE id = $1',
    [publishJobId],
  )
  expect(publishJob.rows[0]).toMatchObject({
    status: 'pending',
    attempts: 0,
    lease_until: null,
    lease_token: null,
    last_error: null,
    completed_at: null,
  })
})
