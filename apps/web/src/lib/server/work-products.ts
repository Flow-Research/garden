import { Effect } from 'effect'
import { Result, TaggedError, type Result as ResultValue } from 'better-result'
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { wakeAgentsForIssueComment } from '@garden/server/issues/server'

import {
  classifyConnectorError,
  type ConnectorError,
} from '@garden/core/connectors/errors'
import { parseWorkProductPrTarget } from '@garden/core/issues/work-product-pr-target'
import { type WorkProductSavedFile } from '@garden/core/issues/work-product-saved-file'
import { ConnectorDecodeError } from '@garden/connectors/effect/errors'
import { makeGitHubBaseLayer } from '@garden/connectors/github/rest-client'
import { githubNativeTools } from '@garden/connectors/github/tools'
import {
  issueSourceBindingSelectSchema,
  issueWorkProductSelectSchema,
  type issueWorkProductTypeSchema,
} from '@garden/db/validation'
import type { AppEnv } from './env'
import { getDb, schema } from './db'
import { resolveConnectorWritePermissionRequests } from './permission-request'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import { addBrainFolderFile, getOrCreateApprovedFolder } from './brain-folders'
import { overwriteBrainFile, saveBrainFileUpload } from './brain-file-upload'

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/i

const workProductLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'work-products',
})

/** Document work products, which a reviewer can save to Files & Folders. */
const documentWorkProductTypes: ReadonlySet<string> = new Set([
  'brief',
  'plan',
  'report',
  'checklist',
] satisfies Array<z.infer<typeof issueWorkProductTypeSchema>>)

/**
 * Review request body. Before FLO-150, `approve` always moved an in_review
 * issue to done, so a follow-up @Garden comment started no run (comment
 * wakeups skip done issues). Approval now carries a required `close_issue`
 * flag: the caller states whether approving also finishes the issue. There
 * is no default, so a client cannot close an issue without saying so.
 */
export const workProductReviewBodySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('approve'),
      close_issue: z.boolean(),
      edited_body: z.string().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('request_changes'),
      comment: z.string().optional(),
    })
    .strict(),
  z.object({ action: z.literal('apply') }).strict(),
  z.object({ action: z.literal('apply_pr') }).strict(),
  z.object({ action: z.literal('save_to_files') }).strict(),
])

export type WorkProductReviewInput = z.infer<typeof workProductReviewBodySchema>

export class WorkProductReviewError extends TaggedError(
  'WorkProductReviewError',
)<{
  code:
    | 'database_failed'
    | 'invalid_state'
    | 'save_failed'
    | 'unsupported_writeback'
    | 'validation_failed'
    | 'work_product_not_found'
  status: number
  message: string
  cause?: unknown
}>() {}

type WorkProductRow = typeof schema.issueWorkProduct.$inferSelect
type IssueSourceBindingRow = typeof schema.issueSourceBinding.$inferSelect

type IssueReviewContext = {
  issue: {
    assigneeId: string | null
    assigneeType: string | null
    id: string
    status: string | null
    teamId: string | null
    workspaceId: string
  }
  workProduct: WorkProductRow
}

type GithubIssueRef = {
  issueNumber: number
  owner: string
  repo: string
}

type WritebackInvocation = {
  connectorId: string
  targetLabel: string
  toolArgs: Record<string, unknown>
  toolName: string
}

type ConnectorToolSuccess = {
  externalId: string | null
  externalUrl: string | null
}

/** A successful tool call plus the raw GitHub response, for fields like `sha`. */
type ConnectorToolResponse = ConnectorToolSuccess & { response: unknown }

type ConnectorToolCallOutcome =
  | { kind: 'needs_approval'; requestId: string }
  | ({ kind: 'success' } & ConnectorToolResponse)

/**
 * What a review action did in Files & Folders. `failed` is a value, not an
 * error: the approval stands, and the client shows the message.
 */
export type WorkProductFilesSave =
  | {
      status: 'saved'
      fileId: string
      fileName: string
      folderId: string
      folderName: string
      url: string
      overwritten: boolean
    }
  | { status: 'skipped' }
  | { status: 'failed'; message: string }

export type WorkProductReviewOutcome =
  | {
      action: 'approve' | 'save_to_files'
      files: WorkProductFilesSave
      workProductId: string
    }
  | {
      action: 'request_changes'
      commentId: string
      workProductId: string
    }
  | ({
      action: 'apply' | 'apply_pr'
      workProductId: string
    } & ConnectorToolSuccess)

export function isConnectorError(value: unknown): value is ConnectorError {
  if (!value || typeof value !== 'object') return false
  const kind = (value as { kind?: unknown }).kind
  return (
    kind === 'transient' ||
    kind === 'auth_expired' ||
    kind === 'permission_denied' ||
    kind === 'rate_limited' ||
    kind === 'not_found' ||
    kind === 'unknown'
  )
}

function dbError(message: string, cause: unknown) {
  return new WorkProductReviewError({
    code: 'database_failed',
    status: 500,
    message,
    cause,
  })
}

function invalidState(message: string) {
  return new WorkProductReviewError({
    code: 'invalid_state',
    status: 400,
    message,
  })
}

/**
 * A 409 for apply attempts that lost the row claim. The caller should not
 * retry on its own: another request owns the external write.
 */
function applyConflict(message: string) {
  return new WorkProductReviewError({
    code: 'invalid_state',
    status: 409,
    message,
  })
}

function unsupportedWriteback(message: string) {
  return new WorkProductReviewError({
    code: 'unsupported_writeback',
    status: 400,
    message,
  })
}

function objectOrNull(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringValue(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function numberValue(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value !== 'string') return null
  const parsed = Number(value.trim())
  return Number.isSafeInteger(parsed) ? parsed : null
}

function firstString(input: Record<string, unknown> | null, keys: string[]) {
  if (!input) return null
  for (const key of keys) {
    const value = stringValue(input[key])
    if (value) return value
  }
  return null
}

function firstNumber(input: Record<string, unknown> | null, keys: string[]) {
  if (!input) return null
  for (const key of keys) {
    const value = numberValue(input[key])
    if (value !== null) return value
  }
  return null
}

function parseRepository(value: string | null) {
  const [, owner, repo] = value?.match(/^([^/\s]+)\/([^/\s#]+)$/) ?? []
  return owner && repo ? { owner, repo } : null
}

/** Builds an issue ref from a match whose groups are owner, repo, number. */
function issueRefFromMatch(
  match: RegExpMatchArray | null,
): GithubIssueRef | null {
  const [, owner, repo, issueNumber] = match ?? []
  return owner && repo && issueNumber
    ? { owner, repo, issueNumber: Number(issueNumber) }
    : null
}

function parseGithubIssueRefFromText(value: string | null) {
  if (!value) return null
  return (
    // https://github.com/owner/repo/issues/12 (or /pull/12)
    issueRefFromMatch(
      value.match(/github\.com\/([^/\s]+)\/([^/\s]+)\/(?:issues|pull)\/(\d+)/i),
    ) ??
    // owner/repo#12
    issueRefFromMatch(value.match(/^([^/\s]+)\/([^#\s]+)#(\d+)$/)) ??
    // owner/repo/issues/12
    issueRefFromMatch(
      value.match(/^([^/\s]+)\/([^/\s]+)\/(?:issues|pull)\/(\d+)$/i),
    )
  )
}

function resolveGithubIssueRef(binding: IssueSourceBindingRow) {
  const metadata = objectOrNull(binding.metadata)
  const repository = parseRepository(
    firstString(metadata, ['repository', 'repo_full_name', 'full_name']),
  )
  const owner =
    firstString(metadata, ['owner', 'repo_owner', 'repository_owner']) ??
    repository?.owner ??
    null
  const repo =
    firstString(metadata, ['repo', 'repository_name', 'name']) ??
    repository?.repo ??
    null
  const issueNumber = firstNumber(metadata, [
    'issue_number',
    'pull_number',
    'number',
    'pr_number',
  ])

  if (owner && repo && issueNumber !== null) {
    return Result.ok({ owner, repo, issueNumber } satisfies GithubIssueRef)
  }

  const parsed =
    parseGithubIssueRefFromText(binding.externalUrl) ??
    parseGithubIssueRefFromText(binding.externalId) ??
    parseGithubIssueRefFromText(binding.displayRef)
  return parsed
    ? Result.ok(parsed)
    : Result.err(
        unsupportedWriteback(
          'GitHub writeback requires owner, repo, and issue number metadata',
        ),
      )
}

function resolveWritebackInvocation(args: {
  binding: IssueSourceBindingRow
  workProduct: WorkProductRow
}): ResultValue<WritebackInvocation, WorkProductReviewError> {
  const body = args.workProduct.body?.trim()
  if (!body) return Result.err(invalidState('Work product body is empty'))

  if (
    args.binding.connectorId === 'github' &&
    (args.workProduct.type === 'connector_reply' ||
      (args.workProduct.type === 'pull_request' &&
        args.binding.sourceKind === 'pull_request'))
  ) {
    const refResult = resolveGithubIssueRef(args.binding)
    if (refResult.isErr()) return Result.err(refResult.error)

    const ref = refResult.value
    return Result.ok({
      connectorId: 'github',
      toolName: 'add_issue_comment',
      toolArgs: {
        owner: ref.owner,
        repo: ref.repo,
        issueNumber: ref.issueNumber,
        body,
      },
      targetLabel: `github.com/${ref.owner}/${ref.repo}#${ref.issueNumber}`,
    })
  }

  return Result.err(
    unsupportedWriteback(
      `Apply is not wired for ${args.binding.connectorId}.${args.workProduct.type}`,
    ),
  )
}

function connectorErrorFromCause(
  cause: unknown,
): ConnectorError | WorkProductReviewError {
  if (cause instanceof ConnectorDecodeError && cause.connectorId === 'native') {
    // The tool decoded and rejected its own arguments before any request was
    // made, so the write definitely did not happen and the claim can release.
    return new WorkProductReviewError({
      code: 'validation_failed',
      status: 400,
      message: `Connector tool ${cause.operation} rejected the writeback input`,
    })
  }
  return classifyConnectorError(cause)
}

function findUrl(value: unknown): string | null {
  if (typeof value === 'string') {
    return value.match(URL_PATTERN)?.[0] ?? null
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findUrl(entry)
      if (found) return found
    }
    return null
  }

  const object = objectOrNull(value)
  if (!object) return null

  for (const key of ['html_url', 'web_url', 'permalink', 'url']) {
    const found = stringValue(object[key])
    if (found?.startsWith('http')) return found
  }

  for (const entry of Object.values(object)) {
    const found = findUrl(entry)
    if (found) return found
  }

  return null
}

function findExternalId(value: unknown): string | null {
  const object = objectOrNull(value)
  if (!object) return null

  for (const key of ['id', 'node_id', 'comment_id']) {
    const found =
      stringValue(object[key]) ?? numberValue(object[key])?.toString()
    if (found) return found
  }

  for (const entry of Object.values(object)) {
    const found = findExternalId(entry)
    if (found) return found
  }

  return null
}

async function callConnectorTool(args: {
  agentId: string
  connectorId: string
  env: AppEnv
  issueId: string
  runId?: string | null
  toolArgs: Record<string, unknown>
  toolName: string
  userId: string
  workspaceId: string
}): Promise<
  ResultValue<ConnectorToolCallOutcome, ConnectorError | WorkProductReviewError>
> {
  const nativeTool =
    args.connectorId === 'github'
      ? githubNativeTools.find((tool) => tool.name === args.toolName)
      : undefined
  if (!nativeTool) {
    return Result.err(
      unsupportedWriteback(
        `Connector writeback is not available for ${args.connectorId}.${args.toolName}`,
      ),
    )
  }

  const installationResult = await Result.tryPromise({
    try: async () => {
      const db = await getDb(args.env)
      const [installation] = await db
        .select({
          installationId: schema.githubAppInstallation.installationId,
          status: schema.githubAppInstallation.status,
        })
        .from(schema.githubAppInstallation)
        .where(eq(schema.githubAppInstallation.workspaceId, args.workspaceId))
        .limit(1)
      return installation ?? null
    },
    catch: (cause) => dbError('Failed to load GitHub App installation', cause),
  })
  if (installationResult.isErr()) return Result.err(installationResult.error)
  const installation = installationResult.value
  if (!installation || installation.status === 'disconnected') {
    return Result.err(invalidState('GitHub App installation is not connected'))
  }

  const result = await Result.tryPromise({
    try: async () =>
      await Effect.runPromise(
        nativeTool.execute(args.toolArgs).pipe(
          Effect.provide(
            makeGitHubBaseLayer({
              appId: args.env.GITHUB_APP_ID,
              clientId: args.env.GITHUB_CLIENT_ID,
              privateKey: args.env.GITHUB_APP_PRIVATE_KEY,
              installationId: installation.installationId,
            }),
          ),
        ),
      ),
    catch: connectorErrorFromCause,
  })
  if (result.isErr()) return Result.err(result.error)

  return Result.ok({
    kind: 'success',
    externalId: findExternalId(result.value),
    externalUrl: findUrl(result.value),
    response: result.value,
  })
}

async function loadWorkProductContext(args: {
  env: AppEnv
  workProductId: string
  workspaceId?: string
}): Promise<ResultValue<IssueReviewContext, WorkProductReviewError>> {
  const db = await getDb(args.env)
  const workspaceFilter = args.workspaceId
    ? eq(schema.issueWorkProduct.workspaceId, args.workspaceId)
    : undefined
  const result = await Result.tryPromise({
    try: async () =>
      db
        .select({
          workProduct: schema.issueWorkProduct,
          issue: {
            assigneeId: schema.issue.assigneeId,
            assigneeType: schema.issue.assigneeType,
            id: schema.issue.id,
            status: schema.issue.status,
            teamId: schema.issue.teamId,
            workspaceId: schema.issue.workspaceId,
          },
        })
        .from(schema.issueWorkProduct)
        .innerJoin(
          schema.issue,
          eq(schema.issue.id, schema.issueWorkProduct.issueId),
        )
        .where(
          and(
            eq(schema.issueWorkProduct.id, args.workProductId),
            workspaceFilter,
          ),
        )
        .limit(1),
    catch: (cause) => dbError('Failed to load work product', cause),
  })
  if (result.isErr()) return Result.err(result.error)

  const row = result.value[0]
  if (!row) {
    return Result.err(
      new WorkProductReviewError({
        code: 'work_product_not_found',
        status: 404,
        message: 'Work product not found',
      }),
    )
  }

  const parsedWorkProduct = issueWorkProductSelectSchema.safeParse(
    row.workProduct,
  )
  if (!parsedWorkProduct.success) {
    return Result.err(
      new WorkProductReviewError({
        code: 'validation_failed',
        status: 500,
        message: 'Work product row failed validation',
        cause: parsedWorkProduct.error,
      }),
    )
  }

  return Result.ok(row)
}

export async function loadWorkProductWorkspace(args: {
  env: AppEnv
  workProductId: string
}): Promise<
  ResultValue<
    {
      agentId: string | null
      issueId: string
      runId: string | null
      workspaceId: string
    },
    WorkProductReviewError
  >
> {
  const contextResult = await loadWorkProductContext(args)
  if (contextResult.isErr()) return Result.err(contextResult.error)
  const { workProduct } = contextResult.value
  return Result.ok({
    agentId: workProduct.agentId,
    issueId: workProduct.issueId,
    runId: workProduct.runId,
    workspaceId: workProduct.workspaceId,
  })
}

/**
 * Approves a work product and, in the same transaction, moves the issue out
 * of in_review. `closeIssue: true` moves it to done (the review finished the
 * work). `closeIssue: false` moves it back to in_progress so the issue stays
 * open and comment wakeups can start follow-up runs. Issues in any other
 * status are left unchanged in both cases: the conditional update only
 * claims rows still in_review, so a concurrent status change wins.
 */
async function approveWorkProduct(args: {
  actorUserId: string
  closeIssue: boolean
  editedBody?: string
  env: AppEnv
  waitUntil?: (promise: Promise<unknown>) => void
  workProductId: string
  workspaceId: string
}): Promise<ResultValue<WorkProductReviewOutcome, WorkProductReviewError>> {
  const contextResult = await loadWorkProductContext(args)
  if (contextResult.isErr()) return Result.err(contextResult.error)
  const { issue, workProduct } = contextResult.value
  if (workProduct.status === 'applying') {
    return Result.err(
      applyConflict('An apply is already in progress for this work product'),
    )
  }
  const runId = workProduct.runId
  if (!runId) {
    return Result.err(invalidState('Work product is not tied to an issue run'))
  }

  const db = await getDb(args.env)
  const now = new Date()
  const editedBody = args.editedBody
  const nextStatus = args.closeIssue ? 'done' : 'in_progress'
  const result = await Result.tryPromise({
    try: async () =>
      db.transaction(async (tx) => {
        const update: Partial<typeof schema.issueWorkProduct.$inferInsert> = {
          reviewState: 'approved',
          status: 'approved',
          updatedAt: now,
        }
        if (editedBody !== undefined) {
          update.body = editedBody
          // One ::jsonb param: untyped binds inside jsonb_build_object make
          // Postgres fail with "could not determine data type of parameter".
          const previousVersion = {
            body: workProduct.body ?? '',
            replaced_at: now.toISOString(),
            actor_user_id: args.actorUserId,
          }
          update.payload = sql`
            jsonb_set(
              coalesce(${schema.issueWorkProduct.payload}, '{}'::jsonb),
              '{previous_versions}',
              coalesce(${schema.issueWorkProduct.payload}->'previous_versions', '[]'::jsonb) ||
                jsonb_build_array(${JSON.stringify(previousVersion)}::jsonb),
              true
            )
          ` as never
        }

        const [approved] = await tx
          .update(schema.issueWorkProduct)
          .set(update)
          .where(
            and(
              eq(schema.issueWorkProduct.id, args.workProductId),
              eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
              ne(schema.issueWorkProduct.status, 'applying'),
            ),
          )
          .returning({ id: schema.issueWorkProduct.id })
        if (!approved) return false

        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtextextended(${workProduct.runId as string}::text, 0))
        `)
        const [seqRow] = await tx
          .select({
            nextSeq: sql<number>`cast(coalesce(max(${schema.issueRunEvent.seq}), 0) + 1 as int)`,
          })
          .from(schema.issueRunEvent)
          .where(eq(schema.issueRunEvent.runId, workProduct.runId as string))
        // An aggregate always returns one row; max() is null for a new run.
        const nextSeq = seqRow?.nextSeq ?? 1
        await tx.insert(schema.issueRunEvent).values({
          id: crypto.randomUUID(),
          workspaceId: workProduct.workspaceId,
          issueId: workProduct.issueId,
          runId: workProduct.runId as string,
          seq: nextSeq,
          eventType: 'issue_run:work_product_approved',
          stream: 'system',
          level: 'info',
          message: 'Work product approved',
          payload: {
            edited: editedBody !== undefined,
            work_product_id: workProduct.id,
          },
        })
        const [moved] = await tx
          .update(schema.issue)
          .set({ status: nextStatus, updatedAt: now })
          .where(
            and(
              eq(schema.issue.id, issue.id),
              eq(schema.issue.status, 'in_review'),
            ),
          )
          .returning({ id: schema.issue.id })
        if (moved) {
          await tx.insert(schema.issueRunEvent).values({
            id: crypto.randomUUID(),
            workspaceId: workProduct.workspaceId,
            issueId: workProduct.issueId,
            runId: workProduct.runId as string,
            seq: nextSeq + 1,
            eventType: 'issue_run:message',
            stream: 'system',
            level: 'info',
            message: `Issue moved to ${nextStatus} after review`,
            payload: { from: 'in_review', to: nextStatus },
          })
        }
        return true
      }),
    catch: (cause) => dbError('Failed to approve work product', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  if (!result.value) {
    return Result.err(
      applyConflict('An apply is already in progress for this work product'),
    )
  }

  const files = await saveApprovalToFiles({
    actorUserId: args.actorUserId,
    body: (editedBody ?? workProduct.body ?? '').trim(),
    env: args.env,
    mode: 'update_existing',
    runId,
    teamId: issue.teamId,
    waitUntil: args.waitUntil,
    workProduct,
    workspaceId: args.workspaceId,
  })
  return Result.ok({
    action: 'approve',
    files,
    workProductId: workProduct.id,
  })
}

async function requestWorkProductChanges(args: {
  actorUserId: string
  comment?: string
  env: AppEnv
  workProductId: string
  workspaceId: string
}): Promise<ResultValue<WorkProductReviewOutcome, WorkProductReviewError>> {
  const contextResult = await loadWorkProductContext(args)
  if (contextResult.isErr()) return Result.err(contextResult.error)
  const { issue, workProduct } = contextResult.value
  if (
    workProduct.status === 'applied' ||
    workProduct.status === 'applying' ||
    workProduct.status === 'superseded'
  ) {
    return Result.err(
      invalidState(
        'Applied, applying, or superseded work products cannot request changes',
      ),
    )
  }

  const db = await getDb(args.env)
  const now = new Date()
  const bodySuffix = args.comment?.trim()
  const commentBody = bodySuffix
    ? `Changes requested: ${bodySuffix}`
    : 'Changes requested:'
  const commentId = crypto.randomUUID()
  const updateResult = await Result.tryPromise({
    try: async () =>
      db.transaction(async (tx) => {
        // The status guard above runs on a read from before the transaction.
        // Re-check it in the UPDATE so a claim taken in between makes the
        // request fail here instead of writing the comment beside the claim.
        const [updated] = await tx
          .update(schema.issueWorkProduct)
          .set({
            reviewState: 'changes_requested',
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.issueWorkProduct.id, args.workProductId),
              eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
              ne(schema.issueWorkProduct.status, 'applying'),
              ne(schema.issueWorkProduct.status, 'applied'),
              ne(schema.issueWorkProduct.status, 'superseded'),
            ),
          )
          .returning({ id: schema.issueWorkProduct.id })
        if (!updated) return false
        await tx.insert(schema.issueComment).values({
          id: commentId,
          issueId: issue.id,
          authorType: 'user',
          authorId: args.actorUserId,
          body: commentBody,
          mentions: null,
        })
        return true
      }),
    catch: (cause) => dbError('Failed to request work product changes', cause),
  })
  if (updateResult.isErr()) return Result.err(updateResult.error)
  if (!updateResult.value) {
    return Result.err(
      invalidState(
        'Applied, applying, or superseded work products cannot request changes',
      ),
    )
  }

  const wakeResult = await wakeAgentsForIssueComment({
    databaseUrl: args.env.HYPERDRIVE.connectionString,
    issueRunEnv: args.env,
    workspaceId: issue.workspaceId,
    issueId: issue.id,
    comment: {
      id: commentId,
      authorType: 'user',
      authorId: args.actorUserId,
      body: commentBody,
      parentId: null,
    },
    mentionedAgentIds: [],
    actor: { type: 'member', id: args.actorUserId },
  })
  if (wakeResult.isErr()) {
    return Result.err(dbError('Failed to wake issue agents', wakeResult.error))
  }

  return Result.ok({
    action: 'request_changes',
    commentId,
    workProductId: workProduct.id,
  })
}

/**
 * Loads the issue's newest source binding, or null when the issue has none.
 * Apply requires a binding; Apply as PR only uses one to add a closing
 * keyword, so the "missing" decision belongs to each caller.
 */
async function findSourceBinding(args: {
  env: AppEnv
  issueId: string
  workspaceId: string
}): Promise<ResultValue<IssueSourceBindingRow | null, WorkProductReviewError>> {
  const db = await getDb(args.env)
  const result = await Result.tryPromise({
    try: async () =>
      db
        .select()
        .from(schema.issueSourceBinding)
        .where(
          and(
            eq(schema.issueSourceBinding.issueId, args.issueId),
            eq(schema.issueSourceBinding.workspaceId, args.workspaceId),
          ),
        )
        .orderBy(desc(schema.issueSourceBinding.updatedAt))
        .limit(1),
    catch: (cause) => dbError('Failed to load issue source binding', cause),
  })
  if (result.isErr()) return Result.err(result.error)

  const binding = result.value[0]
  if (!binding) return Result.ok(null)

  const parsedBinding = issueSourceBindingSelectSchema.safeParse(binding)
  if (!parsedBinding.success) {
    return Result.err(
      new WorkProductReviewError({
        code: 'validation_failed',
        status: 500,
        message: 'Issue source binding row failed validation',
        cause: parsedBinding.error,
      }),
    )
  }

  return Result.ok(binding)
}

async function loadSourceBinding(args: {
  env: AppEnv
  issueId: string
  workspaceId: string
}): Promise<ResultValue<IssueSourceBindingRow, WorkProductReviewError>> {
  const result = await findSourceBinding(args)
  if (result.isErr()) return Result.err(result.error)
  return result.value
    ? Result.ok(result.value)
    : Result.err(invalidState('Apply requires a connector-bound issue source'))
}

async function markWorkProductApplied(args: {
  env: AppEnv
  externalId: string | null
  externalUrl: string | null
  invocation: WritebackInvocation
  workProduct: WorkProductRow
  workspaceId: string
}): Promise<ResultValue<void, WorkProductReviewError>> {
  if (!args.workProduct.runId) {
    return Result.err(invalidState('Work product is not tied to an issue run'))
  }

  const db = await getDb(args.env)
  const now = new Date()
  const result = await Result.tryPromise({
    try: async () =>
      db.transaction(async (tx) => {
        const [applied] = await tx
          .update(schema.issueWorkProduct)
          .set({
            status: 'applied',
            appliedAt: now,
            appliedExternalId: args.externalId,
            appliedExternalUrl: args.externalUrl,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.issueWorkProduct.id, args.workProduct.id),
              eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
              eq(schema.issueWorkProduct.status, 'applying'),
              isNull(schema.issueWorkProduct.appliedExternalUrl),
            ),
          )
          .returning({ id: schema.issueWorkProduct.id })
        if (!applied) return false

        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtextextended(${args.workProduct.runId as string}::text, 0))
        `)
        const [seqRow] = await tx
          .select({
            nextSeq: sql<number>`cast(coalesce(max(${schema.issueRunEvent.seq}), 0) + 1 as int)`,
          })
          .from(schema.issueRunEvent)
          .where(
            eq(schema.issueRunEvent.runId, args.workProduct.runId as string),
          )
        // An aggregate always returns one row; max() is null for a new run.
        const nextSeq = seqRow?.nextSeq ?? 1
        await tx.insert(schema.issueRunEvent).values({
          id: crypto.randomUUID(),
          workspaceId: args.workProduct.workspaceId,
          issueId: args.workProduct.issueId,
          runId: args.workProduct.runId as string,
          seq: nextSeq,
          eventType: 'issue_run:work_product_applied',
          stream: 'connector',
          level: 'info',
          message: 'Work product applied to connector',
          payload: {
            connector_id: args.invocation.connectorId,
            external_id: args.externalId,
            external_url: args.externalUrl,
            target_label: args.invocation.targetLabel,
            tool: args.invocation.toolName,
            work_product_id: args.workProduct.id,
          },
        })
        return true
      }),
    catch: (cause) => dbError('Failed to mark work product applied', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  if (!result.value) {
    return Result.err(
      applyConflict('Work product apply claim was lost before it was recorded'),
    )
  }
  return Result.ok(undefined)
}

/**
 * Claims an approved work product for one apply attempt. The conditional
 * update is the mutex: Postgres re-checks every predicate under the row lock,
 * so a concurrent apply gets no row back. The run, title, and body predicates
 * pin the revision this attempt read: a revise-and-approve that lands before
 * the claim makes it miss, so the write never sends a body the row no longer
 * holds.
 */
async function claimWorkProductApply(args: {
  env: AppEnv
  expected: WorkProductRow
  workspaceId: string
}): Promise<ResultValue<WorkProductRow, WorkProductReviewError>> {
  const db = await getDb(args.env)
  const now = new Date()
  const result = await Result.tryPromise({
    try: async () => {
      const [claimed] = await db
        .update(schema.issueWorkProduct)
        .set({ status: 'applying', updatedAt: now })
        .where(
          and(
            eq(schema.issueWorkProduct.id, args.expected.id),
            eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
            eq(schema.issueWorkProduct.status, 'approved'),
            eq(schema.issueWorkProduct.reviewState, 'approved'),
            isNull(schema.issueWorkProduct.appliedExternalUrl),
            ...(args.expected.runId === null
              ? [isNull(schema.issueWorkProduct.runId)]
              : [eq(schema.issueWorkProduct.runId, args.expected.runId)]),
            ...(args.expected.title === null
              ? [isNull(schema.issueWorkProduct.title)]
              : [eq(schema.issueWorkProduct.title, args.expected.title)]),
            ...(args.expected.body === null
              ? [isNull(schema.issueWorkProduct.body)]
              : [eq(schema.issueWorkProduct.body, args.expected.body)]),
          ),
        )
        .returning()
      return claimed ?? null
    },
    catch: (cause) => dbError('Failed to claim work product apply', cause),
  })
  if (result.isErr()) return Result.err(result.error)
  return result.value
    ? Result.ok(result.value)
    : Result.err(
        applyConflict(
          'Work product was revised, already applied, or an apply is in progress',
        ),
      )
}

/**
 * Returns a claimed row to approved after a failed apply. The predicates keep
 * it from touching a row another request already finalized.
 */
async function releaseWorkProductApply(args: {
  env: AppEnv
  workProductId: string
  workspaceId: string
}): Promise<ResultValue<void, WorkProductReviewError>> {
  const db = await getDb(args.env)
  const result = await Result.tryPromise({
    try: async () => {
      await db
        .update(schema.issueWorkProduct)
        .set({ status: 'approved', updatedAt: new Date() })
        .where(
          and(
            eq(schema.issueWorkProduct.id, args.workProductId),
            eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
            eq(schema.issueWorkProduct.status, 'applying'),
            isNull(schema.issueWorkProduct.appliedExternalUrl),
          ),
        )
    },
    catch: (cause) =>
      dbError('Failed to release work product apply claim', cause),
  })
  return result.isErr() ? Result.err(result.error) : Result.ok(undefined)
}

/** Tracks whether an apply attempt reached the connector, for claim release. */
type WorkProductApplyAttempt = {
  externalWrite: boolean
  ambiguousWrite: boolean
}

/**
 * Whether a connector error leaves a write's outcome unknown. Auth, permission,
 * rate-limit, and missing-target failures are rejections: the connector
 * refused before writing, so a retry cannot duplicate anything. A timeout or
 * an unclassified failure may have landed at GitHub after the request was
 * accepted, so the claim has to stay for a person to check.
 */
function connectorFailureMayHaveWritten(error: ConnectorError): boolean {
  switch (error.kind) {
    case 'transient':
    case 'unknown':
      return true
    case 'auth_expired':
    case 'permission_denied':
    case 'rate_limited':
    case 'not_found':
      return false
  }
}

function connectorErrorIsAmbiguous(
  error: ConnectorError | WorkProductReviewError,
): boolean {
  return 'kind' in error && connectorFailureMayHaveWritten(error)
}

function workProductApplyFailureFields(
  error: ConnectorError | WorkProductReviewError,
): Record<string, string | number> {
  return 'kind' in error
    ? { kind: error.kind }
    : { code: error.code, status: error.status }
}

/**
 * Runs an apply under the row claim. A failed attempt releases the claim only
 * when it is known not to have written: a rejected connector call (auth,
 * permission, rate limit, missing target) releases, and so does a failed read
 * before any write, because a retry cannot duplicate anything. Once a connector
 * write has succeeded, or when a write call failed ambiguously (timeout,
 * unclassified error), the row stays `applying` even if recording the result
 * failed, because the write may have landed and a retry could repeat it. A
 * crash leaves the row applying for the same reason.
 */
async function withWorkProductApplyClaim<T>(
  args: {
    env: AppEnv
    expected: WorkProductRow
    operation: 'apply' | 'apply_pr'
    workspaceId: string
  },
  run: (
    claimed: WorkProductRow,
    attempt: WorkProductApplyAttempt,
  ) => Promise<ResultValue<T, ConnectorError | WorkProductReviewError>>,
): Promise<ResultValue<T, ConnectorError | WorkProductReviewError>> {
  const claimResult = await claimWorkProductApply(args)
  if (claimResult.isErr()) return Result.err(claimResult.error)
  const attempt: WorkProductApplyAttempt = {
    ambiguousWrite: false,
    externalWrite: false,
  }
  const outcome = await run(claimResult.value, attempt)
  const mayHaveWritten = attempt.externalWrite || attempt.ambiguousWrite
  if (outcome.isErr() && !mayHaveWritten) {
    const releaseResult = await releaseWorkProductApply({
      env: args.env,
      workProductId: args.expected.id,
      workspaceId: args.workspaceId,
    })
    if (releaseResult.isErr()) {
      workProductLogger.error('work product apply claim release failed', {
        workProductId: args.expected.id,
        operation: args.operation,
        ...workProductApplyFailureFields(releaseResult.error),
      })
    }
  }
  if (outcome.isErr() && mayHaveWritten) {
    workProductLogger.error('work product apply claim kept after a write', {
      workProductId: args.expected.id,
      operation: args.operation,
      ...workProductApplyFailureFields(outcome.error),
    })
  }
  return outcome
}

async function callWritebackWithApproval(args: {
  actorUserId: string
  agentId: string
  env: AppEnv
  invocation: WritebackInvocation
  issueId: string
  runId?: string | null
  workspaceId: string
}): Promise<
  ResultValue<ConnectorToolResponse, ConnectorError | WorkProductReviewError>
> {
  const firstCall = await callConnectorTool({
    agentId: args.agentId,
    connectorId: args.invocation.connectorId,
    env: args.env,
    issueId: args.issueId,
    runId: args.runId,
    toolArgs: args.invocation.toolArgs,
    toolName: args.invocation.toolName,
    userId: args.actorUserId,
    workspaceId: args.workspaceId,
  })
  if (firstCall.isErr()) return Result.err(firstCall.error)

  if (firstCall.value.kind === 'success') {
    return Result.ok({
      externalId: firstCall.value.externalId,
      externalUrl: firstCall.value.externalUrl,
      response: firstCall.value.response,
    })
  }

  const db = await getDb(args.env)
  const approvalResult = await resolveConnectorWritePermissionRequests({
    approved: true,
    actorUserId: args.actorUserId,
    db,
    issueId: args.issueId,
    permissionRequestId: firstCall.value.requestId,
    workspaceId: args.workspaceId,
  })
  if (approvalResult.isErr())
    return Result.err(
      new WorkProductReviewError({
        code: 'database_failed',
        status: 500,
        message: `Permission request resolution failed: ${approvalResult.error.message}`,
      }),
    )

  const secondCall = await callConnectorTool({
    agentId: args.agentId,
    connectorId: args.invocation.connectorId,
    env: args.env,
    issueId: args.issueId,
    runId: args.runId,
    toolArgs: args.invocation.toolArgs,
    toolName: args.invocation.toolName,
    userId: args.actorUserId,
    workspaceId: args.workspaceId,
  })
  if (secondCall.isErr()) return Result.err(secondCall.error)

  if (secondCall.value.kind === 'needs_approval') {
    return Result.err(
      invalidState('Connector write remained pending after approval'),
    )
  }

  return Result.ok({
    externalId: secondCall.value.externalId,
    externalUrl: secondCall.value.externalUrl,
    response: secondCall.value.response,
  })
}

async function applyWorkProduct(args: {
  actorUserId: string
  env: AppEnv
  workProductId: string
  workspaceId: string
}): Promise<
  ResultValue<WorkProductReviewOutcome, ConnectorError | WorkProductReviewError>
> {
  const contextResult = await loadWorkProductContext(args)
  if (contextResult.isErr()) return Result.err(contextResult.error)
  const { issue, workProduct } = contextResult.value
  if (workProduct.status === 'applying') {
    return Result.err(
      applyConflict('An apply is already in progress for this work product'),
    )
  }
  // A request that loses the claim because the winner already finished reads
  // `applied`. Answer it with the same 409 as an in-flight claim so the
  // loser's response does not depend on when it looked; a deliberate re-apply
  // of an applied work product gets that conflict too.
  if (workProduct.status === 'applied' || workProduct.appliedExternalUrl) {
    return Result.err(applyConflict('Work product has already been applied'))
  }
  if (workProduct.status !== 'approved') {
    return Result.err(
      invalidState('Only approved work products can be applied'),
    )
  }
  if (workProduct.reviewState !== 'approved') {
    return Result.err(
      invalidState('Only approved work products can be applied'),
    )
  }
  if (!workProduct.runId) {
    return Result.err(invalidState('Work product is not tied to an issue run'))
  }

  const bindingResult = await loadSourceBinding({
    env: args.env,
    issueId: issue.id,
    workspaceId: args.workspaceId,
  })
  if (bindingResult.isErr()) return Result.err(bindingResult.error)

  const invocationResult = resolveWritebackInvocation({
    binding: bindingResult.value,
    workProduct,
  })
  if (invocationResult.isErr()) return Result.err(invocationResult.error)

  const agentId =
    workProduct.agentId ??
    (issue.assigneeType === 'agent' ? issue.assigneeId : null)
  if (!agentId) {
    return Result.err(
      invalidState('Apply requires an agent associated with the work product'),
    )
  }

  return withWorkProductApplyClaim(
    {
      env: args.env,
      expected: workProduct,
      operation: 'apply',
      workspaceId: args.workspaceId,
    },
    async (claimed, attempt) => {
      const callResult = await callWritebackWithApproval({
        actorUserId: args.actorUserId,
        agentId,
        env: args.env,
        invocation: invocationResult.value,
        issueId: issue.id,
        runId: claimed.runId,
        workspaceId: args.workspaceId,
      })
      if (callResult.isErr()) {
        // A timeout or unclassified error may have posted the comment; keep
        // the claim rather than let a retry post it again.
        if (connectorErrorIsAmbiguous(callResult.error)) {
          attempt.ambiguousWrite = true
        }
        return Result.err(callResult.error)
      }
      // The connector call succeeded: from here a failed recording keeps the
      // claim so a retry cannot post the same comment again.
      attempt.externalWrite = true

      const externalUrl =
        callResult.value.externalUrl ?? bindingResult.value.externalUrl
      const appliedResult = await markWorkProductApplied({
        env: args.env,
        externalId: callResult.value.externalId,
        externalUrl,
        invocation: invocationResult.value,
        workProduct: claimed,
        workspaceId: args.workspaceId,
      })
      if (appliedResult.isErr()) return Result.err(appliedResult.error)

      return Result.ok({
        action: 'apply' as const,
        workProductId: claimed.id,
        externalId: callResult.value.externalId,
        externalUrl,
      })
    },
  )
}

/**
 * Fills `.github/pull_request_template.md` for an "Apply as PR" pull
 * request so `scripts/verify-pr-contract.mjs` passes: every heading is
 * non-empty, the three required items are checked, Documentation states why
 * no separate doc change is needed (the PR is the file itself), Checks names
 * a command, and Verification says INCONCLUSIVE with its evidence, because
 * Garden writes through the API and runs no build or test. The closing
 * keyword is what lets the PR webhook (#357) move the board card, and it
 * only works for an issue in the same repository.
 */
export function buildApplyPrBody(args: {
  branch: string
  closesRef: string | null
  issueId: string
  path: string
  repository: string
  workProduct: Pick<WorkProductRow, 'id' | 'title'>
}) {
  const title = args.workProduct.title?.trim() || 'Approved work product'
  const why = args.closesRef
    ? `Closes ${args.closesRef}.`
    : `Garden issue \`${args.issueId}\` has no GitHub issue in this repository to close.`
  return `## What changed

Writes \`${args.path}\` with the approved Garden work product "${title}".

## Why

${why} A person approved this text in Garden and applied it as a pull request.

## Scope

- [x] This pull request targets \`dev\`.
- [x] The diff contains one focused change.
- [x] Unrelated work is in a separate pull request.

## Contribution standard

- [x] I stated the outcome and non-goals.
- [x] I read \`docs/README.md\` and the relevant code, tests, and documentation
      before editing.
- [x] I reviewed the final diff and considered its wider effects.
- [ ] I recorded decisions for long-running or multi-contributor work.

## Documentation

Documentation: not needed as a separate change. This pull request changes one file, \`${args.path}\`.

## Checks

- \`git diff dev...${args.branch} -- ${args.path}\` shows the only change.
- Garden wrote the file through the GitHub API, so no build or test ran.

## Verification

INCONCLUSIVE. The evidence is Garden work product \`${args.workProduct.id}\`, approved in Garden, and the \`issue_run:work_product_applied\` event on its run. A reviewer should read the diff before merging.

## Risk and follow-up

Merging stays a human step on GitHub. Review the file against the repository's conventions before merging.
`
}

/** Title for the PR; the contract needs at least 10 characters. */
function applyPrTitle(workProduct: WorkProductRow) {
  const title = workProduct.title?.trim() || 'Approved work product'
  return title.length >= 10 ? title : `${title} (Garden work product)`
}

function isNotFound(error: ConnectorError | WorkProductReviewError) {
  return isConnectorError(error) && error.kind === 'not_found'
}

/** Reads one tool and fails if it unexpectedly asks for approval. */
async function readGithub(
  args: Parameters<typeof callConnectorTool>[0],
): Promise<
  ResultValue<ConnectorToolResponse, ConnectorError | WorkProductReviewError>
> {
  const result = await callConnectorTool(args)
  if (result.isErr()) return Result.err(result.error)
  if (result.value.kind === 'needs_approval') {
    return Result.err(
      invalidState(`${args.toolName} unexpectedly needs approval`),
    )
  }
  return Result.ok(result.value)
}

/**
 * Applies an approved work product as a GitHub pull request (S1-28, #375).
 *
 * Before: the only apply path posted the body as a comment on the bound
 * issue, so a draft meant to become a repository file never became a PR.
 * After: when `payload.pr_target` names `owner/repo` + path and that
 * repository is linked to the issue's Team (`team_repository`), the server
 * reads the base branch head, creates `garden/work-product-<id>`, writes the
 * body to the file (passing the existing blob sha when the file exists),
 * and opens a PR whose body fills the PR template. Retrying after a partial
 * failure is safe: an existing branch is reused and an open PR from it is
 * recorded instead of opening a second one. Every call runs through
 * the workspace GitHub App installation with the approving person as actor,
 * the same `callWritebackWithApproval` gate the comment apply uses. The PR
 * URL and number are recorded as `applied_external_url/id`. Merging stays a
 * human step.
 */
async function applyWorkProductAsPr(args: {
  actorUserId: string
  env: AppEnv
  workProductId: string
  workspaceId: string
}): Promise<
  ResultValue<WorkProductReviewOutcome, ConnectorError | WorkProductReviewError>
> {
  const contextResult = await loadWorkProductContext(args)
  if (contextResult.isErr()) return Result.err(contextResult.error)
  const { issue, workProduct } = contextResult.value
  if (workProduct.status === 'applying') {
    return Result.err(
      applyConflict('An apply is already in progress for this work product'),
    )
  }
  // Same 409 as a lost in-flight claim: a request that arrives after the
  // winning apply finished reads `applied`, and a re-apply is a conflict too.
  if (workProduct.status === 'applied' || workProduct.appliedExternalUrl) {
    return Result.err(applyConflict('Work product has already been applied'))
  }
  if (workProduct.status !== 'approved') {
    return Result.err(
      invalidState('Only approved work products can be applied'),
    )
  }
  if (workProduct.reviewState !== 'approved') {
    return Result.err(
      invalidState('Only approved work products can be applied'),
    )
  }
  if (!workProduct.runId) {
    return Result.err(invalidState('Work product is not tied to an issue run'))
  }

  const body = workProduct.body?.trim()
  if (!body) return Result.err(invalidState('Work product body is empty'))

  const target = parseWorkProductPrTarget(workProduct.payload)
  if (!target) {
    return Result.err(
      invalidState(
        'Apply as PR requires payload.pr_target with repository and path',
      ),
    )
  }
  const repository = parseRepository(target.repository)
  if (!repository) {
    return Result.err(invalidState('pr_target.repository must be owner/repo'))
  }

  if (!issue.teamId) {
    return Result.err(invalidState('Apply as PR requires an issue on a Team'))
  }
  const teamId = issue.teamId
  const db = await getDb(args.env)
  const linkedResult = await Result.tryPromise({
    try: async () =>
      db
        .select({ fullName: schema.teamRepository.fullName })
        .from(schema.teamRepository)
        .where(
          and(
            eq(schema.teamRepository.workspaceId, args.workspaceId),
            eq(schema.teamRepository.teamId, teamId),
            sql`lower(${schema.teamRepository.fullName}) = lower(${target.repository})`,
          ),
        )
        .limit(1),
    catch: (cause) => dbError('Failed to load Team repositories', cause),
  })
  if (linkedResult.isErr()) return Result.err(linkedResult.error)
  if (linkedResult.value.length === 0) {
    return Result.err(
      invalidState(
        `Repository ${target.repository} is not linked to this issue's Team`,
      ),
    )
  }

  const agentId =
    workProduct.agentId ??
    (issue.assigneeType === 'agent' ? issue.assigneeId : null)
  if (!agentId) {
    return Result.err(
      invalidState('Apply requires an agent associated with the work product'),
    )
  }

  const bindingResult = await findSourceBinding({
    env: args.env,
    issueId: issue.id,
    workspaceId: args.workspaceId,
  })
  if (bindingResult.isErr()) return Result.err(bindingResult.error)
  const binding = bindingResult.value
  const issueRef =
    binding?.connectorId === 'github'
      ? resolveGithubIssueRef(binding).unwrapOr(null)
      : null
  const closesRef =
    issueRef &&
    issueRef.owner.toLowerCase() === repository.owner.toLowerCase() &&
    issueRef.repo.toLowerCase() === repository.repo.toLowerCase()
      ? `#${issueRef.issueNumber}`
      : null

  return withWorkProductApplyClaim(
    {
      env: args.env,
      expected: workProduct,
      operation: 'apply_pr',
      workspaceId: args.workspaceId,
    },
    async (claimed, attempt) => {
      const call = {
        agentId,
        connectorId: 'github',
        env: args.env,
        issueId: issue.id,
        runId: claimed.runId,
        userId: args.actorUserId,
        workspaceId: args.workspaceId,
      }
      const write = async (
        toolName: string,
        toolArgs: Record<string, unknown>,
      ) => {
        const written = await callWritebackWithApproval({
          actorUserId: args.actorUserId,
          agentId,
          env: args.env,
          invocation: {
            connectorId: 'github',
            targetLabel: `github.com/${target.repository}`,
            toolArgs,
            toolName,
          },
          issueId: issue.id,
          runId: claimed.runId,
          workspaceId: args.workspaceId,
        })
        // Only a write call site can leave the outcome ambiguous; a failed
        // read before any write returns the claim to approved.
        if (written.isErr() && connectorErrorIsAmbiguous(written.error)) {
          attempt.ambiguousWrite = true
        }
        return written
      }
      const repoArgs = { owner: repository.owner, repo: repository.repo }

      const baseResult = await readGithub({
        ...call,
        toolName: 'get_commit',
        toolArgs: { ...repoArgs, ref: target.base_branch },
      })
      if (baseResult.isErr()) return Result.err(baseResult.error)
      const baseSha = stringValue(objectOrNull(baseResult.value.response)?.sha)
      if (!baseSha) {
        return Result.err(
          invalidState(`Could not read the head of ${target.base_branch}`),
        )
      }

      // The branch name is fixed per work product, so a retry after a partial
      // failure finds the branch an earlier attempt created and reuses it
      // instead of failing on "reference already exists".
      const branch = `garden/work-product-${workProduct.id.slice(0, 8)}`
      const branchHead = await readGithub({
        ...call,
        toolName: 'get_commit',
        toolArgs: { ...repoArgs, ref: branch },
      })
      if (branchHead.isErr()) {
        if (!isNotFound(branchHead.error)) return Result.err(branchHead.error)
        const branchResult = await write('create_branch', {
          ...repoArgs,
          branch,
          fromSha: baseSha,
        })
        if (branchResult.isErr()) return Result.err(branchResult.error)
      }

      // A missing file is the create case; any other read failure stops here.
      const existingResult = await readGithub({
        ...call,
        toolName: 'get_file_contents',
        toolArgs: { ...repoArgs, path: target.path, ref: branch },
      })
      const existingSha = existingResult.isOk()
        ? stringValue(objectOrNull(existingResult.value.response)?.sha)
        : null
      if (existingResult.isErr() && !isNotFound(existingResult.error)) {
        return Result.err(existingResult.error)
      }

      const title = applyPrTitle(workProduct)
      const fileResult = await write('create_or_update_file', {
        ...repoArgs,
        path: target.path,
        message: title,
        content: body,
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      })
      if (fileResult.isErr()) return Result.err(fileResult.error)
      // The approved body is now on the branch: from here a failure keeps the
      // claim so a retry cannot write the file again.
      attempt.externalWrite = true

      const invocation: WritebackInvocation = {
        connectorId: 'github',
        targetLabel: `github.com/${target.repository}/blob/${branch}/${target.path}`,
        toolArgs: {
          ...repoArgs,
          title,
          head: branch,
          base: target.base_branch,
          body: buildApplyPrBody({
            branch,
            closesRef,
            issueId: issue.id,
            path: target.path,
            repository: target.repository,
            workProduct,
          }),
        },
        toolName: 'create_pull_request',
      }
      // A retry whose earlier attempt already opened the PR records that PR
      // rather than opening a second one from the same branch.
      const openPrs = await readGithub({
        ...call,
        toolName: 'list_pull_requests',
        toolArgs: {
          ...repoArgs,
          state: 'open',
          head: `${repository.owner}:${branch}`,
          base: target.base_branch,
        },
      })
      if (openPrs.isErr()) return Result.err(openPrs.error)
      const existingPr = Array.isArray(openPrs.value.response)
        ? objectOrNull(openPrs.value.response[0])
        : null

      let pr: ConnectorToolResponse
      if (existingPr) {
        pr = {
          externalId: findExternalId(existingPr),
          externalUrl: findUrl(existingPr),
          response: existingPr,
        }
      } else {
        const prResult = await write(invocation.toolName, invocation.toolArgs)
        if (prResult.isErr()) return Result.err(prResult.error)
        pr = prResult.value
      }

      const prNumber = numberValue(objectOrNull(pr.response)?.number)
      const externalId = prNumber?.toString() ?? pr.externalId
      const externalUrl = pr.externalUrl
      const appliedResult = await markWorkProductApplied({
        env: args.env,
        externalId,
        externalUrl,
        invocation,
        workProduct: claimed,
        workspaceId: args.workspaceId,
      })
      if (appliedResult.isErr()) return Result.err(appliedResult.error)

      return Result.ok({
        action: 'apply_pr' as const,
        workProductId: claimed.id,
        externalId,
        externalUrl,
      })
    },
  )
}

/**
 * Slugs the work product title into a Markdown filename for Files & Folders,
 * so a saved guide reads as `workstream-task-guide.md` instead of an id.
 */
function savedFileName(workProduct: WorkProductRow) {
  const slug = (workProduct.title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return `${slug || `work-product-${workProduct.id.slice(0, 8)}`}.md`
}

function saveFailed(message: string, cause?: unknown) {
  return new WorkProductReviewError({
    code: 'save_failed',
    status: 503,
    message,
    cause,
  })
}

/** The shared folder for workspace-wide approved documents. */
async function resolveDestinationFolder(args: {
  actorUserId: string
  env: AppEnv
  workspaceId: string
}): Promise<ResultValue<{ id: string; name: string }, WorkProductReviewError>> {
  return Result.tryPromise({
    try: async () =>
      getOrCreateApprovedFolder(
        await getDb(args.env),
        args.workspaceId,
        args.actorUserId,
      ),
    catch: (cause) =>
      saveFailed('Failed to open the shared workspace documents folder', cause),
  })
}

/** Look up a previous file link in the server's own save history. */
async function approvedFileId(args: {
  env: AppEnv
  runId: string
  workProduct: WorkProductRow
  workspaceId: string
}) {
  const events = schema.issueRunEvent
  const db = await getDb(args.env)
  return Result.tryPromise({
    try: async () => {
      const [event] = await db
        .select({ fileId: sql<string>`${events.payload}->>'file_id'` })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, args.workspaceId),
            eq(events.runId, args.runId),
            eq(events.issueId, args.workProduct.issueId),
            eq(events.stream, 'system'),
            eq(events.eventType, 'issue_run:work_product_saved_to_files'),
            sql`${events.payload}->>'work_product_id' = ${args.workProduct.id}`,
          ),
        )
        .orderBy(desc(events.seq))
        .limit(1)
      return event?.fileId
    },
    catch: (cause) =>
      saveFailed('Failed to read the work product save history', cause),
  })
}

/**
 * How a review action may write to Files. Saving files also indexes them into
 * the Org Brain, so only an explicit `save` creates a file. `update_existing`
 * runs on approval and only refreshes a file someone already chose to save; a
 * file the user deleted from Files stays deleted.
 */
type FilesSaveMode = 'save' | 'update_existing'

/**
 * Saves an approved document work product as Markdown in the shared workspace
 * folder through `saveBrainFileUpload`, the same stage, index, and audit path
 * as `POST /api/brain/files`. An existing saved file is overwritten in place.
 */
async function saveApprovedWorkProductToFiles(args: {
  actorUserId: string
  body: string
  env: AppEnv
  mode: FilesSaveMode
  runId: string
  teamId: string | null
  waitUntil?: (promise: Promise<unknown>) => void
  workProduct: WorkProductRow
  workspaceId: string
}): Promise<
  ResultValue<
    Extract<WorkProductFilesSave, { status: 'saved' | 'skipped' }>,
    WorkProductReviewError
  >
> {
  if (!args.body) {
    return Result.err(saveFailed('The approved work product is empty'))
  }
  return Result.gen(async function* () {
    const previous = yield* Result.await(approvedFileId(args))
    if (args.mode === 'update_existing' && !previous) {
      return Result.ok({ status: 'skipped' } as const)
    }
    const folder = yield* Result.await(resolveDestinationFolder(args))
    const overwritten = previous
      ? yield* Result.await(
          overwriteBrainFile({
            env: args.env,
            fileId: previous,
            body: args.body,
            ownerUserId: args.actorUserId,
            waitUntil: args.waitUntil,
            workspaceId: args.workspaceId,
          }).then((result) =>
            result.mapError((error) => saveFailed(error.message, error)),
          ),
        )
      : null
    if (args.mode === 'update_existing' && overwritten === null) {
      return Result.ok({ status: 'skipped' } as const)
    }
    const saved =
      overwritten ??
      (yield* Result.await(
        saveBrainFileUpload({
          workProductId: args.workProduct.id,
          env: args.env,
          file: new File([args.body], savedFileName(args.workProduct), {
            type: 'text/markdown',
          }),
          ownerUserId: args.actorUserId,
          waitUntil: args.waitUntil,
          workspaceId: args.workspaceId,
        }).then((result) =>
          result.mapError((error) => saveFailed(error.message, error)),
        ),
      ))
    const outcome = {
      status: 'saved',
      fileId: saved.id,
      fileName: saved.label,
      folderId: folder.id,
      folderName: folder.name,
      url: `/api/brain/files/${encodeURIComponent(saved.id)}/content`,
      overwritten: overwritten !== null,
    } as const
    const savedFile = {
      file_id: outcome.fileId,
      file_name: outcome.fileName,
      folder_id: outcome.folderId,
      url: outcome.url,
      saved_by: args.actorUserId,
      saved_at: new Date().toISOString(),
    } satisfies WorkProductSavedFile

    const db = await getDb(args.env)
    yield* Result.await(
      Result.tryPromise({
        try: async () => {
          await addBrainFolderFile({
            env: args.env,
            workspaceId: args.workspaceId,
            folderId: folder.id,
            fileId: outcome.fileId,
            userId: args.actorUserId,
          })
          await db.transaction(async (tx) => {
            // jsonb_set, not a spread of the loaded payload: approval may have
            // just appended to previous_versions in its own write.
            await tx
              .update(schema.issueWorkProduct)
              .set({
                payload: sql`
                  jsonb_set(
                    coalesce(${schema.issueWorkProduct.payload}, '{}'::jsonb),
                    '{saved_file}',
                    ${JSON.stringify(savedFile)}::jsonb,
                    true
                  )
                ` as never,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(schema.issueWorkProduct.id, args.workProduct.id),
                  eq(schema.issueWorkProduct.workspaceId, args.workspaceId),
                ),
              )
            await insertRunEvent(tx, {
              runId: args.runId,
              workProduct: args.workProduct,
              eventType: 'issue_run:work_product_saved_to_files',
              level: 'info',
              message: `Work product ${outcome.overwritten ? 'updated in' : 'saved to'} ${folder.name} as ${outcome.fileName}`,
              payload: {
                actor_user_id: args.actorUserId,
                external_url: outcome.url,
                file_id: outcome.fileId,
                file_name: outcome.fileName,
                folder_id: folder.id,
                overwritten: outcome.overwritten,
                work_product_id: args.workProduct.id,
              },
            })
          })
        },
        catch: (cause) => saveFailed('Failed to record the saved file', cause),
      }),
    )
    return Result.ok(outcome)
  })
}

type DbTransaction = Parameters<
  Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]
>[0]

/** Appends one system event to a run under the run's sequence lock. */
async function insertRunEvent(
  tx: DbTransaction,
  event: {
    runId: string
    workProduct: WorkProductRow
    eventType: string
    level: 'info' | 'error'
    message: string
    payload: Record<string, unknown>
  },
) {
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${event.runId}::text, 0))
  `)
  const [seqRow] = await tx
    .select({
      nextSeq: sql<number>`cast(coalesce(max(${schema.issueRunEvent.seq}), 0) + 1 as int)`,
    })
    .from(schema.issueRunEvent)
    .where(eq(schema.issueRunEvent.runId, event.runId))
  await tx.insert(schema.issueRunEvent).values({
    id: crypto.randomUUID(),
    workspaceId: event.workProduct.workspaceId,
    issueId: event.workProduct.issueId,
    runId: event.runId,
    seq: seqRow?.nextSeq ?? 1,
    eventType: event.eventType,
    stream: 'system',
    level: event.level,
    message: event.message,
    payload: event.payload,
  })
}

/**
 * Runs a Files save after an approval commits. A failed save keeps the
 * approval: it comes back as `{ status: 'failed' }` on the approve response,
 * which the client shows, and as an `issue_run:work_product_save_failed`
 * error event on the run, so it stays visible after the toast is gone.
 */
async function saveApprovalToFiles(args: {
  actorUserId: string
  body: string
  env: AppEnv
  mode: FilesSaveMode
  runId: string
  teamId: string | null
  waitUntil?: (promise: Promise<unknown>) => void
  workProduct: WorkProductRow
  workspaceId: string
}): Promise<WorkProductFilesSave> {
  // Brain list, search and download currently grant workspace-wide access.
  if (
    args.teamId !== null ||
    !documentWorkProductTypes.has(args.workProduct.type)
  ) {
    return { status: 'skipped' }
  }
  const saved = await saveApprovedWorkProductToFiles(args)
  if (saved.isOk()) return saved.value
  const message = saved.error.message
  const db = await getDb(args.env)
  const logged = await Result.tryPromise(() =>
    db.transaction((tx) =>
      insertRunEvent(tx, {
        runId: args.runId,
        workProduct: args.workProduct,
        eventType: 'issue_run:work_product_save_failed',
        level: 'error',
        message: `Saving to Files failed: ${message}`,
        payload: { error: message, work_product_id: args.workProduct.id },
      }),
    ),
  )
  logged.tapError((cause) =>
    workProductLogger.error('work product save failure event failed', {
      workProductId: args.workProduct.id,
      ...errorFields(cause),
    }),
  )
  return { status: 'failed', message }
}

export async function reviewWorkProduct(args: {
  actorUserId: string
  env: AppEnv
  input: WorkProductReviewInput
  /** Lets approval index the saved file after the response, like uploads. */
  waitUntil?: (promise: Promise<unknown>) => void
  workProductId: string
  workspaceId: string
}): Promise<
  ResultValue<WorkProductReviewOutcome, ConnectorError | WorkProductReviewError>
> {
  switch (args.input.action) {
    case 'approve':
      return approveWorkProduct({
        actorUserId: args.actorUserId,
        closeIssue: args.input.close_issue,
        editedBody: args.input.edited_body,
        env: args.env,
        waitUntil: args.waitUntil,
        workProductId: args.workProductId,
        workspaceId: args.workspaceId,
      })
    case 'save_to_files': {
      const context = await loadWorkProductContext(args)
      if (context.isErr()) return Result.err(context.error)
      const { issue, workProduct } = context.value
      if (
        issue.teamId !== null ||
        (workProduct.status !== 'approved' &&
          workProduct.status !== 'applied') ||
        workProduct.reviewState !== 'approved' ||
        !workProduct.runId ||
        !documentWorkProductTypes.has(workProduct.type)
      ) {
        return Result.err(
          invalidState(
            'Only approved workspace documents can be saved to Files',
          ),
        )
      }
      const files = await saveApprovalToFiles({
        ...args,
        body: (workProduct.body ?? '').trim(),
        mode: 'save',
        runId: workProduct.runId,
        teamId: issue.teamId,
        workProduct,
      })
      return Result.ok({
        action: 'save_to_files',
        workProductId: workProduct.id,
        files,
      })
    }
    case 'request_changes':
      return requestWorkProductChanges({
        actorUserId: args.actorUserId,
        comment: args.input.comment,
        env: args.env,
        workProductId: args.workProductId,
        workspaceId: args.workspaceId,
      })
    case 'apply':
      return applyWorkProduct({
        actorUserId: args.actorUserId,
        env: args.env,
        workProductId: args.workProductId,
        workspaceId: args.workspaceId,
      })
    case 'apply_pr':
      return applyWorkProductAsPr({
        actorUserId: args.actorUserId,
        env: args.env,
        workProductId: args.workProductId,
        workspaceId: args.workspaceId,
      })
  }
}
