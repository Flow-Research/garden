import { createFileRoute } from '@tanstack/react-router'
import { Effect, Result } from 'effect'
import { notFound, serviceUnavailable } from '@/lib/server/control-plane'
import { readMeetingApproval } from '@/lib/server/meeting-source/review-approval'
import { requireMeetingApproval, staleReview } from './-request'

export const Route = createFileRoute('/api/meetings/approvals/$id')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const input = await requireMeetingApproval(context, params.id)
        if (input instanceof Response) return input
        if (input.live === null) return serviceUnavailable()
        const result = await Effect.runPromise(
          readMeetingApproval(input).pipe(
            Effect.provide(input.live),
            Effect.result,
          ),
        )
        if (Result.isFailure(result)) return serviceUnavailable()
        switch (result.success.kind) {
          case 'forbidden':
            return notFound()
          case 'unavailable':
            return serviceUnavailable()
          case 'stale':
            return staleReview()
          case 'review':
            return Response.json(result.success.review, {
              headers: { 'Cache-Control': 'private, no-store' },
            })
        }
      },
    },
  },
})
