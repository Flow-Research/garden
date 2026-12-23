import { schema, type GardenDatabase } from '@garden/db'
import { DEFAULT_AGENT_PERMISSIONS } from '@garden/core/agents/permissions'
import { and, eq, inArray, isNull, like, or, sql } from 'drizzle-orm'
import { EvalTargetRefused } from './database-identity.ts'
import type { trialIdentity } from './trial-identity.ts'
import {
  EVAL_WORKSPACE_SLUG,
  EVAL_WORKSPACE_SLUG_PREFIX,
} from '../../../deploy-targets.mjs'

type ResetTransaction = Parameters<
  Parameters<GardenDatabase['transaction']>[0]
>[0]
type ResetDatabase = GardenDatabase | ResetTransaction
type Trial = ReturnType<typeof trialIdentity>

/**
 * The starting states a task can ask the reset for, by agent permissions.
 * Garden's run authority refuses null permissions, so
 * `agent_without_permissions` makes every issue run crash before it starts.
 */
const seedPermissions = {
  default: DEFAULT_AGENT_PERMISSIONS,
  agent_without_permissions: null,
}

export type EvalSeed = keyof typeof seedPermissions

export function isEvalSeed(value: string): value is EvalSeed {
  return Object.hasOwn(seedPermissions, value)
}

const evalSlug = or(
  eq(schema.organization.slug, EVAL_WORKSPACE_SLUG),
  like(schema.organization.slug, EVAL_WORKSPACE_SLUG_PREFIX + '%'),
)

function workspaceIds(db: ResetDatabase) {
  return db
    .select({ id: schema.organization.id })
    .from(schema.organization)
    .where(evalSlug)
}

function evalAgentDependencies(db: ResetDatabase) {
  const ids = db
    .select({ id: schema.agent.id })
    .from(schema.agent)
    .where(inArray(schema.agent.workspaceId, workspaceIds(db)))
  return {
    proposals: or(
      inArray(schema.agentProposalRequest.agentId, ids),
      inArray(schema.agentProposalRequest.pendingAgentId, ids),
    ),
    permissionGrants: inArray(schema.permissionGrant.agentId, ids),
    connectionGrants: inArray(schema.connectionGrant.agentId, ids),
    permissionRequests: inArray(schema.permissionRequest.agentId, ids),
    invocations: inArray(schema.invocationLog.agentId, ids),
  }
}

function documentIds(db: ResetDatabase) {
  return db
    .select({ id: schema.document.id })
    .from(schema.document)
    .where(inArray(schema.document.workspaceId, workspaceIds(db)))
}

/** Finds the eval account before any stores can be wiped. */
export async function evalOwnerId(db: ResetDatabase, email: string) {
  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email))
    .limit(1)
  if (!owner) {
    throw new EvalTargetRefused({
      check: 'eval_owner',
      message: 'Create the configured eval account before running the reset.',
    })
  }
  return owner.id
}

/** Counts explicitly deleted rows and key records removed by cascade. */
export async function countPostgres(db: ResetDatabase) {
  const ids = workspaceIds(db)
  const dependencies = evalAgentDependencies(db)
  return {
    organization: await db.$count(schema.organization, evalSlug),
    brain_retrieval: await db.$count(
      schema.brainRetrieval,
      inArray(schema.brainRetrieval.workspaceId, ids),
    ),
    brain_write_proposal: await db.$count(
      schema.brainWriteProposal,
      inArray(schema.brainWriteProposal.workspaceId, ids),
    ),
    document_version: await db.$count(
      schema.documentVersion,
      inArray(schema.documentVersion.documentId, documentIds(db)),
    ),
    document: await db.$count(
      schema.document,
      inArray(schema.document.workspaceId, ids),
    ),
    agent_proposal_request: await db.$count(
      schema.agentProposalRequest,
      dependencies.proposals,
    ),
    permission_grant: await db.$count(
      schema.permissionGrant,
      dependencies.permissionGrants,
    ),
    connection_grant: await db.$count(
      schema.connectionGrant,
      dependencies.connectionGrants,
    ),
    permission_request: await db.$count(
      schema.permissionRequest,
      dependencies.permissionRequests,
    ),
    invocation_log: await db.$count(
      schema.invocationLog,
      dependencies.invocations,
    ),
    issue: await db.$count(
      schema.issue,
      inArray(schema.issue.workspaceId, ids),
    ),
    chat_thread: await db.$count(
      schema.chatThread,
      inArray(schema.chatThread.workspaceId, ids),
    ),
    member: await db.$count(
      schema.member,
      inArray(schema.member.organizationId, ids),
    ),
    agent: await db.$count(
      schema.agent,
      inArray(schema.agent.workspaceId, ids),
    ),
  }
}

/** Refuses overlapping reset commands and prevents concurrent workspace writes. */
export async function lockReset(tx: ResetTransaction) {
  const lock = await tx.execute<{ acquired: boolean }>(
    sql`select pg_try_advisory_xact_lock(1421302714, 1) as acquired`,
  )
  if (!lock.rows[0]?.acquired) {
    throw new EvalTargetRefused({
      check: 'reset_lock',
      message: 'An eval reset is already running.',
    })
  }
  await tx.execute(
    sql`lock table ${schema.organization} in share row exclusive mode`,
  )
}

/** Deletes eval workspaces and the rows that would block their cascades. */
export async function wipePostgres(tx: ResetTransaction) {
  const ids = workspaceIds(tx)
  await tx
    .delete(schema.brainRetrieval)
    .where(inArray(schema.brainRetrieval.workspaceId, ids))
  await tx
    .delete(schema.brainWriteProposal)
    .where(inArray(schema.brainWriteProposal.workspaceId, ids))
  await tx
    .delete(schema.documentVersion)
    .where(inArray(schema.documentVersion.documentId, documentIds(tx)))
  const dependencies = evalAgentDependencies(tx)
  await tx.delete(schema.agentProposalRequest).where(dependencies.proposals)
  await tx.delete(schema.permissionGrant).where(dependencies.permissionGrants)
  await tx.delete(schema.connectionGrant).where(dependencies.connectionGrants)
  await tx
    .delete(schema.permissionRequest)
    .where(dependencies.permissionRequests)
  await tx.delete(schema.invocationLog).where(dependencies.invocations)
  // issue and automation reference team and project with RESTRICT foreign
  // keys, which Postgres checks mid-cascade. Deleting them first keeps the
  // organization delete independent of cascade order.
  await tx.delete(schema.issue).where(inArray(schema.issue.workspaceId, ids))
  await tx
    .delete(schema.automation)
    .where(inArray(schema.automation.workspaceId, ids))
  await tx.delete(schema.organization).where(evalSlug)
}

/** Seeds a trial workspace and verifies its owner and agent for the seed. */
export async function seedPostgres(
  tx: ResetTransaction,
  trial: Trial,
  ownerId: string,
  seed: EvalSeed = 'default',
) {
  const permissions = seedPermissions[seed]
  await tx.insert(schema.organization).values({
    id: trial.workspaceId,
    slug: trial.workspaceSlug,
    name: 'Garden Eval',
  })
  await tx.insert(schema.member).values({
    organizationId: trial.workspaceId,
    userId: ownerId,
    role: 'owner',
  })
  await tx.insert(schema.agent).values({
    id: trial.agentId,
    workspaceId: trial.workspaceId,
    ownerUserId: ownerId,
    hostName: trial.agentId,
    name: 'Garden Eval Agent',
    isDefault: true,
    permissions,
  })

  const owners = await tx.$count(
    schema.member,
    and(
      eq(schema.member.organizationId, trial.workspaceId),
      eq(schema.member.userId, ownerId),
      eq(schema.member.role, 'owner'),
    ),
  )
  const agents = await tx.$count(
    schema.agent,
    and(
      eq(schema.agent.workspaceId, trial.workspaceId),
      eq(schema.agent.ownerUserId, ownerId),
      eq(schema.agent.id, trial.agentId),
      eq(schema.agent.isDefault, true),
      permissions === null
        ? isNull(schema.agent.permissions)
        : eq(schema.agent.permissions, permissions),
    ),
  )
  const counts = await countPostgres(tx)
  if (
    owners !== 1 ||
    agents !== 1 ||
    counts.organization !== 1 ||
    counts.member !== 1 ||
    counts.agent !== 1
  ) {
    throw new Error('Eval Postgres seed did not match the expected rows.')
  }
}
