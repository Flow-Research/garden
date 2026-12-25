import { isDeepStrictEqual } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import {
  duplicateStartEvidenceSchema,
  evalConfigurationSchema,
  type DuplicateStartTrialReport,
  type TaskDefinition,
  type TrialIdentity,
} from '../index.ts'
import { duplicateStartTask } from '../examples/duplicate-start-task.ts'
import { gradeDuplicateStart } from '../graders/duplicate-start.ts'
import { GardenEvalError } from './errors.ts'
import { createGardenApiClient, type GardenIssueRun } from './garden-api.ts'
import { isTerminalRunStatus, type IssueRunRunnerConfig } from './issue-run.ts'

/**
 * `cleanupUnconfirmed` is separate from the verdict: the start answers can be
 * graded even when Garden never ends the run they created.
 */
export type DuplicateStartTaskResult = {
  report: DuplicateStartTrialReport
  cleanupUnconfirmed: boolean
}

// Give each of two live runs the same stop budget used for one issue run.
export const DUPLICATE_START_CLEANUP_MS = 2 * 20_000

type RunListTarget = {
  api: ReturnType<typeof createGardenApiClient>
  issueId: string
  workspaceId: string
  agentId: string
  deadlineAt: number
  pollIntervalMs: number
}

/** Reads every run of the issue and refuses a run from another one. */
async function readRuns(
  input: RunListTarget,
): Promise<Result<GardenIssueRun[], GardenEvalError>> {
  const listed = await input.api.listIssueRuns(input)
  return listed.andThen((runs) =>
    runs.every(
      (run) =>
        run.issue_id === input.issueId &&
        run.workspace_id === input.workspaceId &&
        run.agent_id === input.agentId,
    )
      ? Result.ok(runs)
      : Result.err(
          new GardenEvalError({
            stage: 'evidence_collection',
            code: 'identity_mismatch',
            message:
              'Garden returned a run from a different issue, workspace or agent.',
            invalidReason: 'required_evidence_unavailable',
            issueId: input.issueId,
          }),
        ),
  )
}

/**
 * Polls until every run of the issue ends or the deadline passes, and returns
 * the last verified list either way. Polling the list instead of one run also
 * catches a duplicate that Garden did not report to either request.
 */
async function waitForRuns(
  input: RunListTarget,
): Promise<
  Result<{ runs: GardenIssueRun[]; allEnded: boolean }, GardenEvalError>
> {
  let latest = await readRuns(input)
  while (latest.isOk()) {
    const runs = latest.value
    if (runs.every((run) => isTerminalRunStatus(run.status)))
      return Result.ok({ runs, allEnded: true })
    const remainingMs = input.deadlineAt - Date.now()
    if (remainingMs <= 0) return Result.ok({ runs, allEnded: false })
    await sleep(Math.min(input.pollIntervalMs, remainingMs))
    const next = await readRuns(input)
    if (next.isErr() && next.error.code === 'deadline_reached')
      return Result.ok({ runs, allEnded: false })
    latest = next
  }
  return Result.err(latest.error)
}

/**
 * Cancels until every run has ended. The cancel route stops one live run per
 * request, so a duplicate needs a second request. A cancel can return 404 when
 * the run ends at the same time, so only the run list confirms the stop.
 */
async function stopRuns(input: RunListTarget): Promise<boolean> {
  while (Date.now() < input.deadlineAt) {
    const remainingMs = input.deadlineAt - Date.now()
    await input.api.cancelIssueRun({
      issueId: input.issueId,
      deadlineAt: Date.now() + Math.max(1, Math.floor(remainingMs / 2)),
    })
    const observed = await readRuns(input)
    if (
      observed.isOk() &&
      observed.value.every((run) => isTerminalRunStatus(run.status))
    )
      return true
    await sleep(input.pollIntervalMs)
  }
  return false
}

/**
 * Sends two start requests for one new issue together, then grades both
 * answers and the runs Garden stored. References: `POST` and `GET`
 * `/api/issues/$id/runs`, and `startIssueRun` in
 * `packages/server/src/issues/run-service.ts`.
 */
export async function runDuplicateStartTask(input: {
  task: TaskDefinition
  identity: TrialIdentity
  config: IssueRunRunnerConfig & { cleanupMs?: number }
}): Promise<Result<DuplicateStartTaskResult, GardenEvalError>> {
  const {
    sessionCookie,
    fetch: fetchOverride,
    signal,
    cleanupMs = DUPLICATE_START_CLEANUP_MS,
    ...rest
  } = input.config
  const parsed = evalConfigurationSchema.safeParse(rest)
  if (
    !parsed.success ||
    !evalConfigurationSchema.shape.deadlineMs.safeParse(cleanupMs).success ||
    input.task.taskId !== duplicateStartTask.taskId ||
    input.task.version !== duplicateStartTask.version ||
    !isDeepStrictEqual(
      input.task.successCriteria,
      duplicateStartTask.successCriteria,
    ) ||
    !sessionCookie ||
    /[\r\n]/.test(sessionCookie) ||
    input.identity.taskId !== input.task.taskId ||
    input.identity.taskVersion !== input.task.version
  ) {
    return Result.err(
      new GardenEvalError({
        stage: 'fixture_setup',
        code: 'invalid_runner_config',
        message:
          'The Garden eval target, task identity, or session cookie is invalid.',
        invalidReason: 'unsupported_environment',
      }),
    )
  }
  const configuration = parsed.data
  const { workspaceId, agentId } = configuration
  const deadlineAt = Date.now() + configuration.deadlineMs
  const clientConfig = {
    baseUrl: configuration.baseUrl,
    sessionCookie,
    fetch: fetchOverride?.bind(input.config),
  }
  const api = createGardenApiClient({ ...clientConfig, signal })

  return Result.gen(async function* () {
    yield* Result.await(
      api.verifyEvalTarget({ workspaceId, agentId, deadlineAt }),
    )
    const issue = yield* Result.await(
      api.createIssue({
        workspaceId,
        agentId,
        title: `Garden eval ${input.identity.trialId}`,
        description: [
          input.task.prompt,
          '',
          `Task: ${input.task.taskId} v${input.task.version}`,
          `Trial: ${input.identity.trialId}`,
        ].join('\n'),
        deadlineAt,
      }),
    )
    if (issue.workspace_id !== workspaceId || issue.assignee_id !== agentId) {
      return Result.err(
        new GardenEvalError({
          stage: 'fixture_setup',
          code: 'identity_mismatch',
          message:
            'Garden created the eval issue in a different workspace or agent.',
          invalidReason: 'fixture_setup_failed',
          issueId: issue.id,
        }),
      )
    }

    const target = {
      issueId: issue.id,
      workspaceId,
      agentId,
      pollIntervalMs: configuration.pollIntervalMs,
    }
    const [first, second] = await Promise.all([
      api.startIssueRun({ issueId: issue.id, deadlineAt }),
      api.startIssueRun({ issueId: issue.id, deadlineAt }),
    ])
    const answers = first.andThen((a) => second.map((b) => [a, b]))
    // With an unknown answer there is nothing to grade, so stop at once.
    const observed = answers.isOk()
      ? await waitForRuns({ ...target, api, deadlineAt })
      : Result.err(answers.error)

    // Cleanup has its own short deadline even if the eval step has aborted.
    const stopped =
      observed.isOk() && observed.value.allEnded
        ? true
        : await stopRuns({
            ...target,
            api: createGardenApiClient(clientConfig),
            deadlineAt: Date.now() + cleanupMs,
            pollIntervalMs: Math.max(
              1,
              Math.min(configuration.pollIntervalMs, Math.floor(cleanupMs / 4)),
            ),
          })
    // A request with an unknown result can still create a run after the list
    // was read, so no list can confirm that nothing is live.
    const cleanupUnconfirmed =
      !stopped ||
      [first, second].some(
        (start) => start.isErr() && start.error.cleanupUnconfirmed === true,
      )

    const graded = answers.andThen((starts) =>
      observed.andThen(({ runs }) =>
        gradeDuplicateStart({
          identity: input.identity,
          configuration,
          evidence: duplicateStartEvidenceSchema.parse({
            trialId: input.identity.trialId,
            isolationId: input.identity.isolationId,
            issueId: issue.id,
            starts,
            runs: runs.map((run) => ({
              id: run.id,
              status: run.status,
              createdAt: run.created_at,
              finishedAt: run.finished_at,
            })),
          }),
        }),
      ),
    )
    return graded
      .map((report) => ({ report, cleanupUnconfirmed }))
      .mapError(
        (error) =>
          new GardenEvalError({
            stage: error.stage,
            code: error.code,
            message: cleanupUnconfirmed
              ? `${error.message} Garden did not confirm that every run had stopped.`
              : error.message,
            invalidReason: error.invalidReason,
            issueId: issue.id,
            cleanupUnconfirmed,
            cause: error.cause,
          }),
      )
  })
}
