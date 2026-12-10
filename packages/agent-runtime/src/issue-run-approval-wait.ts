import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { Result, type Result as ResultValue } from 'better-result'
import type { UIMessage } from 'ai'
import { z } from 'zod'
import * as schema from '@garden/db/schema'
import {
  dbError,
  type IssueRunDb,
  type IssueRunToolError,
  type IssueRunToolState,
} from './agent-tools/issue-run-tool-context'

const approvalRequestedPayloadSchema = z.object({
  permission_request_ids: z.array(z.string().uuid()).min(1),
})

/** A connector approval an issue run waited on, as the resume turn reads it. */
export type ApprovedConnectorCall = {
  id: string
  context: string | null
  argsJson: unknown
}

/** How a paused issue run's connector approvals were decided. */
export type IssueRunApprovalWaitOutcome =
  | { kind: 'pending' }
  | { kind: 'denied'; requestId: string }
  | { kind: 'approved'; calls: ApprovedConnectorCall[] }

/**
 * Whether the transcript's last message ends a turn on a tool call waiting for
 * a person's approval. Checked before {@link holdIssueRunForApproval} so a turn
 * that asked for nothing costs no database round trip.
 */
export function endsOnApprovalRequest(messages: readonly UIMessage[]) {
  const last = messages.at(-1)
  return (
    last?.role === 'assistant' &&
    last.parts.some(
      (part) => 'state' in part && part.state === 'approval-requested',
    )
  )
}

/**
 * Moves a running issue run to `waiting_for_approval` when its settled turn
 * left connector approvals pending. Think ends a turn whose tool needs approval
 * as `completed`, so without this the run looked unresolved and was failed.
 * Records `issue_run:approval_requested` with the request ids the resume turn
 * settles. Returns true when the run is waiting on approval, including when an
 * earlier call already moved it.
 */
export async function holdIssueRunForApproval(args: {
  db: IssueRunDb
  run: IssueRunToolState
}): Promise<ResultValue<boolean, IssueRunToolError>> {
  return Result.tryPromise({
    try: async () =>
      await args.db.transaction(async (tx) => {
        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtextextended(${args.run.runId}::text, 0))
        `)
        const pending = await tx
          .select({
            id: schema.permissionRequest.id,
            context: schema.permissionRequest.context,
          })
          .from(schema.permissionRequest)
          .where(
            and(
              eq(schema.permissionRequest.runId, args.run.runId),
              eq(schema.permissionRequest.kind, 'connector_write'),
              eq(schema.permissionRequest.status, 'pending'),
            ),
          )
          .orderBy(asc(schema.permissionRequest.requestedAt))
        if (pending.length === 0) return false

        const [held] = await tx
          .update(schema.issueRun)
          .set({ status: 'waiting_for_approval', updatedAt: new Date() })
          .where(
            and(
              eq(schema.issueRun.id, args.run.runId),
              eq(schema.issueRun.status, 'running'),
            ),
          )
          .returning({ id: schema.issueRun.id })
        if (!held) {
          const [run] = await tx
            .select({ status: schema.issueRun.status })
            .from(schema.issueRun)
            .where(eq(schema.issueRun.id, args.run.runId))
            .limit(1)
          return run?.status === 'waiting_for_approval'
        }

        const title = pending[0]?.context ?? 'Approval needed'
        await tx.insert(schema.issueRunEvent).values({
          id: crypto.randomUUID(),
          workspaceId: args.run.workspaceId,
          issueId: args.run.issueId,
          runId: args.run.runId,
          seq: sql<number>`(
            select cast(coalesce(max(${schema.issueRunEvent.seq}), 0) + 1 as int)
            from ${schema.issueRunEvent}
            where ${schema.issueRunEvent.runId} = ${args.run.runId}::uuid
          )`,
          eventType: 'issue_run:approval_requested',
          stream: 'system',
          level: 'warn',
          message: 'Waiting for approval',
          payload: {
            title,
            body: title,
            permission_request_ids: pending.map((request) => request.id),
          },
        })
        return true
      }),
    catch: (cause) => dbError('hold issue run for approval', cause),
  })
}

/**
 * Reads how the approvals named by the run's latest
 * `issue_run:approval_requested` event were decided. Any denial ends the wait
 * as denied; any request still pending keeps the run waiting.
 */
export async function settleIssueRunApprovalWait(args: {
  db: IssueRunDb
  runId: string
}): Promise<ResultValue<IssueRunApprovalWaitOutcome, IssueRunToolError>> {
  return Result.tryPromise({
    try: async () => {
      const [event] = await args.db
        .select({ payload: schema.issueRunEvent.payload })
        .from(schema.issueRunEvent)
        .where(
          and(
            eq(schema.issueRunEvent.runId, args.runId),
            eq(schema.issueRunEvent.eventType, 'issue_run:approval_requested'),
          ),
        )
        .orderBy(desc(schema.issueRunEvent.seq))
        .limit(1)
      const parsed = approvalRequestedPayloadSchema.safeParse(event?.payload)
      if (!parsed.success) return { kind: 'pending' as const }

      const requests = await args.db
        .select({
          id: schema.permissionRequest.id,
          context: schema.permissionRequest.context,
          argsJson: schema.permissionRequest.argsJson,
          status: schema.permissionRequest.status,
        })
        .from(schema.permissionRequest)
        .where(
          inArray(
            schema.permissionRequest.id,
            parsed.data.permission_request_ids,
          ),
        )
        .orderBy(asc(schema.permissionRequest.requestedAt))
      const denied = requests.find((request) => request.status === 'denied')
      if (denied) return { kind: 'denied' as const, requestId: denied.id }
      if (
        requests.length !== parsed.data.permission_request_ids.length ||
        requests.some((request) => request.status !== 'approved')
      )
        return { kind: 'pending' as const }
      return {
        kind: 'approved' as const,
        calls: requests.map(({ id, context, argsJson }) => ({
          id,
          context,
          argsJson,
        })),
      }
    },
    catch: (cause) => dbError('settle issue run approval wait', cause),
  })
}

/**
 * The resume-turn text after a member approved the run's pending connector
 * calls. The approval-requested tool parts in the transcript never ran, so the
 * agent must make each call again; the runtime reuses the recorded approval
 * for the same arguments instead of asking again.
 */
export function approvedCallsResumeNote(calls: ApprovedConnectorCall[]) {
  const lines = calls.map(
    (call) =>
      `- ${call.context ?? 'connector call'} with arguments ${JSON.stringify(call.argsJson ?? {})}`,
  )
  return [
    'A member approved the connector calls this run was waiting on:',
    ...lines,
    'They did not run yet. Make each approved call again now with exactly the same arguments; it will run without another approval. Then continue the issue.',
  ].join('\n')
}
