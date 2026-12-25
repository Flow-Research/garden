import { formatCompactNumber } from '@garden/core/format'
import type { AutomationRun, AutomationRunStep } from '@/lib/api'
import { cn } from '@garden/ui/lib/utils'

function toolLabel(tool: AutomationRunStep['tools'][number]) {
  return tool.connector ? `${tool.connector} · ${tool.action}` : tool.action
}

function endRow(run: AutomationRun, failureTitle: string | null) {
  switch (run.status) {
    case 'completed':
      return { label: 'Done', text: 'Finished.', tone: 'success' as const }
    case 'failed':
      return {
        label: 'Stop',
        text: failureTitle
          ? `Stopped: ${failureTitle}`
          : 'Stopped with an error.',
        tone: 'danger' as const,
      }
    case 'cancelled':
      return { label: 'Stop', text: 'Cancelled.', tone: 'neutral' as const }
    default:
      return null
  }
}

/**
 * The run's model steps in order, with the tools each one called. Built from
 * the saved trace, which holds tool names and outcomes but no input or output.
 */
export function AutomationRunSteps({
  run,
  steps,
  failureTitle,
}: {
  run: AutomationRun
  steps: AutomationRunStep[]
  failureTitle: string | null
}) {
  const end = endRow(run, failureTitle)
  return (
    <section
      aria-labelledby="run-steps"
      className="overflow-hidden rounded-xl border bg-card"
    >
      <h2
        id="run-steps"
        className="border-b px-4 py-3.5 text-sm font-medium sm:px-5"
      >
        Step by step
      </h2>
      {steps.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-muted-foreground">
          {run.status === 'skipped'
            ? 'This run was skipped, so it took no steps.'
            : 'No steps were saved for this run.'}
        </p>
      ) : (
        <ol className="divide-y">
          {steps.map((step) => (
            <li key={step.step} className="flex gap-3 px-4 py-3 sm:px-5">
              <span className="w-14 shrink-0 text-sm text-muted-foreground tabular-nums">
                {step.step + 1}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                {step.tools.length === 0 ? (
                  <span className="text-sm text-muted-foreground">
                    Thought, no tools called
                  </span>
                ) : (
                  step.tools.map((tool, index) => (
                    <span
                      key={`${tool.action}-${index}`}
                      className="text-sm break-words"
                    >
                      {toolLabel(tool)}
                      {tool.ok === false ? (
                        <span className="text-text-danger-default">
                          {' '}
                          · failed
                          {tool.error_type ? ` (${tool.error_type})` : ''}
                        </span>
                      ) : null}
                    </span>
                  ))
                )}
              </div>
              {step.tokens !== null ? (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatCompactNumber(step.tokens)} tokens
                </span>
              ) : null}
            </li>
          ))}
          {end ? (
            <li
              className={cn(
                'flex gap-3 px-4 py-3 sm:px-5',
                end.tone === 'danger' && 'bg-destructive/5',
                end.tone === 'success' && 'bg-success/5',
              )}
            >
              <span className="w-14 shrink-0 text-sm font-medium">
                {end.label}
              </span>
              <span className="text-sm">{end.text}</span>
            </li>
          ) : null}
        </ol>
      )}
    </section>
  )
}
