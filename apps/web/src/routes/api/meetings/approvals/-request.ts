import { WorkspaceId } from '@garden/brain/domain'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { Result } from 'better-result'
import { z } from 'zod'
import {
  requireAppRequestContext,
  type AppRequestContext,
} from '@/lib/server/context'
import {
  json,
  notFound,
  requireWorkspaceContext,
  serviceUnavailable,
} from '@/lib/server/control-plane'
import { findMeetingApproval } from '@/lib/server/queries/meetings/approval'

/** Stale clients need a fresh review before any decision. */
export const staleReview = (status?: string) =>
  json({ error: 'This request changed. Reload your Inbox.', status }, 409)

/** Authorize against current workspace membership before reading any Meeting content. */
export async function requireMeetingApproval(
  context: AppRequestContext,
  id: string,
) {
  const app = requireAppRequestContext(context)
  const workspace = await requireWorkspaceContext(app)
  if (workspace instanceof Response)
    return workspace.status === 403 ? notFound() : workspace
  if (!z.uuid().safeParse(id).success) return notFound()

  const input = {
    db: await app.db(),
    workspaceId: WorkspaceId.make(workspace.workspaceId),
    userId: workspace.session.user.id,
    id,
  }
  const result = await Result.tryPromise(() => findMeetingApproval(input))
  return result.match({
    err: () => serviceUnavailable(),
    ok: (row) => {
      if (row === undefined) return notFound()
      if (row.status !== 'pending' && row.status !== 'awaiting_organizer')
        return staleReview(row.status)
      const { env } = app
      const live = env.HELIX_URL
        ? makeWebBrainLive({
            baseUrl: env.HELIX_URL,
            apiKey: env.HELIX_API_KEY,
            ai: env.AI,
            files: env.BRAIN_FILES,
          })
        : null
      return { ...input, row, live }
    },
  })
}
