import type { AutomationListItem } from '@/lib/api'
import {
  isFailingAutomation,
  isQuietAutomation,
} from '@/lib/api/automations-contract'
import { isPlainLeftClick } from '@/features/navigation/is-plain-left-click'
import { cn } from '@garden/ui/lib/utils'
import { formatRunTime, formatSince } from './automation-list-format'
import { AutomationRunStrip } from './automation-run-strip'

export type AutomationOpenTarget = Pick<AutomationListItem, 'id' | 'title'>

type Label = { text: string; tone: 'danger' | 'warning' | 'neutral' }

const TONE_CLASS: Record<Label['tone'], string> = {
  danger: 'bg-destructive/10 text-text-danger-default',
  warning: 'bg-warning/15 text-text-warning-default',
  neutral: 'bg-muted text-muted-foreground',
}

function statusLabels(item: AutomationListItem, now: Date): Label[] {
  const labels: Label[] = []
  if (item.status === 'paused') labels.push({ text: 'Off', tone: 'neutral' })
  if (isFailingAutomation(item))
    labels.push({ text: 'Last finished run failed', tone: 'danger' })
  if (isQuietAutomation(item)) {
    labels.push({
      text: item.last_run_at
        ? `On, but no runs in ${formatSince(item.last_run_at, now)}`
        : 'On, but it has never run',
      tone: 'warning',
    })
  }
  return labels
}

function scheduleLine(item: AutomationListItem, now: Date) {
  const agent = `Runs as ${item.assignee_agent_name ?? 'an unknown agent'}`
  if (item.status === 'paused') return `${agent} · Off`
  if (item.next_run_at && item.next_run_timezone)
    return `${agent} · Next run ${formatRunTime(item.next_run_at, item.next_run_timezone, now)}`
  return `${agent} · No schedule`
}

export function AutomationListRow({
  automation,
  now,
  onOpenAutomation,
}: {
  automation: AutomationListItem
  now: Date
  onOpenAutomation?: (automation: AutomationOpenTarget) => void
}) {
  const labels = statusLabels(automation, now)
  // A link, so a workflow can open in a new tab; plain clicks stay in-app.
  return (
    <a
      href={`/workflows/${encodeURIComponent(automation.id)}`}
      className="flex flex-col gap-3 px-4 py-4 transition-colors hover:bg-accent/40 sm:flex-row sm:items-center sm:gap-5 sm:px-5"
      onClick={(event) => {
        if (!onOpenAutomation || !isPlainLeftClick(event)) return
        event.preventDefault()
        onOpenAutomation(automation)
      }}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] font-medium">{automation.title}</span>
          {labels.map((label) => (
            <span
              key={label.text}
              className={cn(
                'rounded-full px-2 py-0.5 text-xs font-medium',
                TONE_CLASS[label.tone],
              )}
            >
              {label.text}
            </span>
          ))}
        </div>
        {automation.summary ? (
          <span className="line-clamp-2 text-sm text-muted-foreground">
            {automation.summary}
          </span>
        ) : null}
        <span className="text-xs text-muted-foreground">
          {scheduleLine(automation, now)}
        </span>
      </div>
      {automation.recent_runs.length > 0 ? (
        <AutomationRunStrip runs={automation.recent_runs} />
      ) : (
        <span className="shrink-0 text-xs text-muted-foreground">
          No runs yet
        </span>
      )}
    </a>
  )
}
