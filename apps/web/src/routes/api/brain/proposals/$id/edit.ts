import { createFileRoute } from '@tanstack/react-router'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { requireAppRequestContext } from '@/lib/server/context'
import type { AppRequestContext } from '@/lib/server/context'
import { json, requireWorkspaceContext } from '@/lib/server/control-plane'
import { schema } from '@/lib/server/db'
import { parseJsonBody } from '@/lib/server/validation/common'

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

export const editBrainProposal = async ({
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
    editBodySchema,
    'Invalid proposal edit',
  )
  if (bodyResult.isErr()) {
    return json({ error: bodyResult.error.message }, 400)
  }

  const db = await appContext.db()
  const input = bodyResult.value
  const updated = await db
    .update(schema.brainWriteProposal)
    .set({
      claim: input.claim,
      ...(input.links === undefined ? {} : { links: input.links }),
      reviewVersion: input.reviewVersion + 1,
    })
    .where(
      and(
        eq(schema.brainWriteProposal.id, params.id),
        eq(schema.brainWriteProposal.workspaceId, workspaceContext.workspaceId),
        eq(
          schema.brainWriteProposal.assignedReviewerId,
          workspaceContext.session.user.id,
        ),
        eq(schema.brainWriteProposal.proposalType, 'decision'),
        eq(schema.brainWriteProposal.status, 'pending'),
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

  return json({ ok: true, proposal })
}

/** Updates the still-pending version shown to the assigned reviewer. */
export const Route = createFileRoute('/api/brain/proposals/$id/edit')({
  server: {
    handlers: {
      PATCH: editBrainProposal,
    },
  },
})
