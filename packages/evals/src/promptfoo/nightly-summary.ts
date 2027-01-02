import { Result } from 'better-result'
import { z } from 'zod'

// Promptfoo writes a row without a Garden report when it ends a trial or never
// starts one, so every Garden field is optional here.
const promptfooReportSchema = z.object({
  results: z.object({
    results: z.array(
      z.object({
        vars: z.object({ taskId: z.string() }),
        response: z
          .object({
            metadata: z
              .object({
                garden: z
                  .object({
                    outcome: z.enum(['passed', 'failed', 'invalid']),
                    recordedAt: z.iso.datetime().optional(),
                    trial: z
                      .object({ allocatedAt: z.iso.datetime() })
                      .optional(),
                    configuration: z
                      .object({ deadlineMs: z.number() })
                      .optional(),
                  })
                  .optional(),
              })
              .optional(),
          })
          .nullish(),
      }),
    ),
  }),
})

type Row = z.infer<typeof promptfooReportSchema>['results']['results'][number]

const seconds = (ms: number | undefined) =>
  ms === undefined ? '-' : `${Math.round(ms / 1000)} s`

/** The time one graded trial took, without its reset. */
function gradedTrialMs(row: Row) {
  const report = row.response?.metadata?.garden
  return report?.trial && report.recordedAt && report.outcome !== 'invalid'
    ? [Date.parse(report.recordedAt) - Date.parse(report.trial.allocatedAt)]
    : []
}

function taskLine(taskId: string, rows: Row[]) {
  const reports = rows.map((row) => row.response?.metadata?.garden)
  const count = (outcome: string | undefined) =>
    reports.filter((report) => report?.outcome === outcome).length
  const times = rows.flatMap(gradedTrialMs)
  const slowest = times.length > 0 ? Math.max(...times) : undefined
  const limit = reports.find((report) => report?.configuration)?.configuration
  // Every trial must pass, matching the Promptfoo assert's pass^k rule.
  const verdict = count('passed') === rows.length ? 'Pass' : 'Fail'
  return `| \`${taskId}\` | ${verdict} | ${count('passed')} of ${rows.length} | ${count('failed')} | ${count('invalid')} | ${count(undefined)} | ${seconds(slowest)} | ${seconds(limit?.deadlineMs)} |`
}

/**
 * Counts the trials of each task from Promptfoo's JSON report. Repeats of one
 * task are separate rows there, so its own output does not show that a task
 * passed two times out of three.
 */
export function renderNightlySummary(report: unknown): Result<string, string> {
  const parsed = promptfooReportSchema.safeParse(report)
  if (!parsed.success)
    return Result.err('The Promptfoo report has an unexpected shape.')
  const byTask = Map.groupBy(
    parsed.data.results.results,
    (row) => row.vars.taskId,
  )
  return Result.ok(
    [
      '## Garden evals',
      '',
      '| Task | Verdict | Passed | Failed | Invalid | No result | Slowest graded trial | Time limit |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...[...byTask].map(([taskId, rows]) => taskLine(taskId, rows)),
      '',
      'No result means that Promptfoo ended the trial or never started it.',
      '',
    ].join('\n'),
  )
}
