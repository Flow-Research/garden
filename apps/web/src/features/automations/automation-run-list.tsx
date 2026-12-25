import { formatCompactNumber, formatDateTime } from '@garden/core/format'
import { describeRunFailure } from '@garden/core/runs/failure'
import type {
  AutomationRun,
  AutomationRunSource,
  AutomationRunStatus,
} from '@/lib/api'
import { Skeleton } from '@garden/ui/components/ui/skeleton'
import { cn } from '@garden/ui/lib/utils'
import { isPlainLeftClick } from '@/features/navigation/is-plain-left-click'
import { DecideAnalysisStatusCard } from '../chat/components/chat-decide-analysis'
import { RUN_STATUS_LABEL } from './automation-list-format'
import {
  AutomationTraceTimeline,
  stringValue,
  traceEvents,
} from './automation-trace-timeline'

const DOT_CLASS: Record<AutomationRunStatus, string> = {
  pending: 'bg-warning',
  queued: 'bg-warning',
  running: 'bg-warning',
  completed: 'bg-success',
  failed: 'bg-destructive',
  cancelled: 'bg-muted-foreground/60',
  skipped: 'bg-muted-foreground/30',
}

const SOURCE_LABEL: Record<AutomationRunSource, string> = {
  schedule: 'Scheduled',
  manual: 'Run now',
  webhook: 'Webhook',
  api: 'API',
}

/**
 * One plain reason, taken from the saved error type. Skipped runs are
 * recorded by the concurrency check; nothing else in Garden writes them.
 */
function runReason(run: AutomationRun) {
  if (run.status === 'skipped') return 'another run was still going'
  if (run.status !== 'failed') return null
  if (!run.failure) return 'Garden did not save a known reason'
  const title = describeRunFailure(run.failure).title
  return title.charAt(0).toLowerCase() + title.slice(1).replace(/\.$/, '')
}

function runMeta(run: AutomationRun) {
  const when = run.triggered_at ?? run.created_at
  const parts = [
    when ? formatDateTime(when) : null,
    SOURCE_LABEL[run.source],
    run.step_count !== null
      ? `${run.step_count} step${run.step_count === 1 ? '' : 's'}`
      : null,
    run.total_tokens !== null
      ? `${formatCompactNumber(run.total_tokens)} tokens`
      : null,
  ]
  return parts.filter(Boolean).join(' · ')
}

function RunRow({
  run,
  debugMode,
  onOpenRun,
}: {
  run: AutomationRun
  debugMode: boolean
  onOpenRun?: (runId: string) => void
}) {
  const reason = runReason(run)
  const output = stringValue(run.result_json?.output)
  const trace = traceEvents(run.result_json)
  return (
    <li className="flex gap-3 px-4 py-3.5 sm:px-5">
      <span
        aria-hidden
        className={cn(
          'mt-1.5 size-2.5 shrink-0 rounded-full',
          DOT_CLASS[run.status],
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm font-medium">
          {RUN_STATUS_LABEL[run.status]}
          {reason ? ` · ${reason}` : null}
        </span>
        {run.status === 'failed' && run.failure ? (
          <span className="text-sm text-muted-foreground">
            {describeRunFailure(run.failure).nextStep}
          </span>
        ) : run.status === 'failed' && run.failure_reason ? (
          <span className="text-sm text-muted-foreground">
            {run.failure_reason}
          </span>
        ) : output ? (
          <span className="line-clamp-2 text-sm text-muted-foreground">
            {output}
          </span>
        ) : null}
        <span className="text-xs text-muted-foreground">{runMeta(run)}</span>
        {run.decide_analysis_run_ids.map((decideRunId) => (
          <DecideAnalysisStatusCard key={decideRunId} runId={decideRunId} />
        ))}
        {debugMode && trace.length > 0 ? (
          <AutomationTraceTimeline trace={trace} />
        ) : null}
      </div>
      <a
        href={`/workflows/${encodeURIComponent(run.automation_id)}/runs/${encodeURIComponent(run.id)}`}
        className="shrink-0 self-start text-sm font-medium text-text-success-tertiary hover:underline"
        onClick={(event) => {
          if (!onOpenRun || !isPlainLeftClick(event)) return
          event.preventDefault()
          onOpenRun(run.id)
        }}
      >
        Open run<span className="sr-only"> from {runMeta(run)}</span> →
      </a>
    </li>
  )
}

/** The workflow's runs, newest first, each with a plain reason when it failed. */
export function AutomationRunList({
  runs,
  loading,
  debugMode,
  onOpenRun,
}: {
  runs: AutomationRun[]
  loading: boolean
  debugMode: boolean
  onOpenRun?: (runId: string) => void
}) {
  return (
    <section
      aria-labelledby="workflow-runs"
      className="overflow-hidden rounded-xl border bg-card"
    >
      <h2
        id="workflow-runs"
        className="border-b px-4 py-3.5 text-sm font-medium sm:px-5"
      >
        Runs
      </h2>
      {loading ? (
        <div className="flex flex-col gap-2 p-4" aria-label="Loading runs">
          {Array.from({ length: 3 }).map((_, index) => (
            <Skeleton key={index} className="h-12 w-full" />
          ))}
        </div>
      ) : runs.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-muted-foreground">
          No runs yet. Use Run now to start one.
        </p>
      ) : (
        <ul className="divide-y">
          {runs.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              debugMode={debugMode}
              onOpenRun={onOpenRun}
            />
          ))}
        </ul>
      )}
    </section>
  )
}
