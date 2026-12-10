import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import type { IssueRunToolState } from './agent-tools/issue-run-tool-context'
import type { UIMessage } from 'ai'
import {
  approvedCallsResumeNote,
  endsOnApprovalRequest,
  holdIssueRunForApproval,
  settleIssueRunApprovalWait,
} from './issue-run-approval-wait'

let testDb: TestDb

async function seedRun(): Promise<
  IssueRunToolState & { capabilityId: string }
> {
  const ownerId = randomUUID()
  const workspaceId = randomUUID()
  const agentId = randomUUID()
  const issueId = randomUUID()
  const runId = randomUUID()
  const capabilityId = randomUUID()
  await testDb.db
    .insert(schema.user)
    .values({ id: ownerId, email: `${ownerId}@example.com`, name: 'Owner' })
  await testDb.db.insert(schema.organization).values({
    id: workspaceId,
    name: 'Approval wait',
    slug: `approval-wait-${workspaceId}`,
  })
  await testDb.db.insert(schema.agent).values({
    id: agentId,
    workspaceId,
    ownerUserId: ownerId,
    name: 'Agent',
    hostName: agentId,
  })
  await testDb.db.insert(schema.issue).values({
    id: issueId,
    workspaceId,
    number: 1,
    title: 'Post a comment',
    createdBy: ownerId,
  })
  await testDb.db.insert(schema.issueRun).values({
    id: runId,
    workspaceId,
    issueId,
    agentId,
    hostName: agentId,
    status: 'running',
    workflowInstanceId: runId,
  })
  await testDb.db.insert(schema.capability).values({
    id: capabilityId,
    connectorType: 'github',
    name: `approval_wait_${capabilityId}`,
    riskClass: 'send_external',
  })
  return {
    runId,
    workspaceId,
    issueId,
    agentId,
    agentOwnerUserId: ownerId,
    hostName: agentId,
    capabilityId,
  }
}

async function requestApproval(
  run: Awaited<ReturnType<typeof seedRun>>,
  status: 'pending' | 'approved' | 'denied' = 'pending',
) {
  const id = randomUUID()
  await testDb.db.insert(schema.permissionRequest).values({
    id,
    agentId: run.agentId,
    kind: 'connector_write',
    capabilityId: run.capabilityId,
    context: 'github.add_issue_comment',
    runId: run.runId,
    issueId: run.issueId,
    argsJson: { body: 'Shipped' },
    toolCallId: `call-${id}`,
    status,
    ...(status === 'pending' ? {} : { resolvedAt: new Date() }),
  })
  return id
}

async function decide(id: string, status: 'approved' | 'denied') {
  await testDb.db
    .update(schema.permissionRequest)
    .set({ status, resolvedAt: new Date() })
    .where(eq(schema.permissionRequest.id, id))
}

async function runStatus(runId: string) {
  const [row] = await testDb.db
    .select({ status: schema.issueRun.status })
    .from(schema.issueRun)
    .where(eq(schema.issueRun.id, runId))
  return row?.status
}

async function approvalEvents(runId: string) {
  return await testDb.db
    .select({ payload: schema.issueRunEvent.payload })
    .from(schema.issueRunEvent)
    .where(eq(schema.issueRunEvent.runId, runId))
}

describe('issue run approval wait (integration)', () => {
  beforeAll(async () => {
    testDb = await startTestDb()
  }, 120_000)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('moves a run with a pending approval to waiting_for_approval', async () => {
    const run = await seedRun()
    const requestId = await requestApproval(run)

    const held = await holdIssueRunForApproval({ db: testDb.db, run })

    expect(held.unwrap()).toBe(true)
    expect(await runStatus(run.runId)).toBe('waiting_for_approval')
    expect(await approvalEvents(run.runId)).toEqual([
      {
        payload: {
          title: 'github.add_issue_comment',
          body: 'github.add_issue_comment',
          permission_request_ids: [requestId],
        },
      },
    ])
  })

  it('leaves a run without pending approvals alone', async () => {
    const run = await seedRun()
    await requestApproval(run, 'approved')

    const held = await holdIssueRunForApproval({ db: testDb.db, run })

    expect(held.unwrap()).toBe(false)
    expect(await runStatus(run.runId)).toBe('running')
    expect(await approvalEvents(run.runId)).toEqual([])
  })

  it('records the wait once when both settle paths hold the run', async () => {
    const run = await seedRun()
    await requestApproval(run)

    await holdIssueRunForApproval({ db: testDb.db, run })
    const again = await holdIssueRunForApproval({ db: testDb.db, run })

    expect(again.unwrap()).toBe(true)
    expect(await approvalEvents(run.runId)).toHaveLength(1)
  })

  it('keeps waiting while any held approval is pending', async () => {
    const run = await seedRun()
    const first = await requestApproval(run)
    await requestApproval(run)
    await holdIssueRunForApproval({ db: testDb.db, run })
    await decide(first, 'approved')

    const outcome = await settleIssueRunApprovalWait({
      db: testDb.db,
      runId: run.runId,
    })

    expect(outcome.unwrap()).toEqual({ kind: 'pending' })
  })

  it('reports a denial when any held approval was denied', async () => {
    const run = await seedRun()
    const first = await requestApproval(run)
    const second = await requestApproval(run)
    await holdIssueRunForApproval({ db: testDb.db, run })
    await decide(first, 'approved')
    await decide(second, 'denied')

    const outcome = await settleIssueRunApprovalWait({
      db: testDb.db,
      runId: run.runId,
    })

    expect(outcome.unwrap()).toEqual({ kind: 'denied', requestId: second })
  })

  it('returns the approved calls for the resume turn', async () => {
    const run = await seedRun()
    const requestId = await requestApproval(run)
    await holdIssueRunForApproval({ db: testDb.db, run })
    await decide(requestId, 'approved')

    const outcome = await settleIssueRunApprovalWait({
      db: testDb.db,
      runId: run.runId,
    })

    expect(outcome.unwrap()).toEqual({
      kind: 'approved',
      calls: [
        {
          id: requestId,
          context: 'github.add_issue_comment',
          argsJson: { body: 'Shipped' },
        },
      ],
    })
  })
})

describe('approvedCallsResumeNote', () => {
  it('names each approved call with its exact arguments', () => {
    const note = approvedCallsResumeNote([
      {
        id: randomUUID(),
        context: 'github.add_issue_comment',
        argsJson: { body: 'Shipped' },
      },
    ])

    expect(note).toContain(
      '- github.add_issue_comment with arguments {"body":"Shipped"}',
    )
    expect(note).toContain('exactly the same arguments')
  })
})

describe('endsOnApprovalRequest', () => {
  const toolPart = (state: string) =>
    ({
      type: 'tool-github__add_issue_comment',
      toolCallId: 'call-1',
      state,
      input: { body: 'Shipped' },
      approval: { id: 'approval-1' },
    }) as UIMessage['parts'][number]
  const message = (
    role: UIMessage['role'],
    parts: UIMessage['parts'],
  ): UIMessage => ({ id: randomUUID(), role, parts })

  it('is true when the last assistant message waits on an approval', () => {
    expect(
      endsOnApprovalRequest([
        message('user', [{ type: 'text', text: 'Comment on the PR' }]),
        message('assistant', [toolPart('approval-requested')]),
      ]),
    ).toBe(true)
  })

  it('is false when the turn ended without an approval request', () => {
    expect(
      endsOnApprovalRequest([
        message('assistant', [toolPart('output-available')]),
      ]),
    ).toBe(false)
    expect(endsOnApprovalRequest([])).toBe(false)
  })

  it('ignores an approval request in an earlier message', () => {
    expect(
      endsOnApprovalRequest([
        message('assistant', [toolPart('approval-requested')]),
        message('user', [{ type: 'text', text: 'Resume' }]),
      ]),
    ).toBe(false)
  })
})
