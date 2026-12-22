import { Effect, Result as EffectResult } from 'effect'
import { createFileRoute } from '@tanstack/react-router'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { archiveInboxItemsByKey } from '@garden/db/inbox'
import { requireAppRequestContext } from '@/lib/server/context'
import type { AppRequestContext } from '@/lib/server/context'
import { json, requireWorkspaceContext } from '@/lib/server/control-plane'
import { schema, type Db } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import type { AppEnv } from '@/lib/server/env'
import { parseJsonBody } from '@/lib/server/validation/common'
import { readMeetingDecisionSource } from '@/lib/server/brain-publish/decision-source'

const resolveBodySchema = z
  .object({
    action: z.enum(['approve', 'reject']),
    reviewVersion: z.number().int().nonnegative().optional(),
  })
  .strict()

const archiveForUser = async (args: {
  db: Db
  workspaceId: string
  proposalId: string
}) => {
  await archiveInboxItemsByKey({
    db: args.db,
    workspaceId: args.workspaceId,
    itemKeys: [`brain_proposal:${args.proposalId}`],
  })
}

export const resolveBrainProposal = async ({
  context,
  request,
  params,
}: {
  context: AppRequestContext
  request: Request
  params: { id: string }
}): Promise<Response> => {
  const appContext = requireAppRequestContext(context)
  const workspaceContext = await requireWorkspaceContext(appContext)
  if (workspaceContext instanceof Response) return workspaceContext

  const bodyResult = await parseJsonBody(
    request,
    resolveBodySchema,
    'Invalid proposal action',
  )
  if (bodyResult.isErr()) {
    return json({ error: bodyResult.error.message }, 400)
  }

  const db = await appContext.db()
  const [row] = await db
    .select()
    .from(schema.brainWriteProposal)
    .where(
      and(
        eq(schema.brainWriteProposal.id, params.id),
        eq(schema.brainWriteProposal.workspaceId, workspaceContext.workspaceId),
      ),
    )
    .limit(1)

  if (row === undefined) {
    return json({ error: 'Proposal not found' }, 404)
  }

  if (row.assignedReviewerId !== workspaceContext.session.user.id) {
    return json({ error: 'Proposal not found' }, 404)
  }

  if (
    row.scope.kind === 'user' &&
    row.scope.userId !== workspaceContext.session.user.id
  ) {
    return json({ error: 'Proposal not found' }, 404)
  }

  const action = bodyResult.value.action
  const reviewVersion = bodyResult.value.reviewVersion
  if (
    row.status !== 'pending' &&
    !(
      action === 'approve' &&
      row.proposalType === 'decision' &&
      row.status === 'approved' &&
      row.publishStatus === 'failed'
    )
  ) {
    return json({ error: 'This proposal is no longer awaiting review' }, 409)
  }
  if (row.proposalType === 'decision' && reviewVersion !== row.reviewVersion) {
    return json(
      { error: 'Proposal changed; review it again before resolving' },
      409,
    )
  }
  const env = appEnv as AppEnv & {
    HELIX_URL?: string
    HELIX_API_KEY?: string
  }
  const approveLayer =
    action === 'approve' && env.HELIX_URL !== undefined
      ? makeWebBrainLive({
          baseUrl: env.HELIX_URL,
          apiKey: env.HELIX_API_KEY,
          ai: env.AI,
          files: env.BRAIN_FILES,
        })
      : null
  if (action === 'approve' && approveLayer === null) {
    return json({ error: 'Brain is not configured' }, 503)
  }
  const activeApproveLayer = approveLayer

  if (action === 'approve' && row.proposalType === 'decision') {
    if (activeApproveLayer === null) {
      return json({ error: 'Brain is not configured' }, 503)
    }
    const teamRows = await db
      .select({ teamId: schema.teamMember.teamId })
      .from(schema.teamMember)
      .where(
        and(
          eq(schema.teamMember.workspaceId, workspaceContext.workspaceId),
          eq(schema.teamMember.userId, workspaceContext.session.user.id),
        ),
      )
    if (
      row.sourceMeetingItemId === null ||
      row.sourceDocumentKey === null ||
      row.sourceDocumentRevision === null ||
      row.supportingPassage === null
    ) {
      return json({ error: 'The source notes version is unavailable' }, 409)
    }
    const sourceResult = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(Brain, (brain) =>
          readMeetingDecisionSource({
            brain,
            workspaceId: workspaceContext.workspaceId,
            meetingId: row.sourceMeetingItemId,
            documentKey: row.sourceDocumentKey,
            documentRevision: row.sourceDocumentRevision,
            supportingPassage: row.supportingPassage,
            viewer: {
              userId: workspaceContext.session.user.id,
              teamIds: new Set(teamRows.map(({ teamId }) => teamId)),
            },
          }),
        ).pipe(Effect.provide(activeApproveLayer)),
      ),
    )
    if (EffectResult.isFailure(sourceResult)) {
      return json(
        { error: 'The source meeting notes changed or are unavailable' },
        403,
      )
    }
    const linkTargets = [
      { id: row.links?.decidedByItemId, type: 'person' },
      { id: row.links?.aboutProjectItemId, type: 'project' },
    ] as const
    for (const target of linkTargets) {
      if (target.id === null || target.id === undefined) continue
      const targetId = target.id
      const targetResult = await Effect.runPromise(
        Effect.result(
          Effect.flatMap(Brain, (brain) =>
            brain.read(
              ItemId.make(targetId),
              WorkspaceId.make(workspaceContext.workspaceId),
              {
                userId: workspaceContext.session.user.id,
                teamIds: new Set(teamRows.map(({ teamId }) => teamId)),
              },
            ),
          ).pipe(Effect.provide(activeApproveLayer)),
        ),
      )
      if (
        EffectResult.isFailure(targetResult) ||
        targetResult.success === null ||
        targetResult.success.type !== target.type
      ) {
        return json({ error: `The ${target.type} link target is invalid` }, 400)
      }
    }
  }

  const status = action === 'approve' ? 'approved' : 'rejected'
  if (row.proposalType === 'decision') {
    if (
      action === 'approve' &&
      row.status === 'approved' &&
      row.publishStatus === 'failed'
    ) {
      const retried = await db.transaction(async (tx) => {
        const [job] = await tx
          .update(schema.brainPublishJob)
          .set({
            status: 'pending',
            nextAttemptAt: new Date(),
            lastError: null,
          })
          .where(
            and(
              eq(schema.brainPublishJob.proposalId, row.id),
              eq(schema.brainPublishJob.status, 'failed'),
            ),
          )
          .returning({ id: schema.brainPublishJob.id })
        if (job === undefined) return false
        const [proposal] = await tx
          .update(schema.brainWriteProposal)
          .set({ publishStatus: 'pending' })
          .where(
            and(
              eq(schema.brainWriteProposal.id, row.id),
              eq(schema.brainWriteProposal.status, 'approved'),
              eq(schema.brainWriteProposal.publishStatus, 'failed'),
              eq(schema.brainWriteProposal.approvedVersion, row.reviewVersion),
            ),
          )
          .returning({ id: schema.brainWriteProposal.id })
        return proposal !== undefined
      })
      if (!retried) {
        const [current] = await db
          .select({
            status: schema.brainWriteProposal.status,
            publishStatus: schema.brainWriteProposal.publishStatus,
          })
          .from(schema.brainWriteProposal)
          .where(eq(schema.brainWriteProposal.id, row.id))
          .limit(1)
        return json({
          ok: true,
          status:
            current?.publishStatus === 'published'
              ? 'approved_published'
              : (current?.status ?? row.status),
        })
      }
      return json({ ok: true, status: 'approved_pending_publish' })
    }

    const claimed = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(schema.brainWriteProposal)
        .set({
          status,
          decidedBy: workspaceContext.session.user.id,
          decidedAt: new Date(),
          ...(action === 'approve'
            ? {
                approvedVersion: row.reviewVersion,
                publishStatus: 'pending' as const,
              }
            : {}),
        })
        .where(
          and(
            eq(schema.brainWriteProposal.id, row.id),
            eq(schema.brainWriteProposal.status, 'pending'),
            eq(schema.brainWriteProposal.reviewVersion, row.reviewVersion),
          ),
        )
        .returning({ id: schema.brainWriteProposal.id })

      if (updated === undefined) return null
      if (action === 'approve') {
        await tx.insert(schema.brainPublishJob).values({
          workspaceId: workspaceContext.workspaceId,
          proposalId: row.id,
          operationKey: `brain-decision:${row.id}`,
          approvedVersion: row.reviewVersion,
        })
      }
      return updated
    })

    if (claimed === null) {
      const [current] = await db
        .select({ status: schema.brainWriteProposal.status })
        .from(schema.brainWriteProposal)
        .where(eq(schema.brainWriteProposal.id, row.id))
        .limit(1)
      return json({ ok: true, status: current?.status ?? row.status })
    }

    if (action === 'reject') {
      await archiveForUser({
        db,
        workspaceId: workspaceContext.workspaceId,
        proposalId: row.id,
      })
    }
    return json({
      ok: true,
      status: action === 'approve' ? 'approved_pending_publish' : status,
    })
  }

  const [claimed] = await db
    .update(schema.brainWriteProposal)
    .set({
      status,
      decidedBy: workspaceContext.session.user.id,
      decidedAt: new Date(),
    })
    .where(
      and(
        eq(schema.brainWriteProposal.id, row.id),
        eq(schema.brainWriteProposal.status, 'pending'),
      ),
    )
    .returning({ id: schema.brainWriteProposal.id })

  if (claimed === undefined) {
    await archiveForUser({
      db,
      workspaceId: workspaceContext.workspaceId,
      proposalId: row.id,
    })
    const [current] = await db
      .select({ status: schema.brainWriteProposal.status })
      .from(schema.brainWriteProposal)
      .where(eq(schema.brainWriteProposal.id, row.id))
      .limit(1)
    return json({ ok: true, status: current?.status ?? row.status })
  }

  if (approveLayer !== null) {
    const writeResult = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(Brain, (brain) =>
          brain.addText({
            tenantId: WorkspaceId.make(workspaceContext.workspaceId),
            label: row.claim.slice(0, 80),
            body: row.claim,
            kind: Kind.make(row.kind),
            scope: row.scope,
            actor: {
              _tag: 'Agent',
              agentId: 'brain-write-back',
              runId: row.runId,
            },
          }),
        ).pipe(Effect.provide(approveLayer)),
      ),
    )
    if (EffectResult.isFailure(writeResult)) {
      await db
        .update(schema.brainWriteProposal)
        .set({ status: 'pending', decidedBy: null, decidedAt: null })
        .where(eq(schema.brainWriteProposal.id, row.id))
      return json({ error: 'Could not write to the brain' }, 502)
    }
  }

  await archiveForUser({
    db,
    workspaceId: workspaceContext.workspaceId,
    proposalId: row.id,
  })

  return json({ ok: true, status })
}

export const Route = createFileRoute('/api/brain/proposals/$id/resolve')({
  server: {
    handlers: {
      POST: resolveBrainProposal,
    },
  },
})
