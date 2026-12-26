import { useQuery } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { formatCompactNumber, formatDateTime } from '@garden/core/format'
import { describeRunFailure } from '@garden/core/runs/failure'
import type { AutomationRun } from '@/lib/api'
import { isMissingError } from '@/lib/api/errors'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Skeleton } from '@garden/ui/components/ui/skeleton'
import { LoadError } from '@garden/ui/components/common/load-error'
import { cn } from '@garden/ui/lib/utils'
import { useDevSettingsStore } from '@/features/settings/dev-settings-store'
import { DecideAnalysisStatusCard } from '../chat/components/chat-decide-analysis'
import { automationRunOptions } from './queries'
import { RUN_STATUS_LABEL } from './automation-list-format'
import { AutomationRunSteps } from './automation-run-steps'
import {
  AutomationTraceTimeline,
  stringValue,
  traceEvents,
} from './automation-trace-timeline'

const BADGE_CLASS: Record<AutomationRun['status'], string> = {
  pending: 'bg-warning/15 text-text-warning-default',
  queued: 'bg-warning/15 text-text-warning-default',
  running: 'bg-warning/15 text-text-warning-default',
  completed: 'bg-success/15 text-text-success-tertiary',
  failed: 'bg-destructive/10 text-text-danger-default',
  cancelled: 'bg-muted text-muted-foreground',
  skipped: 'bg-muted text-muted-foreground',
}

/** Saved facts only: the status, the failure copy, or the saved output. */
function whatHappened(run: AutomationRun) {
  switch (run.status) {
    case 'failed': {
      if (!run.failure)
        return [run.failure_reason ?? 'The run stopped with an error.']
      const failure = describeRunFailure(run.failure)
      return [failure.title, failure.nextStep]
    }
    case 'completed':
      return [stringValue(run.result_json?.output) ?? 'The run finished.']
    case 'skipped':
      return ['Skipped because another run was still going.']
    case 'cancelled':
      return ['The run was cancelled.']
    default:
      return ['This run is still going. This page updates on its own.']
  }
}

function Stat({
  label,
  value,
  note,
  tone,
}: {
  label: string
  value: string
  note?: string | null
  tone?: 'danger'
}) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border bg-card px-4 py-3">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold tabular-nums">{value}</span>
      {note ? (
        <span
          className={cn(
            'text-xs',
            tone === 'danger'
              ? 'text-text-danger-default'
              : 'text-muted-foreground',
          )}
        >
          {note}
        </span>
      ) : null}
    </div>
  )
}

/** One run: what happened, its saved numbers, and its steps. */
export function AutomationRunPage({
  automationId,
  runId,
  onBack,
}: {
  automationId: string
  runId: string
  onBack?: () => void
}) {
  const wsId = useWorkspaceId()
  const debugMode = useDevSettingsStore((state) => state.debugMode)
  const query = useQuery(automationRunOptions(wsId, automationId, runId))
  const { data } = query

  if (query.isLoading) {
    return (
      <div
        className="mx-auto flex max-w-5xl flex-col gap-4 p-6"
        aria-label="Loading run"
      >
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  }
  if (!data && query.isError && !isMissingError(query.error)) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <LoadError
          message="Could not load this run."
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </div>
    )
  }
  if (!data) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        Run not found
      </div>
    )
  }

  const { run, steps, automation } = data
  const when = run.triggered_at ?? run.created_at
  const failureTitle = run.failure
    ? describeRunFailure(run.failure).title.replace(/\.$/, '').toLowerCase()
    : null
  const overBudget =
    run.total_tokens !== null && run.total_tokens >= data.run_token_budget
  const lastStep = [...steps].reverse().find((step) => step.tokens !== null)
  const trace = traceEvents(run.result_json)

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8">
        <header className="flex flex-col gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            {automation.title}
          </button>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">
              {when ? `Run on ${formatDateTime(when)}` : 'Run'}
            </h1>
            <span
              className={cn(
                'rounded-full px-2.5 py-0.5 text-sm font-medium',
                BADGE_CLASS[run.status],
              )}
            >
              {RUN_STATUS_LABEL[run.status]}
            </span>
          </div>
        </header>

        <section className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-4 sm:px-5">
          <h2 className="text-sm font-medium">What happened</h2>
          {whatHappened(run).map((line) => (
            <p
              key={line}
              className="max-w-3xl text-[15px] leading-relaxed whitespace-pre-wrap text-muted-foreground"
            >
              {line}
            </p>
          ))}
          {run.decide_analysis_run_ids.map((decideRunId) => (
            <DecideAnalysisStatusCard key={decideRunId} runId={decideRunId} />
          ))}
        </section>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Stat
            label="Steps"
            value={run.step_count !== null ? String(run.step_count) : '—'}
          />
          <Stat
            label="Tokens used"
            value={
              run.total_tokens !== null
                ? run.total_tokens.toLocaleString('en-US')
                : '—'
            }
            note={
              overBudget
                ? `Reached the ${formatCompactNumber(data.run_token_budget)} limit`
                : data.cached_input_share !== null
                  ? `${Math.round(data.cached_input_share * 100)}% of input was cached`
                  : null
            }
            tone={overBudget ? 'danger' : undefined}
          />
          <Stat
            label="Last step size"
            value={
              lastStep?.tokens != null
                ? formatCompactNumber(lastStep.tokens)
                : '—'
            }
            note={lastStep ? 'tokens added in the last step' : null}
          />
        </div>

        <AutomationRunSteps
          run={run}
          steps={steps}
          failureTitle={failureTitle}
        />

        {debugMode && trace.length > 0 ? (
          <section className="rounded-xl border bg-card px-4 py-4 sm:px-5">
            <h2 className="text-sm font-medium">Raw trace</h2>
            <AutomationTraceTimeline trace={trace} />
          </section>
        ) : null}
      </div>
    </div>
  )
}
