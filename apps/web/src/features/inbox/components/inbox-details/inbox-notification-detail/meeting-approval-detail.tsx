import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { LoadError } from '@garden/ui/components/common/load-error'
import { Button } from '@garden/ui/components/ui/button'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'
import { inboxKeys, meetingApprovalOptions } from '@/lib/inbox/queries'

function reviewUnavailable(error: unknown) {
  return (
    error instanceof ApiError && (error.status === 404 || error.status === 409)
  )
}

const confirmation = {
  awaiting_organizer: 'Waiting for the other organizers',
  pending: 'Sent to workspace owners and admins for review',
  kept_private: 'This version will stay private',
  approved: 'Meeting notes approved',
  rejected: 'Meeting notes rejected',
}

/** Each stage acts on the exact version returned by the review endpoint. */
export function MeetingApprovalDetail({
  item,
  approvalId,
}: {
  item: InboxItem
  approvalId: string
}) {
  const client = useQueryClient()
  const listKey = inboxKeys.list(item.workspace_id)
  const options = meetingApprovalOptions(item, approvalId)
  const refreshInbox = () => client.invalidateQueries({ queryKey: listKey })
  const decision = useMutation({
    mutationFn: (input: MeetingApprovalDecision) =>
      api.resolveMeetingApproval(approvalId, input),
    onSuccess: (result) => {
      client.setQueryData<InboxItem[]>(listKey, (items) =>
        items?.filter((entry) => entry.id !== item.id),
      )
      client.removeQueries({ queryKey: options.queryKey })
      if (result.deferred)
        toast.warning(
          'Approved. Sharing failed and will be retried on the next Calendar sync.',
        )
      else toast.success(confirmation[result.status])
    },
    onError: (error) => {
      if (reviewUnavailable(error))
        client.removeQueries({ queryKey: options.queryKey })
      toast.error(
        reviewUnavailable(error)
          ? 'This request has changed. Reload your Inbox.'
          : 'Could not save your decision. Try again.',
      )
    },
    onSettled: refreshInbox,
  })

  const review = useQuery({
    ...options,
    enabled:
      decision.isIdle ||
      (decision.isError && !reviewUnavailable(decision.error)),
  })
  if (reviewUnavailable(review.error) || reviewUnavailable(decision.error)) {
    return (
      <div className="space-y-3 text-sm">
        <p role="alert">These notes are no longer available for review.</p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void refreshInbox()
            // A re-export of the same version can make this request readable
            // again. Clearing a failed decision lets the review query run.
            decision.reset()
            void client.invalidateQueries({ queryKey: options.queryKey })
          }}
        >
          Reload Inbox
        </Button>
      </div>
    )
  }
  if (review.isError) {
    return (
      <LoadError
        message="Could not load the meeting notes."
        retrying={review.isFetching}
        onRetry={() => void review.refetch()}
      />
    )
  }
  if (review.isPending) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading meeting notes…
      </p>
    )
  }
  const { meetings, syncing, label, body, modifiedTime } = review.data
  const organizing = review.data.stage === 'organizer'
  const decide = (action: MeetingApprovalDecision['action']) =>
    decision.mutate({
      action,
      modifiedTime,
      meetingKeys: meetings.map((meeting) => meeting.key),
    })
  return (
    <article className="ph-no-capture space-y-4 rounded-lg border bg-card p-4 text-sm sm:p-5">
      <ul className="space-y-3">
        {meetings.map((meeting) => (
          <li key={meeting.key}>
            <h3 className="break-words font-semibold">{meeting.title}</h3>
            {meeting.occurredAt && (
              <time
                className="text-xs text-muted-foreground"
                dateTime={meeting.occurredAt}
              >
                {new Date(meeting.occurredAt).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}
              </time>
            )}
          </li>
        ))}
      </ul>
      <section className="space-y-2 border-y py-4 break-words">
        <h3 className="font-semibold">{label}</h3>
        <div className="leading-relaxed whitespace-pre-wrap">{body}</div>
      </section>
      {organizing ? (
        <p className="text-muted-foreground">
          {review.data.organizerCount > 1
            ? 'All organizers must agree before workspace owners and admins can review these notes. '
            : 'Requesting sharing lets workspace owners and admins review these notes. '}
          If approved, everyone in the workspace can see the listed meetings and
          this version of the notes. Later edits need a new request.
        </p>
      ) : (
        <p className="text-muted-foreground">
          Approving shares{' '}
          {meetings.length === 1 ? 'this meeting' : 'the meetings listed above'}{' '}
          and this version of the notes with everyone in the workspace. Later
          edits to the notes need a new request.
        </p>
      )}
      {syncing > 0 && (
        <p className="text-muted-foreground">
          {syncing === 1
            ? '1 more meeting with these notes is'
            : `${syncing} more meetings with these notes are`}{' '}
          still syncing from Calendar. This decision does not cover{' '}
          {syncing === 1 ? 'it' : 'them'}. You will get a separate request.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={decision.isPending}
          onClick={() => decide(organizing ? 'request' : 'approve')}
        >
          {organizing ? 'Request workspace sharing' : 'Approve'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={decision.isPending}
          onClick={() => decide(organizing ? 'keep_private' : 'reject')}
        >
          {organizing ? 'Keep private' : 'Reject'}
        </Button>
      </div>
    </article>
  )
}
