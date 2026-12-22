import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getRunWorkflowTurnCompleteEventType,
  RunWorkflow,
} from './run-workflow'
import { runFailure } from '@garden/core/runs/failure'
import { MAX_TURN_EVENT_CHECKS } from './run-workflow-turn-wait'
import {
  DECIDE_ANALYSIS_OWNER_WAIT_MS,
  DECIDE_ANALYSIS_TIME_LIMIT_MS,
} from './decide-analysis-types'

vi.mock('agents/workflows', () => ({
  AgentWorkflow: class {},
}))

type FakeAgent = {
  completeRunTurn: ReturnType<typeof vi.fn>
  readRunTurnStatus: ReturnType<typeof vi.fn>
  failRunTurn: ReturnType<typeof vi.fn>
}

/** The private wait the tests drive, with the inputs it reads. */
type WorkflowInternals = {
  agent: FakeAgent
  waitForSubmittedTurnCompletion: (input: {
    event: { payload: { kind: 'issue'; runId: string; issueId: string } }
    runId: string
    started: {
      kind: 'submitted'
      submissionId: string
      submissionStatus: string
    }
    step: FakeStep
    turn: number
  }) => Promise<{ status: string }>
}

type FakeStep = ReturnType<typeof fakeStep>

/**
 * A Workflow step that runs `do` callbacks inline and resolves each
 * `waitForEvent` from `eventArrives` (false = the wait times out).
 */
function fakeStep(eventArrives: (waitIndex: number) => boolean) {
  let waits = 0
  return {
    waitForEvent: vi.fn(async (name: string) => {
      if (eventArrives(waits++)) return { payload: {}, type: name }
      throw new Error('timed out')
    }),
    do: vi.fn(
      async (
        _name: string,
        _config: unknown,
        callback: () => Promise<unknown>,
      ) => await callback(),
    ),
  }
}

function setup(statuses: Array<string | null>) {
  const workflow = Object.create(RunWorkflow.prototype) as WorkflowInternals
  const agent: FakeAgent = {
    completeRunTurn: vi.fn(async () => ({ status: 'succeeded' })),
    readRunTurnStatus: vi.fn(async () => ({
      status: statuses.shift() ?? 'running',
    })),
    failRunTurn: vi.fn(async () => ({ status: 'failed' })),
  }
  workflow.agent = agent
  return { workflow, agent }
}

function waitInput(step: FakeStep) {
  return {
    event: {
      payload: { kind: 'issue' as const, runId: 'run-1', issueId: 'issue-1' },
    },
    runId: 'run-1',
    started: {
      kind: 'submitted' as const,
      submissionId: 'submission-1',
      submissionStatus: 'running',
    },
    step,
    turn: 0,
  }
}

describe('RunWorkflow turn completion', () => {
  it('completes the turn when its event arrives', async () => {
    const { workflow, agent } = setup([])
    const step = fakeStep(() => true)

    const result = await workflow.waitForSubmittedTurnCompletion(
      waitInput(step),
    )

    expect(result).toEqual({ status: 'succeeded' })
    expect(agent.readRunTurnStatus).not.toHaveBeenCalled()
    expect(step.waitForEvent).toHaveBeenCalledWith(
      'turn-0-complete-event',
      expect.objectContaining({ type: 'run-turn-complete-submission-1' }),
    )
  })

  it('recovers from a lost event once Think reports the turn finished', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { workflow, agent } = setup(['running', 'completed'])
    const step = fakeStep(() => false)

    const result = await workflow.waitForSubmittedTurnCompletion(
      waitInput(step),
    )

    expect(result).toEqual({ status: 'succeeded' })
    expect(agent.readRunTurnStatus).toHaveBeenCalledTimes(2)
    expect(agent.completeRunTurn).toHaveBeenCalledWith({
      runId: 'run-1',
      issueId: 'issue-1',
      submissionId: 'submission-1',
    })
    expect(agent.failRunTurn).not.toHaveBeenCalled()
  })

  it('keeps waiting while the turn runs and completes on a later event', async () => {
    const { workflow, agent } = setup(['running'])
    const step = fakeStep((waitIndex) => waitIndex === 1)

    const result = await workflow.waitForSubmittedTurnCompletion(
      waitInput(step),
    )

    expect(result).toEqual({ status: 'succeeded' })
    expect(step.waitForEvent).toHaveBeenNthCalledWith(
      2,
      'turn-0-complete-event-1',
      expect.anything(),
    )
    expect(agent.readRunTurnStatus).toHaveBeenCalledTimes(1)
  })

  it('fails the run when the turn never settles', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { workflow, agent } = setup([])
    const step = fakeStep(() => false)

    const result = await workflow.waitForSubmittedTurnCompletion(
      waitInput(step),
    )

    expect(result).toEqual({ status: 'failed' })
    expect(step.waitForEvent).toHaveBeenCalledTimes(MAX_TURN_EVENT_CHECKS)
    expect(agent.failRunTurn).toHaveBeenCalledWith({
      runId: 'run-1',
      issueId: 'issue-1',
      failure: runFailure('turn_timed_out'),
    })
    expect(agent.completeRunTurn).not.toHaveBeenCalled()
  })

  it('surfaces a status check that keeps failing so Workflow retries the step', async () => {
    const { workflow, agent } = setup([])
    agent.readRunTurnStatus.mockRejectedValue(new Error('agent unavailable'))
    const step = fakeStep(() => false)

    await expect(
      workflow.waitForSubmittedTurnCompletion(waitInput(step)),
    ).rejects.toThrow('agent unavailable')
    expect(agent.failRunTurn).not.toHaveBeenCalled()
  })
})

type AutomationAgent = {
  executeAutomationRunTurn: ReturnType<typeof vi.fn>
  completeAutomationRunTurn: ReturnType<typeof vi.fn>
}

/**
 * An automation run whose first turn starts a Decide analysis and whose
 * second turn finishes the run. `waitForEvent` resolves unless the event type
 * is in `missedEvents`, which models a wait that times out.
 */
function automationSetup(input: {
  decideSettled: boolean
  missedEvents?: readonly string[]
}) {
  const workflow = Object.create(RunWorkflow.prototype) as {
    agent: AutomationAgent
    run: (
      event: { payload: { kind: 'automation'; runId: string } },
      step: unknown,
    ) => Promise<{ runId: string; status: string }>
  }
  const agent: AutomationAgent = {
    executeAutomationRunTurn: vi.fn(async ({ turn }: { turn: number }) => ({
      kind: 'submitted',
      submissionId: `submission-${turn}`,
      submissionStatus: 'completed',
    })),
    completeAutomationRunTurn: vi
      .fn()
      .mockResolvedValueOnce({
        status: 'running',
        waitingOn: {
          kind: 'decide_analysis',
          decideRunId: 'decide-1',
          settled: input.decideSettled,
        },
      })
      .mockResolvedValueOnce({ status: 'completed' }),
  }
  workflow.agent = agent
  const step = {
    do: vi.fn(
      async (
        _name: string,
        _config: unknown,
        callback: () => Promise<unknown>,
      ) => await callback(),
    ),
    waitForEvent: vi.fn(async (name: string, options: { type: string }) => {
      if (input.missedEvents?.includes(options.type)) {
        throw new Error('timed out')
      }
      return { payload: {}, type: name }
    }),
    reportComplete: vi.fn(async () => undefined),
  }
  return { workflow, agent, step }
}

const automationEvent = {
  payload: { kind: 'automation' as const, runId: 'automation-run-1' },
}

describe('RunWorkflow Decide pause', () => {
  it('waits for the Decide event, then resumes the agent with that run', async () => {
    const { workflow, agent, step } = automationSetup({ decideSettled: false })

    const result = await workflow.run(automationEvent, step)

    expect(result).toEqual({ runId: 'automation-run-1', status: 'completed' })
    expect(step.waitForEvent).toHaveBeenCalledWith('turn-0-decide-analysis', {
      type: 'decide-analysis-finished:decide-1',
      timeout: DECIDE_ANALYSIS_OWNER_WAIT_MS,
    })
    expect(agent.executeAutomationRunTurn).toHaveBeenNthCalledWith(2, {
      runId: 'automation-run-1',
      mode: 'resume',
      turn: 1,
      decideRunId: 'decide-1',
    })
  })

  it('bounds the wait just past the Decide provider limit', () => {
    expect(DECIDE_ANALYSIS_OWNER_WAIT_MS).toBeGreaterThan(
      DECIDE_ANALYSIS_TIME_LIMIT_MS + 60_000,
    )
    expect(DECIDE_ANALYSIS_OWNER_WAIT_MS).toBeLessThanOrEqual(
      DECIDE_ANALYSIS_TIME_LIMIT_MS + 15 * 60_000,
    )
  })

  it('skips the wait when Decide already finished', async () => {
    const { workflow, agent, step } = automationSetup({ decideSettled: true })

    await workflow.run(automationEvent, step)

    expect(step.waitForEvent).not.toHaveBeenCalledWith(
      'turn-0-decide-analysis',
      expect.anything(),
    )
    expect(agent.executeAutomationRunTurn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ mode: 'resume', decideRunId: 'decide-1' }),
    )
  })

  it('still resumes the agent when the Decide event never arrives', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { workflow, agent, step } = automationSetup({
      decideSettled: false,
      missedEvents: ['decide-analysis-finished:decide-1'],
    })

    const result = await workflow.run(automationEvent, step)

    expect(result.status).toBe('completed')
    expect(agent.executeAutomationRunTurn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ mode: 'resume', decideRunId: 'decide-1' }),
    )
  })
})

describe('RunWorkflow run status invariant', () => {
  it('fails the run instead of completing while the run row is still live', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const workflow = Object.create(RunWorkflow.prototype) as {
      agent: Record<string, ReturnType<typeof vi.fn>>
      run: (
        event: {
          payload: { kind: 'issue'; runId: string; issueId: string }
        },
        step: unknown,
      ) => Promise<{ runId: string; status: string }>
    }
    workflow.agent = {
      executeRunTurn: vi.fn(async () => ({
        kind: 'submitted',
        submissionId: 'submission-0',
        submissionStatus: 'completed',
      })),
      completeRunTurn: vi.fn(async () => ({ status: 'running' })),
      failRunTurn: vi.fn(async () => ({ status: 'failed' })),
      submitBrainWriteBack: vi.fn(),
    }
    const step = {
      do: vi.fn(
        async (
          _name: string,
          _config: unknown,
          callback: () => Promise<unknown>,
        ) => await callback(),
      ),
      waitForEvent: vi.fn(),
      reportComplete: vi.fn(async () => undefined),
    }

    const result = await workflow.run(
      { payload: { kind: 'issue', runId: 'run-1', issueId: 'issue-1' } },
      step,
    )

    expect(workflow.agent.failRunTurn).toHaveBeenCalledWith({
      runId: 'run-1',
      issueId: 'issue-1',
      failure: runFailure('workflow_ended_with_live_run'),
    })
    expect(result).toEqual({ runId: 'run-1', status: 'failed' })
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'failed',
    })
    expect(workflow.agent.submitBrainWriteBack).not.toHaveBeenCalled()
  })
})

/**
 * An issue run whose single turn finishes the run. The step caches each
 * result by step name, as Workflow does, so running the same instance again
 * replays instead of calling the agent. Like Workflow, it rejects a step whose
 * callback keeps failing after its retries. `waitForEvent` resolves at once,
 * as if the write-back turn reported it settled.
 */
function finishedIssueRun(input: {
  completion?: Record<string, unknown>
  submit?: ReturnType<typeof vi.fn>
  finish?: ReturnType<typeof vi.fn>
  recordFailure?: ReturnType<typeof vi.fn>
}) {
  const workflow = Object.create(RunWorkflow.prototype) as {
    agent: Record<string, ReturnType<typeof vi.fn>> & {
      recordBrainWriteBackFailure: ReturnType<typeof vi.fn>
    }
    run: (
      event: { payload: { kind: 'issue'; runId: string; issueId: string } },
      step: unknown,
    ) => Promise<{ runId: string; status: string }>
  }
  workflow.agent = {
    executeRunTurn: vi.fn(async () => ({
      kind: 'submitted',
      submissionId: 'submission-0',
      submissionStatus: 'completed',
    })),
    completeRunTurn: vi.fn(
      async () =>
        input.completion ?? {
          status: 'succeeded',
          brainWriteBack: { originGeneration: 3 },
        },
    ),
    submitBrainWriteBack:
      input.submit ??
      vi.fn(async ({ attempt }: { attempt: number }) => ({
        kind: 'submitted',
        submissionId: `brain-write-back:issue:run-1:${attempt}`,
        status: 'running',
      })),
    readBrainWriteBackStatus: vi.fn(async () => ({ status: 'completed' })),
    finishBrainWriteBack:
      input.finish ?? vi.fn(async () => ({ status: 'completed', ok: true })),
    recordBrainWriteBackFailure:
      input.recordFailure ?? vi.fn(async () => undefined),
  }
  const cache = new Map<string, unknown>()
  const step = {
    do: vi.fn(
      async (
        name: string,
        _config: unknown,
        callback: () => Promise<unknown>,
      ) => {
        if (cache.has(name)) return cache.get(name)
        const result = await callback()
        cache.set(name, result)
        return result
      },
    ),
    waitForEvent: vi.fn(async (name: string) => ({ payload: {}, type: name })),
    reportComplete: vi.fn(async () => undefined),
  }
  return { workflow, step }
}

/** Finish results in attempt order; the last one repeats. */
function finishing(
  ...statuses: Array<{
    status: 'completed' | 'failed' | 'unsettled'
    ok?: boolean
  }>
) {
  return vi.fn(async () => {
    const next =
      statuses.length > 1 ? statuses.shift() : statuses[statuses.length - 1]
    return next!
  })
}

const issueEvent = {
  payload: { kind: 'issue' as const, runId: 'run-1', issueId: 'issue-1' },
}

const writeBackSteps = (step: { do: ReturnType<typeof vi.fn> }) =>
  step.do.mock.calls
    .map(([name]) => name as string)
    .filter((name) => name.startsWith('brain-write-back'))

const firstCallOrder = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY

/** A promise whose settlement the test controls. */
function deferred() {
  let resolve: () => void = () => {}
  let reject: (reason?: unknown) => void = () => {}
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('RunWorkflow Brain write-back', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('submits, waits for and finishes the write-back before reporting the run complete', async () => {
    const finish = finishing({ status: 'completed', ok: true })
    const { workflow, step } = finishedIssueRun({ finish })

    const result = await workflow.run(issueEvent, step)

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(1)
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledWith({
      params: issueEvent.payload,
      originGeneration: 3,
      attempt: 1,
    })
    expect(writeBackSteps(step)).toEqual([
      'brain-write-back-submit',
      'brain-write-back-finish',
    ])
    expect(step.waitForEvent).toHaveBeenCalledWith(
      'brain-write-back-complete-event',
      expect.objectContaining({
        type: getRunWorkflowTurnCompleteEventType(
          'brain-write-back:issue:run-1:1',
        ),
      }),
    )
    expect(finish).toHaveBeenCalledWith({
      params: issueEvent.payload,
      submissionId: 'brain-write-back:issue:run-1:1',
    })
    expect(finish.mock.invocationCallOrder[0]).toBeLessThan(
      step.reportComplete.mock.invocationCallOrder[0]!,
    )
    expect(workflow.agent.recordBrainWriteBackFailure).not.toHaveBeenCalled()
  })

  it('treats a cached completed finish result without ok as success', async () => {
    const finish = vi.fn(async () => ({ status: 'completed' }))
    const { workflow, step } = finishedIssueRun({ finish })

    const result = await workflow.run(issueEvent, step)

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).not.toHaveBeenCalled()
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'succeeded',
    })
  })

  it('retries a failed write-back turn with a fresh submission', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const finish = finishing(
      { status: 'failed', ok: false },
      { status: 'completed', ok: true },
    )
    const { workflow, step } = finishedIssueRun({ finish })

    const result = await workflow.run(issueEvent, step)

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(writeBackSteps(step)).toEqual([
      'brain-write-back-submit',
      'brain-write-back-finish',
      'brain-write-back-submit-2',
      'brain-write-back-finish-2',
    ])
    expect(step.waitForEvent).toHaveBeenCalledWith(
      'brain-write-back-2-complete-event',
      expect.objectContaining({
        type: getRunWorkflowTurnCompleteEventType(
          'brain-write-back:issue:run-1:2',
        ),
      }),
    )
    expect(finish).toHaveBeenLastCalledWith({
      params: issueEvent.payload,
      submissionId: 'brain-write-back:issue:run-1:2',
    })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(2)
    expect(workflow.agent.recordBrainWriteBackFailure).not.toHaveBeenCalled()
  })

  it('records exhausted write-back retries on the run before reporting complete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const { workflow, step } = finishedIssueRun({
      finish: finishing({ status: 'failed', ok: false }),
      recordFailure: vi.fn(() => recording.promise),
    })

    const running = workflow.run(issueEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    expect(step.reportComplete).not.toHaveBeenCalled()
    recording.resolve()
    const result = await running

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'succeeded',
    })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(3)
    expect(writeBackSteps(step)).toContain('brain-write-back-finish-3')
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledWith({
      params: issueEvent.payload,
      attempts: 3,
      reason: 'failed',
    })
    expect(
      firstCallOrder(workflow.agent.recordBrainWriteBackFailure),
    ).toBeLessThan(firstCallOrder(step.reportComplete))
    const failure = JSON.stringify(logged.mock.calls)
    expect(failure).toContain('run_workflow.brain_write_back_failed')
    expect(failure).toContain('"attempts":3')
  })

  it('records an unsettled write-back on the run before reporting complete', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { workflow, step } = finishedIssueRun({
      finish: finishing({ status: 'unsettled', ok: false }),
    })

    const result = await workflow.run(issueEvent, step)

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledWith({
      params: issueEvent.payload,
      attempts: 1,
      reason: 'unsettled',
    })
    expect(
      firstCallOrder(workflow.agent.recordBrainWriteBackFailure),
    ).toBeLessThan(firstCallOrder(step.reportComplete))
    const failure = JSON.stringify(logged.mock.calls)
    expect(failure).toContain('run_workflow.brain_write_back_failed')
    expect(failure).toContain('"status":"unsettled"')
  })

  it('replays cached attempts without submitting again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { workflow, step } = finishedIssueRun({
      finish: finishing(
        { status: 'failed', ok: false },
        { status: 'completed', ok: true },
      ),
    })

    await workflow.run(issueEvent, step)
    const replayed = await workflow.run(issueEvent, step)

    expect(replayed).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(2)
    expect(workflow.agent.finishBrainWriteBack).toHaveBeenCalledTimes(2)
    expect(workflow.agent.recordBrainWriteBackFailure).not.toHaveBeenCalled()
  })

  it('does not wait or finish when the write-back was skipped', async () => {
    const { workflow, step } = finishedIssueRun({
      submit: vi.fn(async () => ({
        kind: 'skipped',
        reason: 'no_workspace',
      })),
    })

    await workflow.run(issueEvent, step)

    expect(step.waitForEvent).not.toHaveBeenCalled()
    expect(workflow.agent.finishBrainWriteBack).not.toHaveBeenCalled()
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).not.toHaveBeenCalled()
  })

  it('skips write-back for a run that ended without knowledge to file', async () => {
    const { workflow, step } = finishedIssueRun({
      completion: { status: 'failed' },
    })

    const result = await workflow.run(issueEvent, step)

    expect(result).toEqual({ runId: 'run-1', status: 'failed' })
    expect(workflow.agent.submitBrainWriteBack).not.toHaveBeenCalled()
  })

  it('records a write-back error result on the run before reporting complete', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const { workflow, step } = finishedIssueRun({
      submit: vi.fn(async () => {
        throw new Error('Brain unavailable')
      }),
      recordFailure: vi.fn(() => recording.promise),
    })

    const running = workflow.run(issueEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    expect(step.reportComplete).not.toHaveBeenCalled()
    recording.resolve()
    const result = await running

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'succeeded',
    })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledWith({
      params: issueEvent.payload,
      attempts: 1,
      reason: 'error',
    })
    expect(
      firstCallOrder(workflow.agent.recordBrainWriteBackFailure),
    ).toBeLessThan(firstCallOrder(step.reportComplete))
    expect(JSON.stringify(logged.mock.calls)).toContain(
      'run_workflow.brain_write_back_failed',
    )
  })

  it('does not report complete when recording the write-back failure rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const { workflow, step } = finishedIssueRun({
      submit: vi.fn(async () => {
        throw new Error('Brain unavailable')
      }),
      recordFailure: vi.fn(() => recording.promise),
    })

    const running = workflow.run(issueEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    recording.reject(new Error('Run ledger unavailable'))
    await expect(running).rejects.toThrow('Run ledger unavailable')
    expect(step.reportComplete).not.toHaveBeenCalled()
  })

  it('retries a write-back that completed with ok:false then records failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const { workflow, step } = finishedIssueRun({
      finish: finishing({ status: 'completed', ok: false }),
      recordFailure: vi.fn(() => recording.promise),
    })

    const running = workflow.run(issueEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    expect(step.reportComplete).not.toHaveBeenCalled()
    recording.resolve()
    const result = await running

    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'succeeded',
    })
    expect(workflow.agent.submitBrainWriteBack).toHaveBeenCalledTimes(3)
    expect(writeBackSteps(step)).toContain('brain-write-back-finish-3')
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(1)
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledWith({
      params: issueEvent.payload,
      attempts: 3,
      reason: 'failed',
    })
    expect(
      firstCallOrder(workflow.agent.recordBrainWriteBackFailure),
    ).toBeLessThan(firstCallOrder(step.reportComplete))
  })

  it('survives a write-back failure record that matches zero rows (e.g. run deleted)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const { workflow, step } = finishedIssueRun({
      submit: vi.fn(async () => {
        throw new Error('Brain unavailable')
      }),
      recordFailure: vi.fn(() => recording.promise),
    })

    const running = workflow.run(issueEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    expect(step.reportComplete).not.toHaveBeenCalled()
    recording.resolve()
    const result = await running

    // The run completes regardless of zero-row match; the implementation
    // in agent-do.ts logs a warning when RETURNING id returns zero rows.
    expect(result).toEqual({ runId: 'run-1', status: 'succeeded' })
    expect(step.reportComplete).toHaveBeenCalledWith({
      runId: 'run-1',
      status: 'succeeded',
    })
  })

  it('records an automation write-back failure before reporting complete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const recording = deferred()
    const workflow = Object.create(RunWorkflow.prototype) as {
      agent: Record<string, ReturnType<typeof vi.fn>> & {
        recordBrainWriteBackFailure: ReturnType<typeof vi.fn>
      }
      run: (
        event: { payload: { kind: 'automation'; runId: string } },
        step: unknown,
      ) => Promise<{ runId: string; status: string }>
    }
    workflow.agent = {
      executeAutomationRunTurn: vi.fn(async () => ({
        kind: 'submitted',
        submissionId: 'submission-0',
        submissionStatus: 'completed',
      })),
      completeAutomationRunTurn: vi.fn(async () => ({
        status: 'completed',
        brainWriteBack: { originGeneration: 0 },
      })),
      submitBrainWriteBack: vi.fn(async ({ attempt }: { attempt: number }) => ({
        kind: 'submitted',
        submissionId: `brain-write-back:automation:automation-run-1:${attempt}`,
        status: 'running',
      })),
      readBrainWriteBackStatus: vi.fn(async () => ({ status: 'completed' })),
      finishBrainWriteBack: finishing({ status: 'failed', ok: false }),
      recordBrainWriteBackFailure: vi.fn(() => recording.promise),
    }
    const step = {
      do: vi.fn(
        async (
          _name: string,
          _config: unknown,
          callback: () => Promise<unknown>,
        ) => await callback(),
      ),
      waitForEvent: vi.fn(async (name: string) => ({
        payload: {},
        type: name,
      })),
      reportComplete: vi.fn(async () => undefined),
    }

    const running = workflow.run(automationEvent, step)
    await vi.waitFor(() =>
      expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledTimes(
        1,
      ),
    )
    expect(step.reportComplete).not.toHaveBeenCalled()
    recording.resolve()
    const result = await running

    expect(result).toEqual({ runId: 'automation-run-1', status: 'completed' })
    expect(workflow.agent.recordBrainWriteBackFailure).toHaveBeenCalledWith({
      params: automationEvent.payload,
      attempts: 3,
      reason: 'failed',
    })
    expect(
      firstCallOrder(workflow.agent.recordBrainWriteBackFailure),
    ).toBeLessThan(firstCallOrder(step.reportComplete))
  })
})
