import { randomUUID } from 'node:crypto'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  MIGRATIONS_DIR,
  startTestDb,
  type TestDb,
} from '../testing/container.js'

describe('brain proposal reviewer backfill', () => {
  let testDb: TestDb
  const workspaceId = randomUUID()
  const otherWorkspaceId = randomUUID()
  const emptyWorkspaceId = randomUUID()
  const ownerId = randomUUID()
  const adminId = randomUUID()
  const memberId = randomUUID()
  const outsiderId = randomUUID()
  const otherOwnerId = randomUUID()
  const assignedReviewerId = adminId
  const proposals = {
    org: randomUUID(),
    team: randomUUID(),
    user: randomUUID(),
    outsider: randomUUID(),
    assigned: randomUUID(),
    approved: randomUUID(),
    decision: randomUUID(),
    otherWorkspace: randomUUID(),
    emptyWorkspace: randomUUID(),
  }

  beforeAll(async () => {
    // Seed after 0085 so the rows represent proposals created before
    // assigned_reviewer_id existed.
    testDb = await startTestDb({ migrationsUpTo: 85 })
    await testDb.pool.query(
      `INSERT INTO "user" (id, email) VALUES
        ($1, $2), ($3, $4), ($5, $6), ($7, $8), ($9, $10)`,
      [
        ownerId,
        `${ownerId}@example.test`,
        adminId,
        `${adminId}@example.test`,
        memberId,
        `${memberId}@example.test`,
        outsiderId,
        `${outsiderId}@example.test`,
        otherOwnerId,
        `${otherOwnerId}@example.test`,
      ],
    )
    await testDb.pool.query(
      `INSERT INTO organization (id, name, slug) VALUES
        ($1, 'Main', $4), ($2, 'Other', $5), ($3, 'Empty', $6)`,
      [
        workspaceId,
        otherWorkspaceId,
        emptyWorkspaceId,
        `workspace-${workspaceId}`,
        `workspace-${otherWorkspaceId}`,
        `workspace-${emptyWorkspaceId}`,
      ],
    )
    await testDb.pool.query(
      `INSERT INTO "member" (id, organization_id, user_id, role, created_at) VALUES
        ($1, $2, $3, 'admin', '2026-01-01T00:00:00Z'),
        ($4, $2, $5, 'owner', '2026-02-01T00:00:00Z'),
        ($6, $2, $7, 'member', '2026-03-01T00:00:00Z'),
        ($8, $9, $10, 'owner', '2026-01-01T00:00:00Z')`,
      [
        randomUUID(),
        workspaceId,
        adminId,
        randomUUID(),
        ownerId,
        randomUUID(),
        memberId,
        randomUUID(),
        otherWorkspaceId,
        otherOwnerId,
      ],
    )
    const insert = (
      id: string,
      workspace: string,
      scope: Record<string, string>,
      options: {
        status?: string
        proposalType?: string
        assignedReviewerId?: string | null
      } = {},
    ) =>
      testDb.pool.query(
        `INSERT INTO brain_write_proposal
          (id, workspace_id, run_id, operation_key, claim_hash, claim, kind,
           confidence, scope, proposal_type, status, assigned_reviewer_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'rule', 0.9, $7, $8, $9, $10)`,
        [
          id,
          workspace,
          `run-${id}`,
          `operation-${id}`,
          `hash-${id}`,
          `Claim ${id}`,
          JSON.stringify(scope),
          options.proposalType ?? 'knowledge',
          options.status ?? 'pending',
          options.assignedReviewerId ?? null,
        ],
      )
    await insert(proposals.org, workspaceId, { kind: 'org' })
    await insert(proposals.team, workspaceId, {
      kind: 'team',
      teamId: randomUUID(),
    })
    await insert(proposals.user, workspaceId, {
      kind: 'user',
      userId: memberId,
    })
    await insert(proposals.outsider, workspaceId, {
      kind: 'user',
      userId: outsiderId,
    })
    await insert(
      proposals.assigned,
      workspaceId,
      { kind: 'org' },
      {
        assignedReviewerId,
      },
    )
    await insert(
      proposals.approved,
      workspaceId,
      { kind: 'org' },
      {
        status: 'approved',
      },
    )
    await insert(
      proposals.decision,
      workspaceId,
      { kind: 'org' },
      { proposalType: 'decision' },
    )
    await insert(proposals.otherWorkspace, otherWorkspaceId, { kind: 'org' })
    await insert(proposals.emptyWorkspace, emptyWorkspaceId, { kind: 'org' })
    await migrate(testDb.db, { migrationsFolder: MIGRATIONS_DIR })
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('assigns legacy pending knowledge proposals to an eligible reviewer', async () => {
    const rows = await testDb.pool.query<{
      id: string
      assigned_reviewer_id: string | null
    }>(
      'SELECT id, assigned_reviewer_id FROM brain_write_proposal WHERE id = ANY($1::uuid[])',
      [Object.values(proposals)],
    )
    const assigned = Object.fromEntries(
      rows.rows.map((row) => [row.id, row.assigned_reviewer_id]),
    )
    expect(assigned).toEqual({
      [proposals.org]: ownerId,
      [proposals.team]: ownerId,
      [proposals.user]: memberId,
      [proposals.outsider]: null,
      [proposals.assigned]: assignedReviewerId,
      [proposals.approved]: null,
      [proposals.decision]: null,
      [proposals.otherWorkspace]: otherOwnerId,
      [proposals.emptyWorkspace]: null,
    })
  })
})

it('supersedes only pending legacy decisions while retaining their history', async (test) => {
  const db = await startTestDb({ migrationsUpTo: 82 })
  test.onTestFinished(() => db.cleanup())
  const workspaceId = randomUUID()
  const reviewerId = randomUUID()
  await db.pool.query(
    "INSERT INTO organization (id, name, slug) VALUES ($1, 'Garden', 'garden')",
    [workspaceId],
  )
  await db.pool.query('INSERT INTO "user" (id, email) VALUES ($1, $2)', [
    reviewerId,
    'owner@example.test',
  ])
  await db.pool.query(
    "INSERT INTO member (id, organization_id, user_id, role) VALUES ($1, $2, $3, 'owner')",
    [randomUUID(), workspaceId, reviewerId],
  )
  await db.pool.query(
    `
    INSERT INTO brain_write_proposal
      (workspace_id, run_id, operation_key, claim_hash, claim, kind, confidence, scope, status)
    SELECT $1, 'run', claim, claim, claim, kind, 0.5, '{"kind":"org"}', status
    FROM (VALUES
      ('A', 'decision', 'pending'),
      ('B', ' Decision ', 'pending'),
      ('C', 'decision', 'approved'),
      ('D', 'decision', 'rejected'),
      ('E', 'fact', 'pending')
    ) AS legacy(claim, kind, status)
  `,
    [workspaceId],
  )
  await migrate(db.db, { migrationsFolder: MIGRATIONS_DIR })
  const result = await db.pool.query(
    'SELECT claim, status, assigned_reviewer_id FROM brain_write_proposal WHERE workspace_id = $1 ORDER BY claim',
    [workspaceId],
  )
  expect(result.rows).toEqual([
    { claim: 'A', status: 'superseded', assigned_reviewer_id: reviewerId },
    { claim: 'B', status: 'superseded', assigned_reviewer_id: reviewerId },
    { claim: 'C', status: 'approved', assigned_reviewer_id: null },
    { claim: 'D', status: 'rejected', assigned_reviewer_id: null },
    { claim: 'E', status: 'pending', assigned_reviewer_id: reviewerId },
  ])
})
