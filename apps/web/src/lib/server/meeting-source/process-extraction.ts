import { and, eq, inArray } from 'drizzle-orm'
import { Effect } from 'effect'
import {
  submitMeetingProposal,
  claimDigest,
} from '@garden/agent-runtime/src/meeting-proposal'
import { WorkspaceId } from '@garden/brain/domain'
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
  const { db, brain, env, workspaceId, row } = input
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
    return { skipped: 'ambiguous_or_detached' as const }

  const workspace = WorkspaceId.make(workspaceId)
  const doc = await Effect.runPromise(
    readNotesDocument(brain, workspace, row.fileId),
  )
  if (!doc?.revision || !doc.occurredAt || !doc.body?.trim())
    return { skipped: 'empty_or_missing' as const }
  if (notesContentHash(doc) !== row.contentHash)
    return { skipped: 'stale_version' as const }
  const meeting = await Effect.runPromise(
    brain.readNoteByCanonicalKey({
      tenantId: workspace,
      key: attachment.meetingKey,
      type: 'meeting',
      canonicalType: 'gcal',
    }),
  )
  if (!meeting) return { skipped: 'meeting_missing' as const }
  if (meeting.summary === 'Cancelled') return { skipped: 'cancelled' as const }

  const savedFindings = meetingExtractionSchema.safeParse(row.findings)
  let findings = savedFindings.success ? savedFindings.data : null
  if (row.state !== 'completed' || !findings) {
    const generated = await extractMeetingNotes(doc.body, env)
    if (generated.isErr()) {
      await db
        .update(meetingExtraction)
        .set({
          state: 'failed',
          attempts: row.attempts + 1,
          failureReason: generated.error.reason,
          updatedAt: new Date(),
        })
        .where(eq(meetingExtraction.id, row.id))
      return { failed: generated.error.reason }
    }
    findings = generated.value
    await db
      .update(meetingExtraction)
      .set({
        state: 'completed',
        findings,
        attempts: row.attempts + 1,
        failureReason: null,
        updatedAt: new Date(),
      })
      .where(eq(meetingExtraction.id, row.id))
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
    return { skipped: resolved.value.reason }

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
      meeting.scope !== undefined &&
      doc.scope !== undefined &&
      canViewScope(meeting.scope, viewer) &&
      canViewScope(doc.scope, viewer)
    )
  }
  const existing = await db
    .select({
      runId: brainWriteProposal.runId,
      operationKey: brainWriteProposal.operationKey,
    })
    .from(brainWriteProposal)
    .where(
      and(
        eq(brainWriteProposal.workspaceId, workspaceId),
        eq(brainWriteProposal.sourceDocumentKey, `gdrive:${row.fileId}`),
        eq(brainWriteProposal.proposalType, 'decision'),
        inArray(brainWriteProposal.status, ['approved', 'rejected']),
      ),
    )

  let submitted = 0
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
      await db
        .update(meetingExtraction)
        .set({
          state: 'refused',
          failureReason: 'no_eligible_reviewer',
          updatedAt: new Date(),
        })
        .where(eq(meetingExtraction.id, row.id))
      return { skipped: 'no_eligible_reviewer' as const }
    }

    const claim = normalize(decision.outcome)
    const passage = normalize(decision.evidence)
    const proposalKey = await claimDigest(
      JSON.stringify([
        'meeting-decision',
        attachment.meetingKey,
        row.fileId,
        claim,
        passage,
      ]),
    )
    const extractionId = await claimDigest(
      JSON.stringify([
        'meeting-extraction-document',
        workspaceId,
        attachment.meetingKey,
        row.fileId,
      ]),
    )
    const runId = `meeting-extraction:${extractionId}`
    if (
      existing.some(
        (item) =>
          item.runId === runId &&
          item.operationKey.startsWith(`${runId}:${proposalKey}:`),
      )
    )
      continue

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
            k: 2,
            viewer: { userId: reviewerId, teamIds: new Set<string>() },
          }),
        )
      : []
    const project =
      projects.length === 1 &&
      normalize(projects[0]?.item.label ?? '').toLowerCase() ===
        normalize(decision.project ?? '').toLowerCase()
        ? projects[0]
        : null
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
      await db
        .update(meetingExtraction)
        .set({
          state: 'refused',
          failureReason: result.error.reason,
          updatedAt: new Date(),
        })
        .where(eq(meetingExtraction.id, row.id))
      return { failed: result.error.reason, submitted }
    }
    if (result.value.status === 'created') submitted += 1
  }

  await db
    .update(meetingExtraction)
    .set({ state: 'completed', failureReason: null, updatedAt: new Date() })
    .where(eq(meetingExtraction.id, row.id))
  logger.info('meeting_extraction.processed', {
    workspaceId,
    fileId: row.fileId,
    findings: resolved.value.decisions.length,
    submitted,
    skipped: resolved.value.decisions.length - submitted,
  })
  return { findings: resolved.value.decisions.length, submitted }
}
