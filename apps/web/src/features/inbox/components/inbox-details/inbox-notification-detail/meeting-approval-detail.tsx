import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { LoadError } from '@garden/ui/components/common/load-error'
import { Button } from '@garden/ui/components/ui/button'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'
import {
  inboxKeys,
  meetingApprovalOptions,
  refreshInboxAndCount,
} from '@/lib/inbox/queries'
import {
  audienceNow,
  formatMeetingTime,
  peopleLine,
} from '../../../meeting-card'

function reviewUnavailable(error: unknown) {
  return (
    error instanceof ApiError && (error.status === 404 || error.status === 409)
  )
}

const confirmation = {
  pending: 'Sent to workspace owners and admins for review',
  kept_private: 'This version will stay private',
  approved: 'Shared with everyone in the workspace',
  rejected: 'These notes stay private',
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
  const [fullNotes, setFullNotes] = useState(false)
  const listKey = inboxKeys.list(item.workspace_id)
  const options = meetingApprovalOptions(item, approvalId)
  const refreshInbox = () => refreshInboxAndCount(client, item.workspace_id)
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
  const { meetings, syncing, label, body, preview, modifiedTime } = review.data
  const submitting = review.data.stage === 'attendee'
  const decide = (action: MeetingApprovalDecision['action']) =>
    decision.mutate({
      action,
      modifiedTime,
      meetingKeys: meetings.map((meeting) => meeting.key),
    })
  const [latest, ...others] = meetings
  return (
    <article className="ph-no-capture space-y-4 rounded-lg border bg-card p-4 text-sm sm:p-5">
      {latest && (
        <header className="space-y-0.5">
          <h3 className="break-words text-base font-semibold">
            {latest.title}
          </h3>
          <p className="text-muted-foreground">
            {[
              latest.occurredAt && formatMeetingTime(latest.occurredAt),
              peopleLine(latest.people),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </header>
      )}
      {others.length > 0 && (
        <section className="space-y-1">
          <h4 className="font-semibold">Also covers</h4>
          <ul className="space-y-0.5 text-muted-foreground">
            {others.map((meeting) => (
              <li key={meeting.key} className="break-words">
                {meeting.title}
                {meeting.occurredAt &&
                  ` · ${formatMeetingTime(meeting.occurredAt)}`}
              </li>
            ))}
          </ul>
        </section>
      )}
      {preview.lead && (
        <section className="space-y-1">
          <h4 className="font-semibold">
            {preview.lead.kind === 'summary' ? 'Summary' : 'From the notes'}
          </h4>
          <p className="leading-relaxed break-words whitespace-pre-wrap">
            {preview.lead.text}
          </p>
        </section>
      )}
      {preview.decisions.length > 0 && (
        <section className="space-y-1">
          <h4 className="font-semibold">Decisions</h4>
          <ul className="list-disc space-y-0.5 pl-5">
            {preview.decisions.map((text, index) => (
              <li key={index} className="break-words">
                {text}
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="space-y-3">
        <Button
          size="sm"
          variant="outline"
          aria-expanded={fullNotes}
          aria-controls={`meeting-notes-${approvalId}`}
          onClick={() => setFullNotes((open) => !open)}
        >
          {fullNotes ? 'Hide full notes' : 'Read full notes'}
        </Button>
        <section
          id={`meeting-notes-${approvalId}`}
          hidden={!fullNotes}
          className="space-y-2 rounded-md border bg-background p-3 break-words"
        >
          <h4 className="font-semibold">{label}</h4>
          <div className="leading-relaxed whitespace-pre-wrap">{body}</div>
        </section>
      </div>
      <div className="space-y-1 border-t pt-4">
        <p>
          <span className="font-semibold">Now:</span>{' '}
          {audienceNow(latest?.people?.count ?? null, meetings.length)}
        </p>
        <p>
          <span className="font-semibold">If shared:</span> everyone in the
          workspace, with the full notes
        </p>
        {submitting && (
          <p className="text-muted-foreground">
            An owner or admin reviews your request first.
          </p>
        )}
      </div>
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
          onClick={() => decide(submitting ? 'request' : 'approve')}
        >
          {submitting ? 'Request workspace sharing' : 'Share with workspace'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={decision.isPending}
          onClick={() => decide(submitting ? 'keep_private' : 'reject')}
        >
          Keep private
        </Button>
      </div>
    </article>
  )
}
