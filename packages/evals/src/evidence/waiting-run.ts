import { createHash } from 'node:crypto'
import { Result } from 'better-result'
import { z } from 'zod'
import {
  issueRunEvidenceBundleSchema,
  type IssueRunEvidenceBundle,
  type TrialIdentity,
} from '../index.ts'
import { GardenEvalError } from '../runner/errors.ts'
import type { GardenIssueRunResponse } from '../runner/garden-api.ts'
import { createIssueRunEvidence } from './issue-run.ts'

const eventSchema = z.object({
  id: z.uuid(),
  run_id: z.uuid(),
  seq: z.number().int().positive(),
  event_type: z.string().min(1),
  message: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  created_at: z.iso.datetime(),
})
const workProductSchema = z.object({
  id: z.uuid(),
  run_id: z.uuid(),
  type: z.string().min(1),
  status: z.string().min(1),
  title: z.string(),
  body: z.string(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
})
const replyPayloadSchema = z.object({
  trigger: z.object({ commentId: z.uuid() }),
})

const resumePayloadSchema = z.object({ turn: z.number().int().nonnegative() })
type RunEvent = z.infer<typeof eventSchema>

export type WaitingRunObservation = {
  run: GardenIssueRunResponse['run']
  events: RunEvent[]
  workProducts: z.infer<typeof workProductSchema>[]
}

/**
 * Reads the events and work products that the status task ignores. Garden
 * returns the newest 200 events, so a history that does not start at 1 is
 * incomplete and cannot prove how many times the run resumed.
 */
export function readWaitingRunObservation(
  response: GardenIssueRunResponse,
): Result<WaitingRunObservation, GardenEvalError> {
  const events = z.array(eventSchema).safeParse(response.events)
  const workProducts = z
    .array(workProductSchema)
    .safeParse(response.work_products)
  if (
    !events.success ||
    !workProducts.success ||
    (events.data[0] && events.data[0].seq !== 1)
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'evidence_collection',
        code: 'incomplete_run_records',
        message:
          'Garden returned issue-run events or work products that are malformed or incomplete.',
        invalidReason: 'required_evidence_unavailable',
        issueId: response.run.issue_id,
        runId: response.run.id,
      }),
    )
  }
  return Result.ok({
    run: response.run,
    events: events.data,
    workProducts: workProducts.data,
  })
}

/**
 * Garden records a resume only as an `issue_run:message` event with this text.
 * Source: `markRunResumed` in `packages/agent-runtime/src/issue-run-sub-agent.ts`.
 */
export function isResumeEvent(event: RunEvent) {
  return (
    event.event_type === 'issue_run:message' && event.message === 'Run resumed'
  )
}

/**
 * Keeps the first event for each Workflow turn, since submitting the same
 * turn can retry. Older events do not identify the turn and stay distinct.
 */
export function distinctResumeEvents(events: RunEvent[]): RunEvent[] {
  const turns = new Set<number>()
  return events.filter((event) => {
    if (!isResumeEvent(event)) return false
    const turn = resumePayloadSchema.safeParse(event.payload).data?.turn
    if (turn === undefined) return true
    if (turns.has(turn)) return false
    turns.add(turn)
    return true
  })
}

/**
 * Garden stores which comment answered the question. Source: `startIssueRun`
 * in `packages/server/src/issues/run-service.ts`.
 */
export function isReplyEvent(event: RunEvent, commentId: string) {
  return (
    event.event_type === 'issue_run:message' &&
    replyPayloadSchema.safeParse(event.payload).data?.trigger.commentId ===
      commentId
  )
}

/** Stores IDs, types and hashes. The question, reply and document stay out. */
export function createWaitingRunEvidence(input: {
  identity: TrialIdentity
  observation: WaitingRunObservation
  commentId: string
}): IssueRunEvidenceBundle {
  const { run, events, workProducts } = input.observation
  return issueRunEvidenceBundleSchema.parse({
    ...createIssueRunEvidence({
      identity: input.identity,
      requiredSources: ['issue_run', 'issue_run_events', 'issue_work_products'],
      run,
    }),
    events: events.map((event) => ({
      id: event.id,
      runId: event.run_id,
      seq: event.seq,
      eventType: event.event_type,
      createdAt: event.created_at,
      ...(isResumeEvent(event) ? { reference: 'run-resumed' } : {}),
      ...(isReplyEvent(event, input.commentId)
        ? { reference: `reply:${input.commentId}` }
        : {}),
    })),
    workProducts: workProducts.map((product) => ({
      id: product.id,
      runId: product.run_id,
      type: product.type,
      status: product.status,
      digest: `sha256:${createHash('sha256').update(product.body).digest('hex')}`,
      createdAt: product.created_at,
      updatedAt: product.updated_at,
    })),
  })
}
