import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { Effect } from 'effect'
import {
  submitMeetingProposal,
  claimDigest,
} from '@garden/agent-runtime/src/meeting-proposal'
import { WorkspaceId } from '@garden/brain/domain'
import { lockNotesFile } from '@garden/db/runtime'
import { canViewScope } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { personSourceKey } from '@garden/brain/services/person'
import {
  brainWriteProposal,
  meetingExtraction,
  meetingNotes,
  member,
  user,
} from '@garden/db/schema'
import { createGardenLogger } from '@garden/observability/logger'
import type { AgentModelEnv } from '@garden/agent-runtime/src/model'
import type { Db } from '../db'
import { extractMeetingNotes } from './extract-meeting-notes'
import { meetingExtractionSchema } from './extraction'
import { notesContentHash, readNotesDocument } from './notes'
import { resolveMeetingExtraction } from './resolution'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'meeting-extraction',
})
const normalize = (value: string) => value.trim().replace(/\s+/gu, ' ')
type Row = typeof meetingExtraction.$inferSelect

/** Processes one saved notes version and isolates all document failures at the caller. */
export async function processMeetingExtraction(input: {
  db: Db
  brain: BrainShape
  env: AgentModelEnv & { AI: Ai; AI_GATEWAY_ID?: string }
  workspaceId: string
  row: Row
}) {
  const { db, brain, env, workspaceId } = input
  const [latestRow] = await db
    .select()
    .from(meetingExtraction)
    .where(eq(meetingExtraction.id, input.row.id))
    .limit(1)
  const row = latestRow ?? input.row
  // A notes change can reschedule this row while the step runs. Each write
  // applies only if nothing else touched the row since our last write, so a
  // reschedule is never overwritten. Postgres keeps microseconds; Date keeps ms.
  let fence = row.updatedAt
  const write = async (
    values: Partial<
      Pick<Row, 'state' | 'findings' | 'attempts' | 'failureReason'>
    >,
    executor: Pick<Db, 'update'> = db,
  ) => {
    const updatedAt = new Date()
    const written = await executor
      .update(meetingExtraction)
      .set({ ...values, updatedAt })
      .where(
        and(
          eq(meetingExtraction.id, row.id),
          sql`date_trunc('milliseconds', ${meetingExtraction.updatedAt}) = ${fence}`,
        ),
      )
      .returning({ id: meetingExtraction.id })
    if (written.length > 0) fence = updatedAt
    return written.length > 0
  }
  const skipDocument = async (reason: string) => {
    await write({ state: 'submitted', failureReason: reason })
    return { skipped: reason }
  }
  const attachments = await db
    .select()
    .from(meetingNotes)
    .where(
      and(
        eq(meetingNotes.workspaceId, workspaceId),
        eq(meetingNotes.fileId, row.fileId),
        eq(meetingNotes.detaching, false),
      ),
    )
  const [attachment] = attachments
  if (attachments.length !== 1 || !attachment)
    return skipDocument('ambiguous_or_detached')

  const workspace = WorkspaceId.make(workspaceId)
  const doc = await Effect.runPromise(
    readNotesDocument(brain, workspace, row.fileId),
  )
  if (!doc?.revision || !doc.occurredAt) return skipDocument('empty_or_missing')
  if (notesContentHash(doc) !== row.contentHash)
    return skipDocument('stale_version')
  const notesBody = doc.body ?? ''
  const savedFindings = meetingExtractionSchema.safeParse(row.findings)
  let findings = savedFindings.success ? savedFindings.data : null
  if (row.state === 'queued' || !findings) {
    if (!notesBody.trim()) return skipDocument('empty_or_missing')
    const generated = await extractMeetingNotes(notesBody, env)
    if (generated.isErr()) {
      const transient = generated.error.reason === 'provider_error'
      await write({
        state: transient ? 'queued' : 'failed',
        attempts: row.attempts + 1,
        failureReason: generated.error.reason,
      })
      if (transient) throw generated.error
      return { failed: generated.error.reason }
    }
    findings = generated.value
    // Findings belong to this text hash whatever else changed, so this write
    // is unfenced. 'resubmit' is always correct once findings exist.
    const savedAt = new Date()
    await db
      .update(meetingExtraction)
      .set({
        state: 'resubmit',
        findings,
        attempts: row.attempts + 1,
        failureReason: null,
        updatedAt: savedAt,
      })
      .where(eq(meetingExtraction.id, row.id))
    fence = savedAt
  }

  const resolved = await resolveMeetingExtraction({
    db,
    brain,
    readerUserId: attachment.leadUserId,
    source: {
      workspaceId: workspace,
      meetingKey: attachment.meetingKey,
      documentKey: `gdrive:${row.fileId}`,
      modifiedTime: attachment.modifiedTime ?? '',
    },
    extraction: findings,
  })
  if (resolved.isErr()) throw resolved.error
  if (resolved.value.kind !== 'validated')
    return skipDocument(resolved.value.reason)
  const meeting = await Effect.runPromise(
    brain.readNoteByCanonicalKey({
      tenantId: workspace,
      key: attachment.meetingKey,
      type: 'meeting',
      canonicalType: 'gcal',
    }),
  )
  if (!meeting) return skipDocument('meeting_missing')

  const workspaceMembers = await db
    .select({ id: user.id, name: user.name })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, workspaceId))
  const isMember = (id: string) =>
    workspaceMembers.some((item) => item.id === id)
  const canRead = (id: string) => {
    const viewer = { userId: id, teamIds: new Set<string>() }
    return (
      meeting?.scope !== undefined &&
      doc.scope !== undefined &&
      canViewScope(meeting.scope, viewer) &&
      canViewScope(doc.scope, viewer)
    )
  }
  const decided = await db
    .select({ operationKey: brainWriteProposal.operationKey })
    .from(brainWriteProposal)
    .where(
      and(
        eq(brainWriteProposal.workspaceId, workspaceId),
        eq(brainWriteProposal.sourceDocumentKey, `gdrive:${row.fileId}`),
        eq(brainWriteProposal.proposalType, 'decision'),
        or(
          inArray(brainWriteProposal.status, ['approved', 'rejected']),
          // A notes edit supersedes an approval whose publication is unfinished.
          and(
            eq(brainWriteProposal.status, 'superseded'),
            isNotNull(brainWriteProposal.decidedAt),
          ),
        ),
      ),
    )

  const extractionId = await claimDigest(
    JSON.stringify(['meeting-extraction-document', workspaceId, row.fileId]),
  )
  const runId = `meeting-extraction:${extractionId}`
  const passageUses = new Map<string, number>()
  let submitted = 0
  const skippedByReason: Record<string, number> = {}
  const skip = (reason: string) => {
    skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1
  }
  for (const decision of resolved.value.decisions) {
    const ownerId =
      decision.owner.kind === 'resolved' && decision.sourceAccess === 'allowed'
        ? decision.owner.userId
        : null
    const reviewerId =
      (ownerId && isMember(ownerId) && canRead(ownerId) && ownerId) ||
      (attachment.organizerUserId &&
      isMember(attachment.organizerUserId) &&
      canRead(attachment.organizerUserId)
        ? attachment.organizerUserId
        : null) ||
      (isMember(attachment.leadUserId) && canRead(attachment.leadUserId)
        ? attachment.leadUserId
        : null)
    if (!reviewerId) {
      skip('no_eligible_reviewer')
      continue
    }

    const claim = normalize(decision.outcome)
    const passage = normalize(decision.evidence)
    // Keyed by passage and its place among this extraction's decisions from
    // that passage, not by claim: the model may reword the claim next time.
    const use = passageUses.get(passage) ?? 0
    passageUses.set(passage, use + 1)
    const proposalKey = await claimDigest(
      JSON.stringify(['meeting-decision', row.fileId, passage, use]),
    )
    if (
      decided.some((item) =>
        item.operationKey.startsWith(`${runId}:${proposalKey}:`),
      )
    ) {
      skip('duplicate')
      continue
    }

    const person = ownerId
      ? await Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspace,
            key: personSourceKey(ownerId),
            type: 'person',
            canonicalType: 'user',
          }),
        )
      : null
    const readablePerson =
      person?.scope &&
      canViewScope(person.scope, {
        userId: reviewerId,
        teamIds: new Set<string>(),
      })
        ? person
        : null
    const projects = decision.project
      ? await Effect.runPromise(
          brain.search({
            tenantId: workspace,
            query: decision.project,
            labelType: 'project',
            // Label search matches substrings, so read every readable match
            // and keep the exact names.
            k: Number.POSITIVE_INFINITY,
            viewer: { userId: reviewerId, teamIds: new Set<string>() },
          }),
        )
      : []
    const exact = projects.filter(
      (hit) =>
        normalize(hit.item.label).toLowerCase() ===
        normalize(decision.project ?? '').toLowerCase(),
    )
    const project = exact.length === 1 ? exact[0] : null
    const result = await submitMeetingProposal({
      db,
      brain,
      workspaceId,
      // Decisions always require review, so confidence 1 cannot publish this proposal.
      confidence: 1,
      proposal: {
        proposalType: 'decision',
        kind: 'decision',
        claim,
        sourceMeetingItemId: meeting.id,
        sourceDocumentKey: `gdrive:${row.fileId}`,
        sourceDocumentRevision: doc.revision,
        supportingPassage: decision.evidence,
        links: {
          decidedByItemId: readablePerson?.id ?? null,
          aboutProjectItemId: project?.item.id ?? null,
        },
      },
      producer: {
        type: 'extraction',
        extractionId,
        proposalKey,
        reviewerId,
      },
    })
    if (result.isErr()) {
      if (result.error.reason === 'unavailable') throw result.error
      // The notes, their audience or their Meeting changed. The next sync
      // checks the row again; a text change then skips it by content hash.
      if (result.error.reason === 'stale') {
        await write({ state: 'resubmit', failureReason: result.error.reason })
        return { failed: result.error.reason, submitted }
      }
      await write({ state: 'refused', failureReason: result.error.reason })
      return { failed: result.error.reason, submitted }
    }
    if (result.value.status === 'created') submitted += 1
    else skip('duplicate')
  }

  // A notes change takes the same lock before it retires cards, so the
  // revision read here is the one it committed. On a mismatch the row stays
  // scheduled for the next sync.
  const completed = await db.transaction(async (tx) => {
    await lockNotesFile(tx, workspaceId, row.fileId)
    const latest = await Effect.runPromise(
      readNotesDocument(brain, workspace, row.fileId),
    )
    return (
      latest?.revision === doc.revision &&
      (await write({ state: 'submitted', failureReason: null }, tx))
    )
  })
  if (!completed) skip('changed_during_processing')
  logger.info('meeting_extraction.processed', {
    workspaceId,
    fileId: row.fileId,
    findings: resolved.value.decisions.length,
    submitted,
    skippedByReason,
    failed: null,
  })
  return {
    findings: resolved.value.decisions.length,
    submitted,
    skippedByReason,
  }
}
