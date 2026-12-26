import { Brain } from '@garden/brain/services/brain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { loadBrainViewerTeamIds } from '@garden/db/brain-viewer'
import { createFileRoute } from '@tanstack/react-router'
import { Effect } from 'effect'
import {
  readProposalSource,
  reviewableDecisionProposals,
} from '@/lib/server/brain-publish/decision-source'
import {
  requireAppRequestContext,
  type AppRequestContext,
} from '@/lib/server/context'
import { requireWorkspaceContext } from '@/lib/server/control-plane'
import { schema } from '@/lib/server/db'
import type { DecisionProposalSummary } from '@/lib/server/validation/decision-proposal'

const headers = { 'Cache-Control': 'private, no-store' }

/**
 * Decision text and meeting titles stay out of stored Inbox rows. The list
 * reads them here with the review screen's own checks: the same row filter,
 * then the same source read for each decision. A decision that fails either
 * check is left out, and its row keeps today's plain wording.
 */
export async function getDecisionProposalSummaries({
  context,
}: {
  context: AppRequestContext
}): Promise<Response> {
  const app = requireAppRequestContext(context)
  const workspace = await requireWorkspaceContext(app, {
    missingWorkspaceResponse: () => Response.json([]),
  })
  if (workspace instanceof Response) return workspace
  const { env } = app
  if (!env.HELIX_URL) return Response.json([], { headers })
  const { workspaceId } = workspace
  const userId = workspace.session.user.id
  const db = await app.db()
  const rows = await db
    .select()
    .from(schema.brainWriteProposal)
    .where(reviewableDecisionProposals(workspaceId, userId))
  if (rows.length === 0) return Response.json([], { headers })
  const viewer = {
    userId,
    teamIds: new Set(await loadBrainViewerTeamIds(db, { workspaceId, userId })),
  }
  const summaries = await Effect.runPromise(
    Effect.gen(function* () {
      const brain = yield* Brain
      const read = yield* Effect.forEach(
        rows,
        (row) =>
          readProposalSource(db, brain, row, viewer).pipe(
            Effect.map(
              ({ meeting }): DecisionProposalSummary => ({
                id: row.id,
                claim: row.claim,
                meetingTitle: meeting.label,
              }),
            ),
            Effect.orElseSucceed(() => null),
          ),
        // A Worker keeps at most six outgoing connections open at once:
        // https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections
        { concurrency: 6 },
      )
      return read.filter((summary) => summary !== null)
    }).pipe(
      Effect.provide(
        makeWebBrainLive({
          baseUrl: env.HELIX_URL,
          apiKey: env.HELIX_API_KEY,
          ai: env.AI,
          files: env.BRAIN_FILES,
        }),
      ),
      Effect.orElseSucceed(() => []),
    ),
  )
  return Response.json(summaries, { headers })
}

export const Route = createFileRoute('/api/brain/proposals/summaries')({
  server: { handlers: { GET: getDecisionProposalSummaries } },
})
