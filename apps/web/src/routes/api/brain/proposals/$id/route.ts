import { ItemId, WorkspaceId } from '@garden/brain/domain'
import { HelixError } from '@garden/brain/errors'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { Cause, Effect, Option, Result } from 'effect'
import { createFileRoute } from '@tanstack/react-router'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import {
  readDecisionLinks,
  readProposalSource,
  reviewableDecisionProposals,
} from '@/lib/server/brain-publish/decision-source'
import { requireAppRequestContext } from '@/lib/server/context'
import type { AppRequestContext } from '@/lib/server/context'
import {
  json,
  notFound,
  requireWorkspaceContext,
  serviceUnavailable,
} from '@/lib/server/control-plane'
import { schema } from '@/lib/server/db'
import { decisionProposalReviewSchema } from '@/lib/server/validation/decision-proposal'

type ReviewOutcome =
  | { kind: 'review'; review: z.infer<typeof decisionProposalReviewSchema> }
  | { kind: 'stale' }
  | { kind: 'unavailable' }

/** Load private decision details after checking reviewer, source and revision. */
export async function getDecisionProposal({
  context,
  params,
}: {
  context: AppRequestContext
  params: { id: string }
}): Promise<Response> {
  const app = requireAppRequestContext(context)
  const workspace = await requireWorkspaceContext(app)
  if (workspace instanceof Response)
    return workspace.status === 403 ? notFound() : workspace
  if (!z.uuid().safeParse(params.id).success) return notFound()
  const { workspaceId, session } = workspace
  const userId = session.user.id
  const db = await app.db()
  const [row] = await db
    .select()
    .from(schema.brainWriteProposal)
    .where(
      and(
        eq(schema.brainWriteProposal.id, params.id),
        reviewableDecisionProposals(workspaceId, userId),
      ),
    )
    .limit(1)
  if (!row) return notFound()
  const { env } = app
  if (!env.HELIX_URL) return serviceUnavailable()
  const viewer = {
    userId,
    teamIds: new Set(await loadBrainViewerTeamIds(db, { workspaceId, userId })),
  }
  const layer = makeWebBrainLive({
    baseUrl: env.HELIX_URL,
    apiKey: env.HELIX_API_KEY,
    ai: env.AI,
    files: env.BRAIN_FILES,
  })
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const brain = yield* Brain
        const source = yield* Effect.exit(
          readProposalSource(db, brain, row, viewer),
        )
        if (source._tag === 'Failure') {
          const failure = Option.getOrNull(Cause.findErrorOption(source.cause))
          return {
            kind:
              failure instanceof HelixError || Cause.isUnknownError(failure)
                ? 'unavailable'
                : 'stale',
          } as const
        }
        const targets = yield* Effect.exit(
          readDecisionLinks(brain, row, viewer),
        )
        if (targets._tag === 'Failure') return { kind: 'unavailable' } as const
        const { meeting, scope } = source.value
        const visibility =
          scope.kind === 'org'
            ? 'Everyone in the workspace'
            : scope.kind === 'members'
              ? `${scope.userIds.length} ${scope.userIds.length === 1 ? 'person' : 'people'} with access to the meeting and notes`
              : scope.kind === 'user'
                ? 'Only you'
                : 'Members of the source team'
        const decidedBy = row.decidedBy
        const [reviewer] = decidedBy
          ? yield* Effect.promise(() =>
              db
                .select({ name: schema.user.name })
                .from(schema.user)
                .where(eq(schema.user.id, decidedBy))
                .limit(1),
            )
          : [undefined]
        const similarTo = row.similarToProposalId
        const [similar] = similarTo
          ? yield* Effect.promise(() =>
              db
                .select({
                  sourceMeetingItemId:
                    schema.brainWriteProposal.sourceMeetingItemId,
                  status: schema.brainWriteProposal.status,
                  publishStatus: schema.brainWriteProposal.publishStatus,
                })
                .from(schema.brainWriteProposal)
                .where(
                  and(
                    eq(schema.brainWriteProposal.id, similarTo),
                    eq(schema.brainWriteProposal.workspaceId, workspaceId),
                  ),
                )
                .limit(1),
            )
          : [undefined]
        const earlierMeetingId = similar?.sourceMeetingItemId
        const canReadEarlierMeeting =
          earlierMeetingId === meeting.id ||
          (earlierMeetingId != null &&
            Option.exists(
              yield* Effect.option(
                brain.read(
                  ItemId.make(earlierMeetingId),
                  WorkspaceId.make(workspaceId),
                  viewer,
                ),
              ),
              (item) => item?.type === 'meeting',
            ))
        return {
          kind: 'review',
          review: {
            id: row.id,
            claim: row.claim,
            sourceMeetingItemId: meeting.id,
            sourceMeetingTitle: meeting.label,
            visibility,
            supportingPassage: row.supportingPassage ?? '',
            links: {
              decidedByItemId: row.links?.decidedByItemId ?? null,
              decidedByLabel: targets.value.person?.label ?? null,
              aboutProjectItemId: row.links?.aboutProjectItemId ?? null,
              aboutProjectLabel: targets.value.project?.label ?? null,
            },
            reviewVersion: row.reviewVersion,
            publishStatus: row.publishStatus,
            // Extraction links only reviewed findings, so a superseded one was
            // approved before its notes changed.
            similarOutcome:
              similar && canReadEarlierMeeting
                ? similar.status === 'rejected'
                  ? 'rejected'
                  : similar.publishStatus === 'published'
                    ? 'published'
                    : 'approved'
                : null,
            approvedBy:
              row.status === 'approved' && row.decidedBy === userId
                ? reviewer?.name?.trim() || 'you'
                : null,
            approvedAt:
              row.status === 'approved' && row.decidedAt
                ? row.decidedAt.toISOString()
                : null,
          },
        } as const
      }).pipe(Effect.provide(layer)),
    ),
  )
  if (Result.isFailure(result)) return serviceUnavailable()
  const outcome: ReviewOutcome = result.success
  if (outcome.kind === 'stale')
    return json(
      { error: 'This decision is no longer available to review.' },
      409,
    )
  if (outcome.kind === 'unavailable') return serviceUnavailable()
  return Response.json(decisionProposalReviewSchema.parse(outcome.review), {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export const Route = createFileRoute('/api/brain/proposals/$id')({
  server: { handlers: { GET: getDecisionProposal } },
})
