import { Plus } from 'lucide-react'
import { formatCompactNumber } from '@garden/core/format'
import type { Automation, AutomationRun, AutomationTrigger } from '@/lib/api'
import { Button } from '@garden/ui/components/ui/button'
import { cn } from '@garden/ui/lib/utils'
import { TriggerRow } from './automation-trigger-row'

function Panel({
  title,
  action,
  children,
}: {
  title: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border bg-card px-4 py-4 sm:px-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

const CONCURRENCY_LINE: Record<Automation['concurrency_policy'], string> = {
  skip: 'If a run is still going, the next one is skipped.',
  replace: 'If a run is still going, the next one replaces it.',
  queue: 'If a run is still going, the next one waits.',
}

export function WhenItRunsPanel({
  automation,
  triggers,
  onAddSchedule,
}: {
  automation: Automation
  triggers: AutomationTrigger[]
  onAddSchedule: () => void
}) {
  return (
    <Panel
      title="When it runs"
      action={
        <Button size="sm" variant="ghost" onClick={onAddSchedule}>
          <Plus className="mr-1 size-3.5" />
          Add schedule
        </Button>
      }
    >
      {triggers.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No schedule. It runs only when someone uses Run now.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {triggers.map((trigger) => (
            <TriggerRow
              key={trigger.id}
              trigger={trigger}
              automationId={automation.id}
            />
          ))}
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        {CONCURRENCY_LINE[automation.concurrency_policy]}
      </p>
    </Panel>
  )
}

export function InstructionsPanel({
  automation,
  onEdit,
}: {
  automation: Automation
  onEdit: () => void
}) {
  return (
    <Panel
      title="Instructions"
      action={
        <Button size="sm" variant="ghost" onClick={onEdit}>
          Edit
        </Button>
      }
    >
      {automation.description ? (
        <p className="max-h-72 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {automation.description}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">No instructions yet.</p>
      )}
    </Panel>
  )
}

/** The token budget, and how much of it the newest run with usage spent. */
export function LimitsPanel({
  budget,
  runs,
}: {
  budget: number
  runs: AutomationRun[]
}) {
  const last = runs.find((run) => run.total_tokens !== null)
  const used = last?.total_tokens ?? null
  // The newest run may have stopped before saving usage; say which run this is.
  const which =
    last && last.id === runs[0]?.id
      ? 'The last run'
      : 'The last run with saved usage'
  const share = used === null ? 0 : Math.min(1, used / budget)
  return (
    <Panel title="Limits">
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Token budget per run</span>
        <span className="tabular-nums">{formatCompactNumber(budget)}</span>
      </div>
      {used !== null ? (
        <>
          <div
            role="meter"
            aria-label={`Tokens ${which.charAt(0).toLowerCase()}${which.slice(1)} used`}
            aria-valuemin={0}
            aria-valuemax={budget}
            aria-valuenow={Math.min(used, budget)}
            className="h-2 overflow-hidden rounded-full bg-muted"
          >
            <div
              className={cn(
                'h-full rounded-full',
                share >= 1 ? 'bg-destructive' : 'bg-foreground/60',
              )}
              style={{ width: `${share * 100}%` }}
            />
          </div>
          <span className="text-xs text-muted-foreground">
            {share >= 1
              ? `${which} used all of it.`
              : `${which} used ${formatCompactNumber(used)} tokens.`}
          </span>
        </>
      ) : null}
    </Panel>
  )
}
