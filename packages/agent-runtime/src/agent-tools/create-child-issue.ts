import { Result, type Result as ResultValue } from 'better-result'
import { tool } from 'ai'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import * as schema from '@garden/db/schema'
import { createIssue as createIssueService } from '@garden/server/issues/server'
import { startIssueRun } from '@garden/server/issues/run-service'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import {
  appendIssueRunEvent,
  dbError,
  getIssueRunDb,
  IssueRunToolError,
  requireRunState,
  toolErrorResult,
  toolOkResult,
  type IssueRunDb,
  type IssueRunToolContext,
  type IssueRunToolState,
} from './issue-run-tool-context'

const MAX_CHILD_DEPTH = 5
const SOFT_WARN_DEPTH = 3

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'create-child-issue',
})

export const createChildIssueInputSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().min(1).max(50_000),
    assignee_agent_id: z.string().uuid().optional(),
  })
  .strict()

async function loadIssueDepth(args: {
  db: IssueRunDb
  issueId: string
}): Promise<ResultValue<number, IssueRunToolError>> {
  const result = await Result.tryPromise({
    try: async () => {
      let depth = 0
      let nextIssueId: string | null = args.issueId
      while (nextIssueId && depth <= MAX_CHILD_DEPTH) {
        const [issue] = await args.db
          .select({ parentId: schema.issue.parentId })
          .from(schema.issue)
          .where(eq(schema.issue.id, nextIssueId))
          .limit(1)
        nextIssueId = issue?.parentId ?? null
        if (nextIssueId) depth += 1
      }
      return depth
    },
    catch: (cause) => dbError('load issue depth', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  return Result.ok(result.value)
}

/**
 * Finds the Team the child must join and checks its assignee before anything
 * is saved. A child holds work taken from its parent, so it stays on the
 * parent's Team: an issue without a Team is visible to the whole workspace.
 * `createIssue` then applies that Team's own create and assignment rules.
 */
async function loadChildPlacement(args: {
  db: IssueRunDb
  run: IssueRunToolState
  assigneeAgentId: string | undefined
}): Promise<ResultValue<{ teamId: string | null }, IssueRunToolError>> {
  const { db, run, assigneeAgentId } = args
  return Result.gen(async function* () {
    const { parent, assignee } = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const [parent] = await db
            .select({ teamId: schema.issue.teamId })
            .from(schema.issue)
            .where(
              and(
                eq(schema.issue.id, run.issueId),
                eq(schema.issue.workspaceId, run.workspaceId),
              ),
            )
          if (!assigneeAgentId) return { parent, assignee: undefined }
          const [assignee] = await db
            .select({ id: schema.agent.id })
            .from(schema.agent)
            .where(
              and(
                eq(schema.agent.id, assigneeAgentId),
                eq(schema.agent.workspaceId, run.workspaceId),
                eq(schema.agent.status, 'active'),
              ),
            )
          return { parent, assignee }
        },
        catch: (cause) => dbError('load child issue placement', cause),
      }),
    )
    if (!parent) {
      return Result.err(
        new IssueRunToolError({
          code: 'not_found',
          message: 'Parent issue was not found.',
        }),
      )
    }
    if (assigneeAgentId && !assignee) {
      return Result.err(
        new IssueRunToolError({
          code: 'not_found',
          message:
            'Assignee agent was not found in this workspace or is not active.',
        }),
      )
    }
    return Result.ok({ teamId: parent.teamId })
  })
}

/**
 * Ends the turn unless the tool surely saved nothing. A refusal, or a database
 * failure while this tool reads the parent and assignee, leaves the run
 * unresolved, so the model must get to read the reason and choose another step.
 * Any database failure inside `createIssue` ends the turn: its error does not
 * say whether the insert was committed.
 */
export function childIssueMayExist({
  steps,
}: {
  steps: { toolResults: { toolName: string; output: unknown }[] }[]
}) {
  return (
    steps
      .at(-1)
      ?.toolResults.some(
        ({ toolName, output }) =>
          toolName === 'create_child_issue' && !savedNothing(output),
      ) ?? false
  )
}

function savedNothing(output: unknown) {
  return (
    typeof output === 'object' &&
    output !== null &&
    'ok' in output &&
    output.ok === false &&
    !('child_may_exist' in output && output.child_may_exist === true)
  )
}

export function createCreateChildIssueTool(context: IssueRunToolContext) {
  return tool({
    description:
      'Create a child issue for work that needs its own owner or conversation. Optional assignee_agent_id starts that child immediately. The child joins the same Team as this issue, so an assignee must be an active agent on that Team. If the assignment is refused, create the child without assignee_agent_id. If the reason is "Team membership required", the owner of this agent is not on the Team, so no child can be created here: do not retry, and resolve the run another way.',
    inputSchema: createChildIssueInputSchema,
    execute: async (input) => {
      const runResult = requireRunState(context)
      if (runResult.isErr()) return toolErrorResult(runResult.error)
      const run = runResult.value
      if (context.hasUncertainChild()) {
        return toolErrorResult(
          new IssueRunToolError({
            code: 'invalid_state',
            message:
              'An earlier call in this run may already have created a child issue, so this run cannot create another. Resolve the run another way.',
          }),
        )
      }
      const db = getIssueRunDb(context.env.HYPERDRIVE.connectionString)

      const depthResult = await loadIssueDepth({ db, issueId: run.issueId })
      if (depthResult.isErr()) return toolErrorResult(depthResult.error)
      if (depthResult.value >= MAX_CHILD_DEPTH) {
        return toolErrorResult(
          new IssueRunToolError({
            code: 'invalid_state',
            message: `Child issue depth limit reached at depth ${depthResult.value}.`,
          }),
        )
      }

      const placementResult = await loadChildPlacement({
        db,
        run,
        assigneeAgentId: input.assignee_agent_id,
      })
      if (placementResult.isErr()) return toolErrorResult(placementResult.error)

      const issueResult = await createIssueService({
        databaseUrl: context.env.HYPERDRIVE.connectionString,
        workspaceId: run.workspaceId,
        title: input.title,
        description: input.description,
        status: 'todo',
        priority: 'medium',
        createdBy: run.agentOwnerUserId,
        assigneeType: input.assignee_agent_id ? 'agent' : null,
        assigneeId: input.assignee_agent_id ?? null,
        parentId: run.issueId,
        teamId: placementResult.value.teamId,
        requireParentTeam: true,
      })
      if (issueResult.isErr()) {
        const mayExist = issueResult.error.code === 'db_error'
        if (mayExist) context.recordUncertainChild()
        return {
          ...toolErrorResult(
            new IssueRunToolError({
              code: mayExist ? 'database_failed' : 'invalid_input',
              message: mayExist
                ? `${issueResult.error.message}. The child issue may already exist, so do not create it again.`
                : issueResult.error.message,
              cause: issueResult.error,
            }),
          ),
          child_may_exist: mayExist,
        }
      }

      const { issue: childIssue } = issueResult.value
      // The run is resolved from here on: a later failure must not make the
      // resolution guard ask for the same work again.
      context.recordResolution('create_child_issue')
      let childRun:
        | { kind: 'not_started' }
        | { kind: 'started'; run_id: string }
        | { kind: 'failed'; error: string } = { kind: 'not_started' }

      if (input.assignee_agent_id) {
        const startResult = await startIssueRun(context.env, {
          workspaceId: run.workspaceId,
          issueId: childIssue.id,
          agentId: input.assignee_agent_id,
          source: 'manual',
          trigger: { correlationId: `parent:${run.issueId}:run:${run.runId}` },
          actor: { type: 'agent', id: run.agentId },
        })
        childRun =
          startResult.isOk() && startResult.value.kind === 'started'
            ? { kind: 'started', run_id: startResult.value.runId }
            : {
                kind: 'failed',
                error: startResult.isErr()
                  ? startResult.error.message
                  : startResult.value.kind,
              }
      }

      const warning =
        depthResult.value >= SOFT_WARN_DEPTH
          ? `Parent issue is already at depth ${depthResult.value}. Prefer a checklist unless this child needs a separate owner.`
          : null

      const eventResult = await appendIssueRunEvent({
        db,
        run,
        eventType: 'issue_run:message',
        stream: 'agent',
        level: warning ? 'warn' : 'info',
        message: 'Created a child issue',
        payload: {
          child_issue_id: childIssue.id,
          child_identifier: childIssue.identifier,
          child_run: childRun,
          warning,
        },
      })
      if (eventResult.isErr()) {
        logger.warn('child_issue_event_failed', {
          runId: run.runId,
          childIssueId: childIssue.id,
          ...errorFields(eventResult.error),
        })
      }

      return toolOkResult({
        issue_id: childIssue.id,
        identifier: childIssue.identifier,
        child_run: childRun,
        warning,
        run_status: 'running',
      })
    },
  })
}
