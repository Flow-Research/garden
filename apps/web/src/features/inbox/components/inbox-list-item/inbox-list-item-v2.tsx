import { Archive, CalendarDays } from 'lucide-react'
import { useActorName } from '@/lib/workspace/hooks'
import type { InboxItem } from '@garden/core/types'
import { cn } from '@garden/ui/lib/utils'
import type { DecisionProposalSummary } from '@/lib/server/validation/decision-proposal'
import type { MeetingApprovalSummary } from '@/lib/server/validation/meeting-approval'
import { meetingCardRow } from '../../meeting-card'

function formatInboxDate(dateStr: string): string {
  const date = new Date(dateStr)
  const sameDay = date.toDateString() === new Date().toDateString()
  const day = sameDay
    ? 'Today'
    : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const time = date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  })

  return `${day}, ${time}`
}

export function InboxListItemV2({
  item,
  eventCount,
  meetingSummary,
  decisionSummary,
  isSelected,
  onClick,
  onPreload,
  onArchive,
}: {
  item: InboxItem
  eventCount: number
  /** Present once the meeting card's title has been read from the Brain. */
  meetingSummary?: MeetingApprovalSummary | undefined
  /** Present once the decision's text has been read with the review's checks. */
  decisionSummary?: DecisionProposalSummary | undefined
  isSelected: boolean
  onClick: () => void
  onPreload?: () => void
  onArchive: () => void
}) {
  const { getActorName } = useActorName()
  const actorName =
    item.type === 'meeting_approval'
      ? 'Garden'
      : (item.details?.actor_name ??
        getActorName(
          item.actor_type ?? item.recipient_type,
          item.actor_id ?? item.recipient_id,
        ) ??
        'Garden')

  // The row and Archive are siblings. Archive used to sit inside a
  // role="button" row with its own key handler, so Enter on it fired it
  // twice (keydown, then the click that Enter produces).
  return (
    <div
      className={cn(
        'group relative border-b bg-background transition-colors last:border-b-0',
        isSelected ? 'border-l-2 border-l-muted bg-muted' : 'hover:bg-muted/40',
      )}
    >
      <button
        type="button"
        onClick={onClick}
        onFocus={onPreload}
        onPointerEnter={onPreload}
        aria-current={isSelected ? 'true' : undefined}
        className={cn(
          'grid min-h-20.25 w-full cursor-pointer grid-cols-[32px_minmax(0,1fr)] gap-x-3 px-3 py-3 text-left',
          item.type !== 'meeting_approval' && 'pr-10',
        )}
      >
        {item.details?.avatar_url ? (
          <img
            src={item.details.avatar_url}
            alt=""
            className="mt-0.5 size-8 rounded-full object-cover"
          />
        ) : (
          <span className="mt-0.5 inline-flex size-8 items-center justify-center rounded-full bg-muted-foreground/15 text-xs font-semibold text-muted-foreground">
            {actorName.slice(0, 1).toUpperCase()}
          </span>
        )}

        {item.type === 'meeting_approval' ? (
          <MeetingCardText
            row={meetingCardRow(meetingSummary, item.details?.meeting_at)}
            unread={!item.read}
          />
        ) : (
          <span className="block min-w-0">
            <span className="flex min-w-0 items-start gap-2">
              <span className="line-clamp-2 min-w-0 flex-1 break-words text-[13px] font-semibold leading-5 text-foreground">
                {decisionSummary?.claim ?? item.title}
              </span>
              {eventCount > 1 && (
                <span className="mt-0.5 shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {eventCount}
                </span>
              )}
            </span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="mt-0.5 min-w-0 flex-1 truncate text-[11px] leading-4 text-muted-foreground">
                {decisionSummary
                  ? `From ${decisionSummary.meetingTitle}`
                  : actorName}{' '}
                · {formatInboxDate(item.created_at)}
              </span>
              {!item.read && <NewBadge />}
            </span>
            {item.type === 'brain_proposal' &&
              item.details?.proposal_type === 'decision' && (
                <span className="mt-1 block truncate text-[11px] text-muted-foreground">
                  {item.details.publish_status === 'pending'
                    ? 'Saving'
                    : item.details.publish_status === 'failed'
                      ? "Couldn't save"
                      : 'Waiting'}
                </span>
              )}
          </span>
        )}
      </button>

      {item.type !== 'meeting_approval' && (
        <button
          type="button"
          title="Archive"
          aria-label={`Archive thread for ${item.title}`}
          onClick={onArchive}
          className="absolute top-3 right-3 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Archive className="size-3.5" />
        </button>
      )}
    </div>
  )
}

function NewBadge() {
  return (
    <span className="ml-auto rounded-full bg-background-success-secondary px-2 py-0.5 text-[11px] font-medium leading-4 text-text-success-on-success-secondary">
      New
    </span>
  )
}

/** A meeting card names its meeting and when it happened, not when the card arrived. */
function MeetingCardText({
  row,
  unread,
}: {
  row: ReturnType<typeof meetingCardRow>
  unread: boolean
}) {
  return (
    <span className="block min-w-0">
      <span className="line-clamp-2 break-words text-[13px] font-semibold leading-5 text-foreground">
        {row.title}
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
          <CalendarDays className="size-3.5 shrink-0" />
          <span className="truncate">{row.meta}</span>
        </span>
        {unread && <NewBadge />}
      </span>
      {row.small && (
        <span className="mt-1.5 inline-flex rounded bg-background-warning-secondary px-1.5 py-0.5 text-[11px] font-medium leading-4 text-text-warning-on-warning-secondary">
          Small meeting
        </span>
      )}
    </span>
  )
}
