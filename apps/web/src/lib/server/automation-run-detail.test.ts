import { describe, expect, it } from 'vitest'
import { buildRunSteps, cachedInputShare } from './automation-run-detail'

const usage = (total: number) => ({
  input_tokens: total,
  output_tokens: 0,
  cached_input_tokens: 0,
  total_tokens: total,
  model: 'm',
  model_provider: 'p',
  step_count: 1,
  recorded_at_ms: 0,
})

describe('buildRunSteps', () => {
  it('groups tools under their step and gives each step its own tokens', () => {
    const steps = buildRunSteps([
      { kind: 'turn_started' },
      {
        kind: 'tool_finished',
        step: 0,
        toolName: 'tool_github_list_pull_requests',
        ok: true,
        durationMs: 120,
        resultChars: 900,
      },
      { kind: 'step_finished', usage: usage(1000) },
      {
        kind: 'tool_finished',
        step: 1,
        toolName: 'brain_search',
        ok: false,
        error: 'TypeError',
      },
      { kind: 'step_finished', usage: usage(2500) },
      { kind: 'step_finished', usage: usage(4000) },
    ])
    expect(steps).toEqual([
      {
        step: 0,
        tokens: 1000,
        tools: [
          {
            connector: 'GitHub',
            action: 'list pull requests',
            ok: true,
            error_type: null,
            duration_ms: 120,
          },
        ],
      },
      {
        step: 1,
        tokens: 1500,
        tools: [
          {
            connector: null,
            action: 'brain search',
            ok: false,
            error_type: 'TypeError',
            duration_ms: null,
          },
        ],
      },
      { step: 2, tokens: 1500, tools: [] },
    ])
  })

  it('keeps step numbers running across turns', () => {
    const steps = buildRunSteps([
      { kind: 'turn_started' },
      { kind: 'step_finished', usage: usage(10) },
      { kind: 'turn_started' },
      { kind: 'tool_finished', step: 0, toolName: 'complete_automation' },
      { kind: 'step_finished', usage: usage(30) },
    ])
    expect(steps.map((step) => [step.step, step.tools.length])).toEqual([
      [0, 0],
      [1, 1],
    ])
  })

  it('carries no tool input or output, even when an entry has extra fields', () => {
    const [step] = buildRunSteps([
      {
        kind: 'tool_finished',
        step: 0,
        toolName: 'brain_search',
        ok: true,
        input: { query: 'secret' },
        output: 'secret',
      },
    ])
    expect(JSON.stringify(step)).not.toContain('secret')
  })

  it('returns no steps for an empty trace', () => {
    expect(buildRunSteps([])).toEqual([])
  })
})

describe('cachedInputShare', () => {
  it('reads the cached share from saved usage', () => {
    expect(
      cachedInputShare({ ...usage(100), cached_input_tokens: 92 }),
    ).toBeCloseTo(0.92)
  })

  it('is null without usable usage', () => {
    expect(cachedInputShare(null)).toBeNull()
    expect(cachedInputShare({ ...usage(0) })).toBeNull()
  })
})
