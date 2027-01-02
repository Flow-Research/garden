import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InboxItem } from '@garden/core/types'
import { LoadError } from '@garden/ui/components/common/load-error'
import { Button } from '@garden/ui/components/ui/button'
import { cn } from '@garden/ui/lib/utils'
import {
  CalendarDays,
  Check,
  FileText,
  Lock,
  MessageCircle,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import type { MeetingApprovalDecision } from '@/lib/server/validation/meeting-approval'
import type {
  DecisionGroup,
  GeminiNotesPreview,
} from '@/lib/server/meeting-source/gemini-notes'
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
  const meta = latest
    ? [
        {
          icon: CalendarDays,
          text: latest.occurredAt && formatMeetingTime(latest.occurredAt),
        },
        { icon: Users, text: peopleLine(latest.people) },
      ].filter((part): part is { icon: LucideIcon; text: string } =>
        Boolean(part.text),
      )
    : []
  const audience = audienceNow(latest?.people?.count ?? null, meetings.length)
  return (
    <article className="ph-no-capture overflow-hidden rounded-lg border bg-card text-sm">
      <div className="max-w-prose space-y-6 p-4 sm:p-6">
        {latest && (
          <header className="space-y-1.5">
            <h3 className="text-base font-semibold break-words">
              {latest.title}
            </h3>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {meta.map(({ icon: Icon, text }) => (
                <span key={text} className="inline-flex items-center gap-1.5">
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  {text}
                </span>
              ))}
            </p>
          </header>
        )}
        {others.length > 0 && (
          <section className="space-y-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">
              Also covers
            </h4>
            <ul className="space-y-1 leading-relaxed">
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
        <NotesLead lead={preview.lead} />
        {preview.decisions.length > 0 && (
          <div className="space-y-5 border-t pt-5">
            {orderGroups(preview.decisions).map((group, index) => (
              <DecisionList key={index} group={group} />
            ))}
          </div>
        )}
        <div className="space-y-3">
          <Button
            size="sm"
            variant="outline"
            aria-expanded={fullNotes}
            aria-controls={`meeting-notes-${approvalId}`}
            onClick={() => setFullNotes((open) => !open)}
          >
            <FileText aria-hidden className="mr-1.5 size-3.5" />
            {fullNotes ? 'Hide full notes' : 'Read full notes'}
          </Button>
          <section
            id={`meeting-notes-${approvalId}`}
            hidden={!fullNotes}
            className="space-y-3 rounded-md border bg-background p-4 break-words"
          >
            <h4 className="font-medium">{label}</h4>
            {notesParagraphs(body).map((paragraph, index) => (
              <p key={index} className="leading-relaxed whitespace-pre-line">
                {paragraph}
              </p>
            ))}
          </section>
        </div>
      </div>
      <footer className="space-y-4 border-t p-4 sm:px-6">
        <div className="max-w-prose space-y-2 text-xs leading-relaxed text-muted-foreground">
          <p className="flex gap-1.5">
            <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {audience.charAt(0).toUpperCase() + audience.slice(1)} can see
              these notes now. Sharing shows the full notes to everyone in the
              workspace.
            </span>
          </p>
          {submitting && <p>An owner or admin reviews your request first.</p>}
          {syncing > 0 && (
            <p>
              {syncing === 1
                ? '1 more meeting with these notes is'
                : `${syncing} more meetings with these notes are`}{' '}
              still syncing from Calendar. This decision does not cover{' '}
              {syncing === 1 ? 'it' : 'them'}. You will get a separate request.
            </p>
          )}
        </div>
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
      </footer>
    </article>
  )
}

/** Full notes split at blank lines, so long notes read as paragraphs. */
function notesParagraphs(body: string) {
  return body
    .split(/\r?\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
}

function NotesLead({ lead }: { lead: GeminiNotesPreview['lead'] }) {
  if (!lead) return null
  if (lead.kind === 'excerpt')
    return (
      <section className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          From the notes
        </h4>
        {lead.paragraphs.map((paragraph, index) => (
          <p key={index} className="leading-7 break-words whitespace-pre-line">
            {paragraph}
          </p>
        ))}
      </section>
    )
  return (
    <section aria-label="Summary" className="space-y-5">
      <p className="text-base leading-7 break-words whitespace-pre-line">
        {lead.takeaway}
      </p>
      {lead.topics.map((topic, index) => (
        <div key={index} className="space-y-0.5">
          {topic.title && (
            <h4 className="font-medium break-words">{topic.title}</h4>
          )}
          <p className="leading-relaxed break-words whitespace-pre-line text-muted-foreground">
            {topic.body}
          </p>
        </div>
      ))}
    </section>
  )
}

const GROUP_ORDER: Record<DecisionGroup['kind'], number> = {
  decided: 0,
  discussing: 1,
  ungrouped: 2,
  other: 2,
}

/** "Decided" first, then "Still being discussed", then the rest as written. */
const orderGroups = (groups: DecisionGroup[]) =>
  [...groups].sort((a, b) => GROUP_ORDER[a.kind] - GROUP_ORDER[b.kind])

const GROUP_HEADING: Partial<Record<DecisionGroup['kind'], string>> = {
  decided: 'Decided',
  discussing: 'Still being discussed',
}

const GROUP_ICON: Partial<Record<DecisionGroup['kind'], LucideIcon>> = {
  decided: Check,
  discussing: MessageCircle,
}

function DecisionList({ group }: { group: DecisionGroup }) {
  const Icon = GROUP_ICON[group.kind]
  return (
    <section className="space-y-2.5">
      <h4 className="text-xs font-medium text-muted-foreground">
        {GROUP_HEADING[group.kind] ?? group.label}
      </h4>
      {group.items.length > 0 && (
        <ul className="space-y-3">
          {group.items.map((item, index) => (
            <li key={index} className="flex gap-2.5">
              {Icon ? (
                <Icon
                  aria-hidden
                  className={cn(
                    'mt-[0.2rem] size-3.5 shrink-0',
                    group.kind === 'decided'
                      ? 'text-text-success-default'
                      : 'text-text-warning-default',
                  )}
                />
              ) : (
                <span
                  aria-hidden
                  className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground"
                />
              )}
              <div className="min-w-0 leading-relaxed break-words">
                {item.title ? (
                  <>
                    <p className="font-medium">{item.title}</p>
                    <p className="text-muted-foreground">{item.text}</p>
                  </>
                ) : (
                  <p>{item.text}</p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
