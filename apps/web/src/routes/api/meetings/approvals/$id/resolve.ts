import { Brain } from '@garden/brain/services/brain'
import { createFileRoute } from '@tanstack/react-router'
import { Result } from 'better-result'
import { Effect, Result as EffectResult } from 'effect'
import {
  badRequest,
  json,
  notFound,
  serviceUnavailable,
} from '@/lib/server/control-plane'
import { readNotesVersion } from '@/lib/server/meeting-source/notes'
import { publishMeetingApproval } from '@/lib/server/meeting-source/publish-approval'
import { claimMeetingApproval } from '@/lib/server/queries/meetings/approval'
import { parseJsonBody } from '@/lib/server/validation/common'
import { meetingApprovalDecisionSchema } from '@/lib/server/validation/meeting-approval'
import { requireMeetingApproval, staleReview } from '../-request'

// The decision is committed, so the client must close the review rather than
// offer a retry. The Calendar Workflow retries publication.
const deferredShare = () => json({ status: 'approved', deferred: true })

export const Route = createFileRoute('/api/meetings/approvals/$id/resolve')({
  server: {
    handlers: {
      POST: async ({ context, params, request }) => {
        const input = await requireMeetingApproval(context, params.id)
        if (input instanceof Response) return input
        const body = await parseJsonBody(
          request,
          meetingApprovalDecisionSchema,
          'Invalid meeting approval decision',
        )
        if (body.isErr()) return badRequest(body.error.message)
        if (body.value.modifiedTime !== input.row.modifiedTime)
          return staleReview()
        // Brain saves a newer body before its checkpoint supersedes this row.
        // Refuse a decision on text the reviewer can no longer load.
        if (input.live !== null) {
          const live = await Effect.runPromise(
            Effect.flatMap(Brain, (brain) =>
              readNotesVersion(brain, input.workspaceId, input.row),
            ).pipe(Effect.provide(input.live), Effect.result),
          )
          if (EffectResult.isFailure(live)) return serviceUnavailable()
          if (live.success === null) return staleReview()
        }

        const decision = await Result.tryPromise(() =>
          claimMeetingApproval(
            { ...input, fileId: input.row.fileId },
            body.value,
          ),
        )
        if (decision.isErr()) return serviceUnavailable()
        // Another reviewer's decision won, so this reviewer's action was not
        // recorded and must not be reported as success.
        if (decision.value.kind === 'conflict') {
          const { status } = decision.value
          return status === undefined ? notFound() : staleReview(status)
        }
        if (body.value.action === 'reject') return json({ status: 'rejected' })
        if (input.live === null) return deferredShare()
        const published = await Effect.runPromise(
          Effect.flatMap(Brain, (brain) =>
            publishMeetingApproval({ ...input, brain }, input.id),
          ).pipe(Effect.provide(input.live), Effect.result),
        )
        if (EffectResult.isFailure(published)) return deferredShare()
        switch (published.success) {
          // A text change that landed after the check above retires the
          // decision, and its checkpoint requests a new review.
          case 'stale':
            return staleReview()
          case 'published':
            return json({ status: 'approved' })
        }
      },
    },
  },
})
