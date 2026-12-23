import { randomUUID } from 'node:crypto'
import {
  AgentPermissionsSchema,
  DEFAULT_AGENT_PERMISSIONS,
} from '@garden/core/agents/permissions'
import { schema } from '@garden/db'
import { startTestDb } from '@garden/db/testing'
import { eq, sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import {
  countPostgres,
  evalOwnerId,
  isEvalSeed,
  lockReset,
  seedPostgres,
  wipePostgres,
} from './reset-postgres.ts'
import { trialIdentity } from './trial-identity.ts'

it('repeats the reset without changing counts, trial IDs or the eval account', async () => {
  const { db, cleanup } = await startTestDb()
  await (async () => {
    const email = 'garden-eval@example.test'
    const [user] = await db.insert(schema.user).values({ email }).returning()
    if (!user) throw new Error('missing eval user')
    const [account] = await db
      .insert(schema.account)
      .values({
        providerId: 'credential',
        accountId: user.id,
        userId: user.id,
      })
      .returning()
    if (!account) throw new Error('missing eval credentials')
    const original = trialIdentity('42-1', 'answers.brief', 1)
    const trial = trialIdentity('42-1', 'answers.brief', 2)
    await db.transaction(async (tx) => {
      await seedPostgres(tx, original, user.id)
      const pendingAgentId = randomUUID()
      const capabilityId = randomUUID()
      const teamId = randomUUID()
      const issueId = randomUUID()

      await tx.insert(schema.team).values({
        id: teamId,
        workspaceId: original.workspaceId,
        name: 'Eval team',
        ownerUserId: user.id,
        createdBy: user.id,
      })
      // project and team foreign keys on issue and automation are RESTRICT,
      // so Postgres checks them mid-cascade; these rows prove the wipe order.
      const projectId = randomUUID()
      await tx.insert(schema.project).values({
        id: projectId,
        workspaceId: original.workspaceId,
        title: 'Eval project',
      })
      await tx.insert(schema.automation).values({
        id: randomUUID(),
        workspaceId: original.workspaceId,
        projectId,
        title: 'Project eval automation',
        assigneeAgentId: original.agentId,
        createdBy: user.id,
      })
      await tx.insert(schema.issue).values({
        id: issueId,
        workspaceId: original.workspaceId,
        teamId,
        projectId,
        number: 1,
        title: 'Team-assigned eval issue',
        createdBy: user.id,
      })
      await tx.insert(schema.agent).values({
        id: pendingAgentId,
        workspaceId: original.workspaceId,
        ownerUserId: user.id,
        name: 'Proposed eval agent',
        status: 'pending_approval',
      })
      await tx.insert(schema.agentProposalRequest).values({
        id: randomUUID(),
        agentId: original.agentId,
        pendingAgentId,
        issueId,
      })
      await tx.insert(schema.capability).values({
        id: capabilityId,
        connectorType: 'eval-test',
        name: 'read',
      })
      await tx.insert(schema.permissionGrant).values({
        id: randomUUID(),
        agentId: original.agentId,
        capabilityId,
        grantedBy: user.id,
      })
      await tx.insert(schema.connectionGrant).values({
        id: randomUUID(),
        agentId: pendingAgentId,
        connectorId: 'eval-test',
        grantedBy: user.id,
      })
      await tx.insert(schema.permissionRequest).values({
        id: randomUUID(),
        agentId: original.agentId,
        issueId,
        capabilityId,
      })
      await tx.insert(schema.invocationLog).values({
        id: randomUUID(),
        agentId: original.agentId,
        capabilityId,
      })

      const [document] = await tx
        .insert(schema.document)
        .values({
          workspaceId: original.workspaceId,
          ownerUserId: user.id,
          filename: 'fixture.md',
          fileType: 'md',
        })
        .returning()
      if (!document) throw new Error('missing eval document')
      await tx.insert(schema.documentVersion).values({
        documentId: document.id,
        storagePath: 'eval/fixture.md',
        source: 'upload',
        versionNumber: 1,
      })
      await tx.insert(schema.brainRetrieval).values({
        workspaceId: original.workspaceId,
        surface: 'chat',
        source: 'tool',
        query: 'fixture',
        scope: { teamIds: [], userId: null },
      })
      await tx.insert(schema.brainWriteProposal).values({
        workspaceId: original.workspaceId,
        runId: 'fixture',
        operationKey: 'fixture',
        claimHash: 'fixture',
        claim: 'fixture',
        kind: 'note',
        confidence: 1,
        scope: { kind: 'org' },
      })
    })

    async function reset() {
      await db.transaction(async (tx) => {
        await lockReset(tx)
        const ownerId = await evalOwnerId(tx, email)
        await wipePostgres(tx)
        await seedPostgres(tx, trial, ownerId)
      })
      return countPostgres(db)
    }
    const first = await reset()
    expect(first).toMatchObject({
      organization: 1,
      member: 1,
      agent: 1,
      brain_retrieval: 0,
      brain_write_proposal: 0,
      document: 0,
      document_version: 0,
      agent_proposal_request: 0,
      permission_grant: 0,
      connection_grant: 0,
      permission_request: 0,
      invocation_log: 0,
      issue: 0,
    })
    expect(await reset()).toEqual(first)
    expect(
      await db.select({ id: schema.organization.id }).from(schema.organization),
    ).toEqual([{ id: trial.workspaceId }])
    expect(await db.select({ id: schema.agent.id }).from(schema.agent)).toEqual(
      [{ id: trial.agentId }],
    )
    const [agent] = await db
      .select({ permissions: schema.agent.permissions })
      .from(schema.agent)
      .where(eq(schema.agent.id, trial.agentId))
    expect(agent?.permissions).toEqual(DEFAULT_AGENT_PERMISSIONS)
    expect(AgentPermissionsSchema.safeParse(agent?.permissions).success).toBe(
      true,
    )
    expect(
      await db.$count(schema.account, eq(schema.account.id, account.id)),
    ).toBe(1)
  })().finally(cleanup)
})

it('seeds an agent without permissions only when a trial asks for it', async () => {
  const { db, cleanup } = await startTestDb()
  await (async () => {
    const [user] = await db
      .insert(schema.user)
      .values({ email: 'garden-eval@example.test' })
      .returning()
    if (!user) throw new Error('missing eval user')
    const crash = trialIdentity('42-1', 'durability.crash', 1)
    await db.transaction((tx) =>
      seedPostgres(tx, crash, user.id, 'agent_without_permissions'),
    )
    const readAgents = () =>
      db
        .select({ id: schema.agent.id, permissions: schema.agent.permissions })
        .from(schema.agent)
    const [crashAgent] = await readAgents()
    expect(crashAgent).toEqual({ id: crash.agentId, permissions: null })
    // The run authority parses permissions the same way and refuses this agent.
    expect(
      AgentPermissionsSchema.safeParse(crashAgent?.permissions).success,
    ).toBe(false)

    const next = trialIdentity('42-1', 'answers.brief', 1)
    await db.transaction(async (tx) => {
      await wipePostgres(tx)
      await seedPostgres(tx, next, user.id)
    })
    expect(await readAgents()).toEqual([
      { id: next.agentId, permissions: DEFAULT_AGENT_PERMISSIONS },
    ])
  })().finally(cleanup)
})

it('accepts only the seeds it defines', () => {
  expect(isEvalSeed('default')).toBe(true)
  expect(isEvalSeed('agent_without_permissions')).toBe(true)
  expect(isEvalSeed('toString')).toBe(false)
  expect(isEvalSeed('')).toBe(false)
})

/**
 * Every foreign key that does not cascade and points into a table the
 * organization delete reaches. wipePostgres must clear each one's rows first.
 * A new entry here means a new table that can block the reset.
 */
const BLOCKING_FOREIGN_KEYS = [
  'agent_proposal_request_agent_id_agent_id_fk',
  'agent_proposal_request_pending_agent_id_agent_id_fk',
  'automation_project_workspace_fk',
  'brain_retrieval_workspace_id_organization_id_fk',
  'brain_write_proposal_workspace_id_organization_id_fk',
  'connection_grant_agent_id_agent_id_fk',
  'document_version_document_id_document_id_fk',
  'invocation_log_agent_id_agent_id_fk',
  'issue_project_workspace_fk',
  'issue_team_workspace_fk',
  'permission_grant_agent_id_agent_id_fk',
  'permission_request_agent_id_agent_id_fk',
]

it('knows every foreign key that can block the organization delete', async () => {
  const { db, cleanup } = await startTestDb()
  const result = await db
    .execute<{ name: string }>(
      sql`
        with recursive reached(table_oid) as (
          select 'public.organization'::regclass::oid
          union
          select c.conrelid from pg_constraint c
          join reached r on c.confrelid = r.table_oid
          where c.contype = 'f' and c.confdeltype = 'c'
        )
        select c.conname as name from pg_constraint c
        where c.contype = 'f'
          and c.confrelid in (select table_oid from reached)
          and (
            c.confdeltype = 'r'
            or (c.confdeltype = 'a'
              and c.conrelid not in (select table_oid from reached))
          )
        order by c.conname`,
    )
    .finally(cleanup)
  expect(result.rows.map((row) => row.name)).toEqual(BLOCKING_FOREIGN_KEYS)
})
