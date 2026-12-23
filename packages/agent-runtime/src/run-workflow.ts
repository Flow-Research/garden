import { WorkflowEntrypoint } from 'cloudflare:workers'
import {
  AgentWorkflow,
  type AgentWorkflowEvent,
  type AgentWorkflowStep,
} from 'agents/workflows'
import { Result, TaggedError } from 'better-result'
import { disposeRpcResult } from '@garden/app-state/platform/rpc'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import { runFailure, type PublicRunFailure } from '@garden/core/runs/failure'
import { failAutomationRun } from '@garden/server/automations/run-service'
import { failIssueRun } from '@garden/server/issues/run-service'
import type { AgentDO } from './agent-do'
import { classifyRunFailure } from './run-failure-matchers'
import {
  DECIDE_ANALYSIS_OWNER_WAIT_MS,
  getDecideAnalysisFinishedEventType,
} from './decide-analysis-types'
import { waitForTurnToSettle } from './run-workflow-turn-wait'
import { isTerminalSubmissionStatus } from './runtime-utils'

/**
 * Per-run durable executor.
 *
 * One Workflow instance per issue or automation run, keyed by `runId`. The
 * Workflow drives the agent loop turn-by-turn through the originating AgentDO;
 * streaming and live UI stay in the DO, durable checkpoints live here.
 *
 * Cloudflare's `AgentWorkflow` now owns the originating-agent binding/name
 * injection, workflow tracking callbacks, and typed `this.agent` RPC. Garden
 * keeps only the product ledger state machine (`issue_run`/`automation_run`)
 * and the turn/wait loop. References: Cloudflare Agents Run Workflows docs,
 * installed `agents/dist/workflows.js`, and docs/concepts/architecture/run-engine.md.
 */
export type RunWorkflowParams =
  | {
      kind: 'issue'
      runId: string
      issueId: string
    }
  | {
      kind: 'automation'
      runId: string
    }

export type RunWorkflowBinding = Workflow<RunWorkflowParams>

export class RunWorkflowCreateError extends TaggedError(
  'RunWorkflowCreateError',
)<{
  code: 'workflow_unavailable' | 'create_failed'
  message: string
  cause?: unknown
}>() {}

export type RunWorkflowEnv = Cloudflare.Env & {
  AgentDO: DurableObjectNamespace<AgentDO>
  HYPERDRIVE: Hyperdrive
}

const TERMINAL_RUN_STATUSES = new Set([
  'succeeded',
  'completed',
  'failed',
  'cancelled',
  'blocked',
  'skipped',
])
const AWAITING_RUN_STATUSES = new Set([
  'waiting_for_input',
  'waiting_for_approval',
])

const TURN_RETRIES = {
  limit: 3,
  delay: '5 seconds' as const,
  backoff: 'exponential' as const,
}
const MAX_TURNS = 200
/**
 * Write-back attempts per run. A write-back attempt is one more agent turn,
 * so it reuses the bound a run turn's step gets.
 */
const BRAIN_WRITE_BACK_ATTEMPTS = TURN_RETRIES.limit
const workflowLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'run-workflow',
})

export type RunWorkflowTurnStartResult =
  | { kind: 'run_status'; status: string }
  | { kind: 'submitted'; submissionId: string; submissionStatus: string }

/**
 * Something outside the agent loop a settled turn left the run waiting on.
 * An automation turn that starts a Decide analysis ends at once; the run
 * stays `running` and the Workflow, not the agent, waits for the analysis.
 * `settled` is true when Decide had already finished by the time the turn
 * was completed, so there is nothing left to wait for.
 */
export type RunWorkflowWait = {
  kind: 'decide_analysis'
  decideRunId: string
  settled: boolean
}

export type RunWorkflowTurnCompletion = {
  status: string
  waitingOn?: RunWorkflowWait
  /**
   * Set when the run ended with a status whose knowledge goes to the Brain.
   * Carries the issue context generation that produced the summary; automation
   * runs use 0.
   */
  brainWriteBack?: { originGeneration: number }
}

/** How submitting a run's Brain write-back went. */
export type BrainWriteBackSubmitResult =
  | {
      kind: 'skipped'
      reason: 'no_workspace' | 'empty_summary' | 'status'
    }
  | { kind: 'submitted'; submissionId: string; status: string }

/** How a run's Brain write-back turn ended; `unsettled` never settled. */
export type BrainWriteBackFinishResult = {
  status: 'completed' | 'failed' | 'unsettled'
}

export type RunWorkflowTurnCompleteEvent = {
  failure?: PublicRunFailure
  status: string
  submissionId: string
}

export const RUN_WORKFLOW_TURN_COMPLETE_EVENT_PREFIX =
  'run-turn-complete' as const

/**
 * Builds the Workflow event type both `waitForEvent` and `sendEvent` use for a
 * turn. Cloudflare Workflows only accepts `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$` (max
 * 100 chars) for event types. Before: the type embedded the raw submission id
 * (`issue-run:<runId>:<turn>:<mode>`), so production `sendEvent` rejected it
 * and every turn waited out the status-check interval. Local miniflare skips
 * this validation, which hid the failure. After: each disallowed character is
 * mapped to `_`, so the type is valid and still unique per submission. Ref:
 * developers.cloudflare.com/workflows/build/events-and-parameters/.
 */
export function getRunWorkflowTurnCompleteEventType(submissionId: string) {
  return `${RUN_WORKFLOW_TURN_COMPLETE_EVENT_PREFIX}-${submissionId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

/** Drives one run turn by turn through its agent. `RunWorkflow` creates it. */
export class RunTurnsWorkflow extends AgentWorkflow<
  AgentDO,
  RunWorkflowParams,
  { runId: string; status: string },
  RunWorkflowEnv
> {
  override async run(
    event: AgentWorkflowEvent<RunWorkflowParams>,
    step: AgentWorkflowStep,
  ): Promise<{ runId: string; status: string }> {
    const { runId } = event.payload
    workflowLogger.info('run_workflow.started', {
      kind: event.payload.kind,
      runId,
      ...(event.payload.kind === 'issue'
        ? { issueId: event.payload.issueId }
        : {}),
    })

    let mode: 'start' | 'resume' = 'start'
    let decideRunId: string | undefined

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const started = await step.do<RunWorkflowTurnStartResult>(
        `turn-${turn}-submit`,
        { retries: TURN_RETRIES },
        async () => {
          const turnResult =
            event.payload.kind === 'automation'
              ? disposeRpcResult(
                  await this.agent.executeAutomationRunTurn({
                    runId,
                    mode,
                    turn,
                    ...(decideRunId === undefined ? {} : { decideRunId }),
                  }),
                )
              : disposeRpcResult(
                  await this.agent.executeRunTurn({
                    runId,
                    issueId: event.payload.issueId,
                    mode,
                    turn,
                  }),
                )

          return turnResult.kind === 'run_status'
            ? { kind: 'run_status', status: turnResult.status }
            : {
                kind: 'submitted',
                submissionId: turnResult.submissionId,
                submissionStatus: turnResult.submissionStatus,
              }
        },
      )

      const result: RunWorkflowTurnCompletion =
        started.kind === 'run_status'
          ? { status: started.status }
          : await this.waitForSubmittedTurnCompletion({
              event,
              runId,
              started,
              step,
              turn,
            })

      if (result.waitingOn?.kind === 'decide_analysis') {
        await this.waitForDecideAnalysis({
          runId,
          step,
          turn,
          wait: result.waitingOn,
        })
        mode = 'resume'
        decideRunId = result.waitingOn.decideRunId
        continue
      }
      decideRunId = undefined

      if (TERMINAL_RUN_STATUSES.has(result.status)) {
        workflowLogger.info('run_workflow.completed', {
          kind: event.payload.kind,
          runId,
          turn,
          status: result.status,
          ...(event.payload.kind === 'issue'
            ? { issueId: event.payload.issueId }
            : {}),
        })
        if (result.brainWriteBack)
          await this.writeBackBrain({
            params: event.payload,
            origin: result.brainWriteBack,
            step,
          })
        await step.reportComplete({ runId, status: result.status })
        return { runId, status: result.status }
      }

      // A status that is neither terminal nor awaiting means the run row is
      // still live. Before, the Workflow completed here with `running` and
      // stranded the row (FLO-150); now the run is failed first, so the
      // instance never ends while its run looks in progress.
      if (!AWAITING_RUN_STATUSES.has(result.status)) {
        workflowLogger.error('run_workflow.ended_with_live_run', {
          kind: event.payload.kind,
          runId,
          turn,
          status: result.status,
          ...(event.payload.kind === 'issue'
            ? { issueId: event.payload.issueId }
            : {}),
        })
        const failed = await step.do<{ status: string }>(
          `turn-${turn}-live-run-failed`,
          { retries: TURN_RETRIES },
          async () => {
            const failure = runFailure('workflow_ended_with_live_run')
            return event.payload.kind === 'automation'
              ? disposeRpcResult(
                  await this.agent.failAutomationRunTurn({ runId, failure }),
                )
              : disposeRpcResult(
                  await this.agent.failRunTurn({
                    runId,
                    issueId: event.payload.issueId,
                    failure,
                  }),
                )
          },
        )
        await step.reportComplete({ runId, status: failed.status })
        return { runId, status: failed.status }
      }

      const resumed = await step
        .waitForEvent<{ kind: 'resume' | 'cancel' }>(`resume-${turn}`, {
          type: RUN_WORKFLOW_CONTROL_EVENT_TYPE,
        })
        .catch(() => null)

      if (!resumed || resumed.payload.kind === 'cancel') {
        await step.do(
          `cancel-${turn}`,
          { retries: { limit: 2, delay: '2 seconds', backoff: 'constant' } },
          async () => {
            if (event.payload.kind === 'automation') {
              return await this.agent.cancelAutomationRun({ runId })
            }
            return await this.agent.cancelIssueRun({
              runId,
              issueId: event.payload.issueId,
            })
          },
        )
        workflowLogger.warn('run_workflow.cancelled', {
          kind: event.payload.kind,
          runId,
          turn,
          ...(event.payload.kind === 'issue'
            ? { issueId: event.payload.issueId }
            : {}),
        })
        await step.reportComplete({ runId, status: 'cancelled' })
        return { runId, status: 'cancelled' }
      }

      mode = 'resume'
    }

    workflowLogger.warn('run_workflow.max_turns_exceeded', {
      kind: event.payload.kind,
      runId,
      ...(event.payload.kind === 'issue'
        ? { issueId: event.payload.issueId }
        : {}),
    })
    await step.reportComplete({ runId, status: 'max_turns_exceeded' })
    return { runId, status: 'max_turns_exceeded' }
  }

  /**
   * Files a finished run's knowledge to the Brain before the Workflow reports
   * the run complete. Each attempt submits a fresh write-back turn and waits
   * for it the way a run turn is waited for. A failed turn starts the next
   * attempt; a turn that never settled ends the write-back, because releasing
   * its facet is not proven to stop it and a second turn could run beside it.
   * The run's ledger row is already terminal, so a write-back that fails is
   * logged and does not change the run's status.
   */
  private async writeBackBrain(input: {
    params: RunWorkflowParams
    origin: { originGeneration: number }
    step: AgentWorkflowStep
  }) {
    const logFields = {
      kind: input.params.kind,
      runId: input.params.runId,
      ...(input.params.kind === 'issue'
        ? { issueId: input.params.issueId }
        : {}),
    }
    for (let attempt = 1; attempt <= BRAIN_WRITE_BACK_ATTEMPTS; attempt++) {
      const outcome = await Result.tryPromise(() =>
        this.writeBackBrainAttempt({ ...input, attempt }),
      )
      const retry = outcome.match({
        ok: (result) => {
          if ('kind' in result) {
            workflowLogger.info('run_workflow.brain_write_back_skipped', {
              ...logFields,
              attempt,
              reason: result.reason,
            })
            return false
          }
          if (result.status === 'completed') {
            workflowLogger.info('run_workflow.brain_write_back', {
              ...logFields,
              attempt,
            })
            return false
          }
          if (
            result.status === 'failed' &&
            attempt < BRAIN_WRITE_BACK_ATTEMPTS
          ) {
            workflowLogger.warn('run_workflow.brain_write_back_retrying', {
              ...logFields,
              attempt,
            })
            return true
          }
          workflowLogger.error('run_workflow.brain_write_back_failed', {
            ...logFields,
            attempts: attempt,
            status: result.status,
          })
          return false
        },
        err: (failure) => {
          workflowLogger.error('run_workflow.brain_write_back_failed', {
            ...logFields,
            attempts: attempt,
            message: failure.message,
          })
          return false
        },
      })
      if (!retry) return
    }
  }

  /**
   * One write-back attempt: submit, wait, finish. Step names are fixed per
   * attempt so replay returns cached results; attempt 1 keeps the names runs
   * used before attempts existed, so those instances replay onto them.
   */
  private async writeBackBrainAttempt(input: {
    params: RunWorkflowParams
    origin: { originGeneration: number }
    step: AgentWorkflowStep
    attempt: number
  }): Promise<
    | Extract<BrainWriteBackSubmitResult, { kind: 'skipped' }>
    | BrainWriteBackFinishResult
  > {
    const stepName = (base: string) =>
      input.attempt === 1 ? base : `${base}-${input.attempt}`
    const submitted = await input.step.do<BrainWriteBackSubmitResult>(
      stepName('brain-write-back-submit'),
      { retries: TURN_RETRIES },
      async () =>
        disposeRpcResult(
          await this.agent.submitBrainWriteBack({
            params: input.params,
            originGeneration: input.origin.originGeneration,
            attempt: input.attempt,
          }),
        ),
    )
    if (submitted.kind === 'skipped') return submitted
    const { submissionId } = submitted
    if (!isTerminalSubmissionStatus(submitted.status))
      await waitForTurnToSettle({
        step: input.step,
        name: stepName('brain-write-back'),
        eventType: getRunWorkflowTurnCompleteEventType(submissionId),
        retries: TURN_RETRIES,
        readStatus: async () =>
          disposeRpcResult(
            await this.agent.readBrainWriteBackStatus({
              params: input.params,
              submissionId,
            }),
          ),
      })
    return await input.step.do<BrainWriteBackFinishResult>(
      stepName('brain-write-back-finish'),
      { retries: TURN_RETRIES },
      async () =>
        disposeRpcResult(
          await this.agent.finishBrainWriteBack({
            params: input.params,
            submissionId,
          }),
        ),
    )
  }

  /**
   * Pauses an automation run while its Decide analysis works. Before, an
   * automation turn that called `decide_analyze` blocked on the MCP call
   * under the SDK's 60-second silence timeout. Now the turn ends as soon as
   * the analysis starts, and this wait is Workflow time, not turn time: the
   * Decide Workflow sends `decide-analysis-finished:<decideRunId>` to this
   * instance when the analysis is terminal, and cancelling the automation
   * run sends it too. It is the same `waitForEvent` bridge the turn-complete
   * wait uses, with no DO-local timer. The bound is
   * `DECIDE_ANALYSIS_OWNER_WAIT_MS`; a wait that times out still resumes the
   * agent, which reads the Decide run itself and reports that Garden stopped
   * waiting. References: workers-types `WorkflowStep.waitForEvent`
   * (`timeout` accepts milliseconds) and docs/proposals/decide-automations.md.
   */
  private async waitForDecideAnalysis(input: {
    runId: string
    step: AgentWorkflowStep
    turn: number
    wait: RunWorkflowWait
  }) {
    if (input.wait.settled) return
    const received = await input.step
      .waitForEvent(`turn-${input.turn}-decide-analysis`, {
        type: getDecideAnalysisFinishedEventType(input.wait.decideRunId),
        timeout: DECIDE_ANALYSIS_OWNER_WAIT_MS,
      })
      .then(
        () => true,
        () => false,
      )
    if (!received) {
      workflowLogger.warn('run_workflow.decide_analysis_wait_timed_out', {
        kind: 'automation',
        runId: input.runId,
        turn: input.turn,
        decideRunId: input.wait.decideRunId,
      })
    }
  }

  /**
   * Bridges Think's durable submission ledger into Workflow durability without
   * DO-local timers. The Workflow submits exactly once via `step.do`, then waits
   * on the SDK Workflow event emitted by `Think.onSubmissionStatus`; replayed
   * Workflow steps skip the wait when `submitMessages()` reports an already
   * terminal submission. This replaces the former in-memory waiter/timeout path
   * that could fail long-running turns even though the SDK could keep working.
   * When the event is lost, `waitForTurnToSettle` reconciles from Think's
   * submission state, and a turn that never settles fails the run.
   */
  private async waitForSubmittedTurnCompletion(input: {
    event: AgentWorkflowEvent<RunWorkflowParams>
    runId: string
    started: Extract<RunWorkflowTurnStartResult, { kind: 'submitted' }>
    step: AgentWorkflowStep
    turn: number
  }): Promise<RunWorkflowTurnCompletion> {
    const { payload } = input.event
    const submissionId = input.started.submissionId
    const logFields = {
      kind: payload.kind,
      runId: input.runId,
      turn: input.turn,
      submissionId,
      ...(payload.kind === 'issue' ? { issueId: payload.issueId } : {}),
    }

    if (!isTerminalSubmissionStatus(input.started.submissionStatus)) {
      const outcome = await waitForTurnToSettle({
        step: input.step,
        name: `turn-${input.turn}`,
        eventType: getRunWorkflowTurnCompleteEventType(submissionId),
        retries: TURN_RETRIES,
        readStatus: async () =>
          payload.kind === 'automation'
            ? disposeRpcResult(
                await this.agent.readAutomationRunTurnStatus({
                  runId: input.runId,
                  submissionId,
                }),
              )
            : disposeRpcResult(
                await this.agent.readRunTurnStatus({
                  runId: input.runId,
                  issueId: payload.issueId,
                  submissionId,
                }),
              ),
      })

      if (outcome === 'reconciled') {
        workflowLogger.warn('run_workflow.turn_event_missed', logFields)
      }
      if (outcome === 'timed_out') {
        workflowLogger.error('run_workflow.turn_timed_out', logFields)
        return await input.step.do<{ status: string }>(
          `turn-${input.turn}-timed-out`,
          { retries: TURN_RETRIES },
          async () => {
            const failure = runFailure('turn_timed_out')
            const failed =
              payload.kind === 'automation'
                ? disposeRpcResult(
                    await this.agent.failAutomationRunTurn({
                      runId: input.runId,
                      failure,
                    }),
                  )
                : disposeRpcResult(
                    await this.agent.failRunTurn({
                      runId: input.runId,
                      issueId: payload.issueId,
                      failure,
                    }),
                  )
            return { status: failed.status }
          },
        )
      }
    }

    return await input.step.do<RunWorkflowTurnCompletion>(
      `turn-${input.turn}-complete-status`,
      { retries: TURN_RETRIES },
      async () => {
        const completion: RunWorkflowTurnCompletion =
          input.event.payload.kind === 'automation'
            ? disposeRpcResult(
                await this.agent.completeAutomationRunTurn({
                  runId: input.runId,
                  submissionId: input.started.submissionId,
                }),
              )
            : disposeRpcResult(
                await this.agent.completeRunTurn({
                  runId: input.runId,
                  issueId: input.event.payload.issueId,
                  submissionId: input.started.submissionId,
                }),
              )
        return {
          status: completion.status,
          ...(completion.waitingOn === undefined
            ? {}
            : { waitingOn: completion.waitingOn }),
          ...(completion.brainWriteBack === undefined
            ? {}
            : { brainWriteBack: completion.brainWriteBack }),
        }
      },
    )
  }
}

export type RunWorkflowControlEvent = { kind: 'resume' | 'cancel' }
export const RUN_WORKFLOW_CONTROL_EVENT_TYPE = 'run-control' as const

/**
 * The Workflow that Cloudflare starts for each run. It closes a run that
 * crashes. `AgentWorkflow` contacts the agent before its own `run` body, and
 * again on every replay, so only a caller outside it sees that call fail.
 */
export class RunWorkflow extends WorkflowEntrypoint<
  RunWorkflowEnv,
  RunWorkflowParams
> {
  override async run(
    event: AgentWorkflowEvent<RunWorkflowParams>,
    step: AgentWorkflowStep,
  ): Promise<{ runId: string; status: string }> {
    const outcome = await Result.tryPromise({
      try: () => new RunTurnsWorkflow(this.ctx, this.env).run(event, step),
      catch: (cause) => cause,
    })
    if (outcome.isOk()) return outcome.value
    await this.closeCrashedRun({
      params: event.payload,
      error: outcome.error,
      step,
    })
    // The original error keeps the instance Errored, so the crash stays visible.
    throw outcome.error
  }

  /**
   * Fails a run whose Workflow is about to end as errored. It must not call the
   * agent, because that Durable Object may be what crashed. The write stays
   * inside `step.do`, so an engine that is itself shutting down cannot fail a
   * run that will replay.
   */
  private async closeCrashedRun(input: {
    params: RunWorkflowParams
    error: unknown
    step: AgentWorkflowStep
  }) {
    const { params } = input
    const failure = classifyRunFailure({ error: input.error })
    const logFields = {
      kind: params.kind,
      runId: params.runId,
      ...(params.kind === 'issue' ? { issueId: params.issueId } : {}),
    }
    workflowLogger.error('run_workflow.crashed', {
      ...logFields,
      cause: failure.cause,
      ...errorFields(input.error),
    })
    const failRun = params.kind === 'issue' ? failIssueRun : failAutomationRun
    const closed = await Result.tryPromise({
      try: () =>
        input.step.do('run-failed', { retries: TURN_RETRIES }, async () => {
          const result = await failRun(this.env, {
            runId: params.runId,
            failure,
          })
          if (result.isErr()) throw result.error
          return result.value
        }),
      catch: (cause) => cause,
    })
    if (closed.isErr())
      workflowLogger.error('run_workflow.crash_close_failed', {
        ...logFields,
        ...errorFields(closed.error),
      })
  }
}
