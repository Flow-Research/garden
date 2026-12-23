import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import { z } from 'zod'
import {
  evalConfigurationSchema,
  trialIdentitySchema,
  trialReportSchema,
  type EvalConfiguration,
  type IssueRunStatus,
  type TaskDefinition,
  type TrialIdentity,
  type TrialReport,
} from '../index.ts'
import { createIssueRunEvidence } from '../evidence/issue-run.ts'
import {
  crashNotTriggeredError,
  gradeIssueRunStatus,
  issueRunStarted,
  prepareIssueRunTask,
  type PreparedIssueRunTask,
} from '../graders/issue-run-status.ts'
import { GardenEvalError } from './errors.ts'
import {
  createGardenApiClient,
  type GardenIssueRunResponse,
} from './garden-api.ts'

/**
 * How long the runner may spend stopping a run it gave up on. An unconfirmed
 * stop skips every later trial, so this is longer than one poll interval. It
 * must fit in `STEP_MARGIN_MS`, which `nightlyBudgetSchema` checks. The runner
 * returns as soon as Garden confirms the stop.
 */
export const ISSUE_RUN_CLEANUP_MS = 20_000

/** Node timers cannot wait longer than a signed 32-bit number of milliseconds. */
const cleanupMsSchema = z.number().int().positive().max(2_147_483_647)

export type IssueRunRunnerConfig = EvalConfiguration & {
  sessionCookie: string
  fetch?: typeof fetch
  signal?: AbortSignal
  cleanupMs?: number
}

/**
 * A graded trial. `cleanupUnconfirmed` is separate from the verdict because a
 * run that Garden never ends is a valid failure that can also still be live.
 */
export type IssueRunTaskResult = {
  report: TrialReport
  cleanupUnconfirmed: boolean
}

/**
 * Allocates evaluation and isolation IDs before the runner creates Garden
 * records. Before this helper, fixture failures had no stable trial identity.
 * Reference: `trialIdentitySchema` in `../index.ts`.
 */
export function createTrialIdentity(input: {
  taskId: string
  taskVersion: number
  repetition?: number
  seed?: number
}): TrialIdentity {
  return trialIdentitySchema.parse({
    evaluationId: randomUUID(),
    isolationId: randomUUID(),
    trialId: randomUUID(),
    taskId: input.taskId,
    taskVersion: input.taskVersion,
    repetition: input.repetition ?? 0,
    seed: input.seed ?? 0,
    allocatedAt: new Date().toISOString(),
  })
}

type IssueRunTarget = {
  api: ReturnType<typeof createGardenApiClient>
  issueId: string
  runId: string
  workspaceId: string
  agentId: string
  deadlineAt: number
  /** Receives every verified read, including the reads during cleanup. */
  onRead?: (run: GardenIssueRunResponse['run']) => void
}

/** Reads one run and refuses a run from another issue, workspace or agent. */
async function readIssueRun(
  input: IssueRunTarget,
): Promise<Result<GardenIssueRunResponse, GardenEvalError>> {
  const result = await input.api.getIssueRun({
    issueId: input.issueId,
    runId: input.runId,
    deadlineAt: input.deadlineAt,
  })
  return result
    .andThen((observed) =>
      observed.run.id === input.runId &&
      observed.run.issue_id === input.issueId &&
      observed.run.workspace_id === input.workspaceId &&
      observed.run.agent_id === input.agentId
        ? Result.ok(observed)
        : Result.err(
            new GardenEvalError({
              stage: 'evidence_collection',
              code: 'identity_mismatch',
              message:
                'Garden returned a run from a different issue, workspace or agent.',
              invalidReason: 'required_evidence_unavailable',
              issueId: input.issueId,
              runId: input.runId,
            }),
          ),
    )
    .tap(({ run }) => input.onRead?.(run))
}

/**
 * Polls Garden until the run reaches a terminal status or the configured eval
 * deadline. Before this runner, evals had no observation loop for the durable
 * issue-run lifecycle. References: `GET /api/runs/$id` and
 * `issueRunStatusSchema`.
 */
async function waitForIssueRun(
  input: IssueRunTarget & { pollIntervalMs: number },
): Promise<Result<GardenIssueRunResponse, GardenEvalError>> {
  const deadlineReached = (status: IssueRunStatus) =>
    new GardenEvalError({
      stage: 'evidence_collection',
      code: 'deadline_reached',
      message: `The issue run did not reach a terminal state before the eval deadline; its last status was ${status}.`,
      invalidReason: 'required_evidence_unavailable',
      issueId: input.issueId,
      runId: input.runId,
      runStatus: status,
    })

  return Result.gen(async function* () {
    let observed = yield* Result.await(readIssueRun(input))

    while (
      !isTerminalRunStatus(observed.run.status) &&
      Date.now() < input.deadlineAt
    ) {
      const delayMs = Math.min(
        input.pollIntervalMs,
        input.deadlineAt - Date.now(),
      )
      await sleep(delayMs)
      if (Date.now() >= input.deadlineAt) break

      // A poll still in flight at the deadline fails without a status, so the
      // error carries the status from the last verified poll.
      const lastStatus = observed.run.status
      observed = yield* Result.await(
        readIssueRun(input).then((result) =>
          result.mapError((error) =>
            error.code === 'deadline_reached'
              ? deadlineReached(lastStatus)
              : error,
          ),
        ),
      )
    }

    if (!isTerminalRunStatus(observed.run.status)) {
      return Result.err(deadlineReached(observed.run.status))
    }

    return Result.ok(observed)
  })
}

/**
 * Returns whether Garden has stored a terminal issue-run status. The explicit
 * cases match Garden's current run-status contract in `issue-values.ts`.
 */
function isTerminalRunStatus(status: IssueRunStatus) {
  switch (status) {
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'blocked':
      return true
    case 'queued':
    case 'running':
    case 'waiting_for_input':
    case 'waiting_for_approval':
      return false
    default: {
      const exhaustive: never = status
      return exhaustive
    }
  }
}

type StopOutcome =
  | { confirmed: true }
  | { confirmed: false; error: GardenEvalError }

/**
 * Cancels a run the runner gave up on and waits until Garden stores a terminal
 * status. The cancel endpoint only sees live runs, so a run that ends at the
 * same time can return 404; the run itself is the proof that it stopped.
 */
async function stopIssueRun(
  input: IssueRunTarget & { pollIntervalMs: number },
): Promise<StopOutcome> {
  const startedAt = Date.now()
  const budgetMs = input.deadlineAt - startedAt
  await input.api.cancelIssueRun({
    issueId: input.issueId,
    deadlineAt: startedAt + Math.max(1, Math.floor(budgetMs / 2)),
  })
  const terminal = await waitForIssueRun({
    ...input,
    pollIntervalMs: Math.max(
      1,
      Math.min(input.pollIntervalMs, Math.floor(budgetMs / 4)),
    ),
  })
  return terminal.match<StopOutcome>({
    ok: () => ({ confirmed: true }),
    err: (error) => ({ confirmed: false, error }),
  })
}

/**
 * Runs one status task through Garden's authenticated issue API. Before this
 * function, the package only described tasks and evidence. References:
 * `POST /api/issues`, `POST /api/issues/$id/runs`, and `GET /api/runs/$id`.
 */
export async function runIssueRunTask(input: {
  task: TaskDefinition
  identity: TrialIdentity
  config: IssueRunRunnerConfig
}): Promise<Result<IssueRunTaskResult, GardenEvalError>> {
  return Result.gen(async function* () {
    const task: PreparedIssueRunTask = yield* Result.await(
      Promise.resolve(prepareIssueRunTask(input.task)),
    )

    if (
      input.identity.taskId !== input.task.taskId ||
      input.identity.taskVersion !== input.task.version
    ) {
      yield* new GardenEvalError({
        stage: 'fixture_setup',
        code: 'task_identity_mismatch',
        message: 'Trial identity does not match the task definition.',
        invalidReason: 'fixture_setup_failed',
      })
    }

    const {
      sessionCookie,
      fetch: fetchOverride,
      signal,
      cleanupMs = ISSUE_RUN_CLEANUP_MS,
      ...publicConfig
    } = input.config
    const configuration = evalConfigurationSchema.safeParse(publicConfig)
    const safeConfigurationResult =
      !configuration.success ||
      !cleanupMsSchema.safeParse(cleanupMs).success ||
      !sessionCookie ||
      /[\r\n]/.test(sessionCookie)
        ? Result.err(
            new GardenEvalError({
              stage: 'fixture_setup',
              code: 'invalid_runner_config',
              message:
                'The Garden eval target, IDs, deadline, poll interval, cleanup limit, or session cookie is invalid.',
              invalidReason: 'unsupported_environment',
            }),
          )
        : Result.ok(configuration.data)

    const safeConfiguration = yield* Result.await(
      Promise.resolve(safeConfigurationResult),
    )
    const deadlineAt = Date.now() + safeConfiguration.deadlineMs
    const api = createGardenApiClient({
      ...safeConfiguration,
      sessionCookie,
      fetch: fetchOverride?.bind(input.config),
      signal,
    })
    yield* Result.await(
      api.verifyEvalTarget({
        workspaceId: safeConfiguration.workspaceId,
        agentId: safeConfiguration.agentId,
        deadlineAt,
      }),
    )
    const issue = yield* Result.await(
      api.createIssue({
        workspaceId: safeConfiguration.workspaceId,
        agentId: safeConfiguration.agentId,
        title: `Garden eval ${input.identity.trialId}`,
        description: [
          task.definition.prompt,
          '',
          'Evaluation input:',
          JSON.stringify(task.definition.input, null, 2),
          '',
          `Task: ${task.definition.taskId} v${task.definition.version}`,
          `Trial: ${input.identity.trialId}`,
        ].join('\n'),
        deadlineAt,
      }),
    )

    if (
      issue.workspace_id !== safeConfiguration.workspaceId ||
      issue.assignee_id !== safeConfiguration.agentId
    ) {
      yield* new GardenEvalError({
        stage: 'fixture_setup',
        code: 'identity_mismatch',
        message:
          'Garden created the eval issue in a different workspace or agent.',
        invalidReason: 'fixture_setup_failed',
        issueId: issue.id,
      })
    }

    const start = yield* Result.await(
      api.startIssueRun({ issueId: issue.id, deadlineAt }),
    )
    if (start.kind !== 'started') {
      return Result.err(
        new GardenEvalError({
          stage: 'garden_execution',
          code: 'run_start_not_started',
          message: 'Garden did not start a new issue run for this trial.',
          invalidReason: 'garden_execution_failed',
          issueId: issue.id,
          cleanupUnconfirmed: start.kind === 'resumed',
        }),
      )
    }

    const reads: GardenIssueRunResponse['run'][] = []
    const target = {
      issueId: issue.id,
      runId: start.runId,
      workspaceId: safeConfiguration.workspaceId,
      agentId: safeConfiguration.agentId,
      pollIntervalMs: safeConfiguration.pollIntervalMs,
      onRead: (run: GardenIssueRunResponse['run']) => void reads.push(run),
    }
    const polled = await waitForIssueRun({ ...target, api, deadlineAt })
    let outcome = polled
    let cleanupUnconfirmed = false
    if (polled.isErr()) {
      // Cleanup has its own short deadline even if the eval step has aborted.
      const cleanup = {
        ...target,
        api: createGardenApiClient({
          ...safeConfiguration,
          sessionCookie,
          fetch: fetchOverride?.bind(input.config),
        }),
        deadlineAt: Date.now() + cleanupMs,
      }
      // A crash task grades a run that never ended. Read it again after the
      // deadline and before the cancel, so the verdict uses a current status.
      if (
        task.expectsCrash &&
        polled.error.code === 'deadline_reached' &&
        !signal?.aborted
      ) {
        const reread = await readIssueRun({
          ...cleanup,
          deadlineAt: Date.now() + Math.max(1, Math.floor(cleanupMs / 4)),
        })
        outcome = reread.mapError(
          (error) =>
            new GardenEvalError({
              stage: error.stage,
              code: error.code,
              message: `${error.message} The run could not be read after the eval deadline.`,
              invalidReason: error.invalidReason,
              issueId: issue.id,
              runId: start.runId,
              runStatus: polled.error.runStatus,
              cause: error.cause,
            }),
        )
      }
      const beforeCancel = reads.at(-1)
      let lastStatus: IssueRunStatus | undefined
      if (!beforeCancel || !isTerminalRunStatus(beforeCancel.status)) {
        const stopped = await stopIssueRun(cleanup)
        if (!stopped.confirmed) {
          cleanupUnconfirmed = true
          lastStatus = stopped.error.runStatus
          // The earlier reads cannot be trusted once the run ID returns
          // another run's identity.
          if (stopped.error.code === 'identity_mismatch') {
            outcome = Result.err(stopped.error)
          }
        }
      }
      // The run can start while the cancel is in flight. The status before the
      // cancel still decides the verdict for a run that never started.
      const latest = reads.at(-1)
      if (task.expectsCrash && latest && issueRunStarted(latest)) {
        outcome = Result.err(
          crashNotTriggeredError({ issueId: issue.id, run: latest }),
        )
      }
      // Checked after cleanup, which ignores the caller's signal and can outlast
      // an abort.
      if (signal?.aborted && outcome.isOk()) {
        outcome = Result.err(
          new GardenEvalError({
            stage: 'evidence_collection',
            code: 'step_aborted',
            message:
              'The eval step was aborted before the issue run was graded.',
            invalidReason: 'required_evidence_unavailable',
            issueId: issue.id,
            runId: start.runId,
            runStatus: polled.error.runStatus,
          }),
        )
      }
      if (cleanupUnconfirmed) {
        outcome = outcome.mapError(
          (error) =>
            new GardenEvalError({
              stage: error.stage,
              code: error.code,
              message:
                error.message +
                (lastStatus
                  ? ` Garden did not confirm the issue run had stopped; its last status after cancel was ${lastStatus}.`
                  : ' Garden did not confirm the issue run had stopped.'),
              cleanupUnconfirmed: true,
              invalidReason: error.invalidReason,
              issueId: issue.id,
              runId: start.runId,
              runStatus: lastStatus ?? error.runStatus,
              cause: error.cause,
            }),
        )
      }
    }
    const observed = yield* outcome
    const finishedAt = observed.run.finished_at
    const evidence = createIssueRunEvidence({
      identity: input.identity,
      requiredSources: ['issue_run'],
      run: observed.run,
    })
    const report = yield* Result.await(
      Promise.resolve(
        gradeIssueRunStatus({
          task,
          identity: input.identity,
          configuration: safeConfiguration,
          issueId: issue.id,
          run: observed.run,
          evidence,
          // A reply that only arrived late is not a run that ended late.
          endedAfterDeadline:
            polled.isErr() &&
            finishedAt !== null &&
            Date.parse(finishedAt) > deadlineAt,
        }),
      ),
    )

    return Result.ok({ report, cleanupUnconfirmed })
  })
}

/**
 * Turns an infrastructure or evidence error into a persisted invalid report.
 * Before this helper, the contract could describe invalid trials but the
 * runner had no conversion from typed errors. References: `trialReportSchema`
 * and `GardenEvalError`.
 */
export function createInvalidTrialReport(input: {
  identity: TrialIdentity
  configuration: EvalConfiguration
  error: GardenEvalError
}): TrialReport {
  return trialReportSchema.parse({
    reportId: randomUUID(),
    trial: input.identity,
    configuration: input.configuration,
    issueId: input.error.issueId,
    runId: input.error.runId,
    recordedAt: new Date().toISOString(),
    outcome: 'invalid',
    checks: [],
    invalidReason: input.error.invalidReason,
    diagnostic: {
      stage: input.error.stage,
      code: input.error.code,
      message: input.error.message,
    },
  })
}
