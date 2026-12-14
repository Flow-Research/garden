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

        const decision = await Result.tryPromise(() =>
          claimMeetingApproval(input, body.value),
        )
        if (decision.isErr()) return serviceUnavailable()
        if (decision.value.kind === 'conflict') {
          const { status } = decision.value
          if (status === undefined) return notFound()
          return status === 'approved' || status === 'rejected'
            ? json({ status })
            : staleReview(status)
        }
        if (body.value.action === 'reject') return json({ status: 'rejected' })
        if (input.live === null) return deferredShare()
        const published = await Effect.runPromise(
          Effect.flatMap(Brain, (brain) =>
            publishMeetingApproval({ ...input, brain }, input.id),
          ).pipe(Effect.provide(input.live), Effect.result),
        )
        if (EffectResult.isFailure(published)) return deferredShare()
        return published.success === 'stale'
          ? staleReview()
          : json({ status: 'approved' })
      },
    },
  },
})
