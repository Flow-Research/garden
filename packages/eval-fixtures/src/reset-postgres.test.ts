import { randomUUID } from 'node:crypto'
import { schema } from '@garden/db'
import { startTestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { expect, it } from 'vitest'
import {
  countPostgres,
  evalOwnerId,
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
      await tx.insert(schema.issue).values({
        id: issueId,
        workspaceId: original.workspaceId,
        teamId,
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
    expect(
      await db.$count(schema.account, eq(schema.account.id, account.id)),
    ).toBe(1)
  })().finally(cleanup)
})
