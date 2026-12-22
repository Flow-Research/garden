import { WorkspaceId } from '@garden/brain/domain'
import { BrainError } from '@garden/brain/errors'
import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { Effect, Result as EffectResult } from 'effect'
import { appEnv } from '@/lib/server/env'
import {
  checkDecisionLinks,
  readProposalSource,
} from '@/lib/server/brain-publish/decision-source'
import { createFileRoute } from '@tanstack/react-router'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { requireAppRequestContext } from '@/lib/server/context'
import type { AppRequestContext } from '@/lib/server/context'
import { json, requireWorkspaceContext } from '@/lib/server/control-plane'
import { schema } from '@/lib/server/db'
import {
  parseJsonBody,
  parseSearchParams,
} from '@/lib/server/validation/common'

const editBodySchema = z
  .object({
    claim: z.string().trim().min(1).max(2000),
    reviewVersion: z.number().int().nonnegative(),
    links: z
      .object({
        decidedByItemId: z.string().trim().min(1).nullable(),
        aboutProjectItemId: z.string().trim().min(1).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()

type ProposalRequest = {
  context: AppRequestContext
  request: Request
  params: { id: string }
}

const searchSchema = z.object({
  type: z.enum(['person', 'project']),
  q: z.string().trim().min(1).max(200),
})

async function pendingReview({ context, params }: ProposalRequest) {
  const appContext = requireAppRequestContext(context)
  const workspace = await requireWorkspaceContext(appContext)
  if (workspace instanceof Response) return workspace
  const { workspaceId, session } = workspace
  const userId = session.user.id
  const db = await appContext.db()
  const proposals = schema.brainWriteProposal
  const pending = and(
    eq(proposals.id, params.id),
    eq(proposals.workspaceId, workspaceId),
    eq(proposals.assignedReviewerId, userId),
    eq(proposals.proposalType, 'decision'),
    eq(proposals.status, 'pending'),
  )
  const [row] = await db.select().from(proposals).where(pending).limit(1)
  if (!row)
    return json({ error: 'This proposal is no longer available to edit.' }, 409)
  if (!appEnv.HELIX_URL) return json({ error: 'Brain is unavailable.' }, 503)
  const viewer = {
    userId,
    teamIds: new Set(await loadBrainViewerTeamIds(db, { workspaceId, userId })),
  }
  const layer = makeWebBrainLive({
    baseUrl: appEnv.HELIX_URL,
    apiKey: appEnv.HELIX_API_KEY,
    ai: appEnv.AI,
    files: appEnv.BRAIN_FILES,
  })
  return { db, row, pending, viewer, layer }
}

/** Find visible link targets for the assigned reviewer of a pending decision. */
export async function searchDecisionLinks(args: ProposalRequest) {
  const query = parseSearchParams(args.request, searchSchema, 'Invalid search')
  if (query.isErr()) return json({ error: query.error.message }, 400)
  const review = await pendingReview(args)
  if (review instanceof Response) return review
  const { row, viewer, layer } = review
  const { type, q } = query.value
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const brain = yield* Brain
      yield* readProposalSource(brain, row, viewer)
      const hits = yield* brain.search({
        tenantId: WorkspaceId.make(row.workspaceId),
        query: q,
        labelType: type,
        k: 20,
        viewer,
      })
      return hits
        .filter(({ item }) => item.type === type)
        .map(({ item }) => ({ id: item.id, label: item.label }))
    }).pipe(Effect.provide(layer)),
  )
  if (result._tag === 'Failure')
    return json({ error: 'Could not search accessible Brain items.' }, 503)
  return Response.json(result.value, {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

/** Save only the same pending review version after verifying its source and links. */
export const editBrainProposal = async (
  args: ProposalRequest,
): Promise<Response> => {
  const review = await pendingReview(args)
  if (review instanceof Response) return review
  const { db, row, viewer, layer, pending } = review
  const bodyResult = await parseJsonBody(
    args.request,
    editBodySchema,
    'Invalid proposal edit',
  )
  if (bodyResult.isErr()) return json({ error: bodyResult.error.message }, 400)
  const input = bodyResult.value
  if (row.reviewVersion !== input.reviewVersion)
    return json(
      {
        error: 'This proposal changed. Reopen it to review the latest version.',
      },
      409,
    )
  const checked = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const brain = yield* Brain
      yield* readProposalSource(brain, row, viewer)
      return yield* Effect.result(
        checkDecisionLinks(
          brain,
          { ...row, links: input.links ?? row.links },
          viewer,
        ),
      )
    }).pipe(Effect.provide(layer)),
  )
  if (checked._tag === 'Failure')
    return json({ error: 'The meeting notes changed or are unavailable.' }, 403)
  if (EffectResult.isFailure(checked.value))
    return checked.value.failure instanceof BrainError
      ? json({ error: 'Could not check the links. Try again.' }, 503)
      : json({ error: checked.value.failure.message }, 400)
  const updated = await db
    .update(schema.brainWriteProposal)
    .set({
      claim: input.claim,
      ...(input.links === undefined ? {} : { links: input.links }),
      reviewVersion: input.reviewVersion + 1,
    })
    .where(
      and(
        pending,
        eq(schema.brainWriteProposal.reviewVersion, input.reviewVersion),
      ),
    )
    .returning({
      id: schema.brainWriteProposal.id,
      claim: schema.brainWriteProposal.claim,
      links: schema.brainWriteProposal.links,
      reviewVersion: schema.brainWriteProposal.reviewVersion,
    })

  const [proposal] = updated
  if (proposal === undefined) {
    return json(
      { error: 'Proposal is unavailable or review version is stale' },
      409,
    )
  }

  const { person, project } = checked.value.success
  return json({
    ok: true,
    proposal: {
      ...proposal,
      decidedByLabel: person?.label,
      aboutProjectLabel: project?.label,
    },
  })
}

/** Updates the still-pending version shown to the assigned reviewer. */
export const Route = createFileRoute('/api/brain/proposals/$id/edit')({
  server: {
    handlers: {
      GET: searchDecisionLinks,
      PATCH: editBrainProposal,
    },
  },
})
