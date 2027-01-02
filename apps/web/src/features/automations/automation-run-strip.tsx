import { Check, Loader2, Minus, X } from 'lucide-react'
import type { AutomationRecentRun, AutomationRunStatus } from '@/lib/api'
import { cn } from '@garden/ui/lib/utils'
import { RUN_STATUS_LABEL } from './automation-list-format'

const SQUARE_STYLE: Record<
  AutomationRunStatus,
  { className: string; icon: typeof Check }
> = {
  pending: { className: 'bg-warning text-background', icon: Loader2 },
  queued: { className: 'bg-warning text-background', icon: Loader2 },
  running: { className: 'bg-warning text-background', icon: Loader2 },
  completed: { className: 'bg-success text-background', icon: Check },
  failed: { className: 'bg-destructive text-background', icon: X },
  cancelled: {
    className: 'bg-muted-foreground/60 text-background',
    icon: Minus,
  },
  skipped: { className: 'bg-muted text-muted-foreground', icon: Minus },
}

/**
 * The last runs as small squares, oldest first. Each square carries an icon
 * and a text label, so the status does not depend on colour.
 */
export function AutomationRunStrip({ runs }: { runs: AutomationRecentRun[] }) {
  const oldestFirst = [...runs].reverse()
  return (
    <div className="flex flex-col items-start gap-1.5 sm:items-end">
      <span className="text-xs text-muted-foreground">
        {runs.length === 1 ? 'Last run' : `Last ${runs.length} runs`}
      </span>
      <ol
        className="flex gap-1"
        aria-label={`Last ${runs.length} runs, oldest first`}
      >
        {oldestFirst.map((run) => {
          const style = SQUARE_STYLE[run.status]
          const Icon = style.icon
          const label = RUN_STATUS_LABEL[run.status]
          return (
            <li
              key={run.id}
              title={label}
              className={cn(
                'flex size-3.5 items-center justify-center rounded-[4px]',
                style.className,
              )}
            >
              <Icon className="size-2.5" strokeWidth={3} aria-hidden />
              <span className="sr-only">{label}</span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
