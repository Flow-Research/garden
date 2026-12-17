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
import { readMeetingApproval } from '@/lib/server/meeting-source/review-approval'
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
        const organizing =
          body.value.action === 'request' ||
          body.value.action === 'keep_private'
        if (organizing !== (input.row.status === 'awaiting_organizer'))
          return staleReview()
        // A direct POST must cover exactly the same readable Meetings as GET.
        if (input.live === null) return serviceUnavailable()
        const live = await Effect.runPromise(
          readMeetingApproval(input).pipe(
            Effect.provide(input.live),
            Effect.result,
          ),
        )
        if (EffectResult.isFailure(live)) return serviceUnavailable()
        if (live.success.kind === 'forbidden') return notFound()
        if (live.success.kind === 'unavailable') return serviceUnavailable()
        if (live.success.kind === 'stale')
          return staleReview(live.success.status)
        const seen = new Set(body.value.meetingKeys)
        const { meetings } = live.success.review
        if (
          seen.size !== meetings.length ||
          meetings.some(({ key }) => !seen.has(key))
        )
          return staleReview()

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
        if (decision.value.status !== 'approved')
          return json({ status: decision.value.status })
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
