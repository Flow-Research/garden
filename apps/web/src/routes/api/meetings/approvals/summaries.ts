import { WorkspaceId } from '@garden/brain/domain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { createFileRoute } from '@tanstack/react-router'
import { eq } from 'drizzle-orm'
import { Effect } from 'effect'
import { requireAppRequestContext } from '@/lib/server/context'
import { requireWorkspaceContext } from '@/lib/server/control-plane'
import { readMeetingApprovalSummaries } from '@/lib/server/meeting-source/review-approval'
import { reviewableMeetingApprovals } from '@/lib/server/queries/meetings/approval'

const headers = { 'Cache-Control': 'private, no-store' }

/**
 * Titles for this user's pending meeting sharing cards. Postgres holds no
 * Meeting titles, so the Inbox reads them here, after the same membership and
 * per-request checks as the review. Any failure returns no titles, and the
 * list keeps its generic titles and dates.
 */
export const Route = createFileRoute('/api/meetings/approvals/summaries')({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const app = requireAppRequestContext(context)
        const workspace = await requireWorkspaceContext(app, {
          missingWorkspaceResponse: () => Response.json([]),
        })
        if (workspace instanceof Response) return workspace
        const { env } = app
        if (!env.HELIX_URL) return Response.json([], { headers })
        const db = await app.db()
        const userId = workspace.session.user.id
        const requests = reviewableMeetingApprovals({
          db,
          workspaceId: workspace.workspaceId,
          userId,
        })
        const rows = await db
          .select({
            id: requests.id,
            fileId: requests.fileId,
            meetingKeys: requests.meetingKeys,
            submitted: requests.submitted,
            modifiedTime: requests.modifiedTime,
            contentHash: requests.contentHash,
          })
          .from(requests)
          .where(eq(requests.status, 'pending'))
        const summaries = await Effect.runPromise(
          readMeetingApprovalSummaries({
            workspaceId: WorkspaceId.make(workspace.workspaceId),
            userId,
            rows,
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
      },
    },
  },
})
