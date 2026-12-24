import assert from 'node:assert/strict'
import { it } from 'node:test'
import { renderNightlySummary } from './nightly-summary.ts'

const allocatedAt = '2026-01-01T00:00:00.000Z'

function row(taskId: string, outcome?: string, seconds = 0) {
  return {
    vars: { taskId },
    ...(outcome && {
      response: {
        metadata: {
          garden: {
            outcome,
            trial: { allocatedAt },
            recordedAt: new Date(
              Date.parse(allocatedAt) + seconds * 1000,
            ).toISOString(),
            configuration: { deadlineMs: 90_000 },
          },
        },
      },
    }),
  }
}

const render = (rows: unknown[]) =>
  renderNightlySummary({ results: { results: rows } }).match({
    ok: (summary) => summary,
    err: (message) => assert.fail(message),
  })

it('counts every repeat of a task and times only graded trials', () => {
  const summary = render([
    row('a.varies', 'passed', 20),
    row('a.varies', 'failed', 31),
    row('a.varies', 'invalid', 90),
    row('b.once', 'passed', 5),
  ])
  assert.match(
    summary,
    /\| `a\.varies` \| Fail \| 1 of 3 \| 1 \| 1 \| 0 \| 31 s \| 90 s \|/,
  )
  assert.match(
    summary,
    /\| `b\.once` \| Pass \| 1 of 1 \| 0 \| 0 \| 0 \| 5 s \|/,
  )
})

it('counts trials that Promptfoo ended or never started', () => {
  const summary = render([
    row('a.varies', 'passed', 20),
    { ...row('a.varies'), response: null, error: 'AbortError' },
    { ...row('a.varies'), error: 'Evaluation exceeded max duration' },
  ])
  assert.match(summary, /\| `a\.varies` \| Fail \| 1 of 3 \| 0 \| 0 \| 2 \|/)
})

it('reads the short report of a trial whose reset failed', () => {
  const summary = render([
    {
      vars: { taskId: 'a.varies' },
      response: { metadata: { garden: { outcome: 'invalid' } } },
    },
  ])
  assert.match(
    summary,
    /\| `a\.varies` \| Fail \| 0 of 1 \| 0 \| 1 \| 0 \| - \| - \|/,
  )
})

it('refuses a report it does not understand', () => {
  assert.equal(renderNightlySummary({ results: [] }).isErr(), true)
})
