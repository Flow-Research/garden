import { and, eq } from 'drizzle-orm'
import { Result, TaggedError } from 'better-result'
import { createLogger } from '@garden/observability/console'
import type { GardenAuth, GardenAuthSession } from '@/lib/server/context'
import { schema, type Db } from '@/lib/server/db'
import { toInvitation } from '@/lib/server/control-plane'
import { joinInvitationTeams } from '@/lib/server/invitation-teams'
import {
  invitationUnavailableMessages,
  type InvitationAutoAcceptResult,
  type InvitationUnavailableReason,
} from '@/lib/invitation-flow'

const logger = createLogger('invitations')

class InvitationAcceptError extends TaggedError('InvitationAcceptError')<{
  cause: unknown
  message: string
}>() {}

/**
 * Finds existing organization membership before or after Better Auth invite
 * acceptance. PostHog showed duplicate `member` inserts from `/invitations/*`:
 * Better Auth updates an invite to accepted, then inserts a member, so a repeat
 * accept can throw on Garden's unique organization/user index. Keeping this
 * lookup local makes invite accept idempotent while still using Better Auth for
 * normal session cookie updates. References: Better Auth `acceptInvitation` in
 * `crud-invites.mjs` and better-result Result docs.
 */
async function findInvitationMembership(args: {
  db: Db
  organizationId: string
  userId: string
}) {
  const [membership] = await args.db
    .select({ organizationId: schema.member.organizationId })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, args.organizationId),
        eq(schema.member.userId, args.userId),
      ),
    )
    .limit(1)

  return membership ?? null
}

/**
 * Marks an invite consumed when membership already exists. Better Auth accepts
 * pending invites by mutating invitation status before inserting `member`; when
 * the member already exists, that insert can 500 and leave product UX broken.
 * This helper preserves the intended after-state for repeat clicks and races:
 * invitation is accepted, active organization is refreshed, and the route can
 * redirect to the workspace instead of showing an error. The status update is
 * restricted to rows still `pending` so a concurrent cancelInvitation can never
 * be resurrected back to accepted by this recovery path.
 */
async function activateExistingInvitationMembership(args: {
  auth: GardenAuth
  db: Db
  headers: Headers
  invitationId: string
  organizationId: string
  forwardResponseHeaders?: (headers: Headers) => void
}) {
  await args.db
    .update(schema.invitation)
    .set({ status: 'accepted' })
    .where(
      and(
        eq(schema.invitation.id, args.invitationId),
        eq(schema.invitation.status, 'pending'),
      ),
    )

  await activateWorkspace(args)
}

/** Sets Better Auth's active org and forwards the refreshed session cookie (server-side auth.api calls don't reach the browser otherwise). */
async function activateWorkspace(args: {
  auth: GardenAuth
  headers: Headers
  organizationId: string
  forwardResponseHeaders?: (headers: Headers) => void
}) {
  const result = await Result.tryPromise({
    try: async () =>
      (await args.auth.api.setActiveOrganization({
        headers: args.headers,
        body: { organizationId: args.organizationId },
        returnHeaders: true,
      })) as { headers: Headers; response: unknown },
    catch: (cause) => cause,
  })

  if (result.isErr()) {
    logger.error('invitation.activate_workspace_failed', {
      organizationId: args.organizationId,
      errorMessage:
        result.error instanceof Error
          ? result.error.message
          : String(result.error),
    })
    return
  }

  if (result.value.headers.getSetCookie().length > 0) {
    args.forwardResponseHeaders?.(result.value.headers)
  }
}

/**
 * Adds the accepted invitee to the invite's Teams. Before this, accepting an
 * invite created only the workspace membership, so new members landed on an
 * empty board. A Team write failure must not undo the join: the person is
 * already a workspace member, so this logs a structured error and returns.
 * A canceled or rejected invite adds no Teams, even when the person reached
 * the workspace another way.
 */
async function joinTeamsAfterAccept(args: {
  db: Db
  invitationId: string
  invitationStatus: string
  organizationId: string
  userId: string
}) {
  if (
    args.invitationStatus === 'canceled' ||
    args.invitationStatus === 'rejected'
  ) {
    return
  }
  const result = await joinInvitationTeams(args)
  if (result.isErr()) {
    logger.error('invitation.join_teams_failed', {
      invitationId: args.invitationId,
      organizationId: args.organizationId,
      userId: args.userId,
      errorMessage:
        result.error.cause instanceof Error
          ? result.error.cause.message
          : result.error.message,
    })
  }
}

/** Reads the machine code Better Auth attaches to thrown APIErrors. */
function readApiErrorCode(cause: unknown) {
  if (cause && typeof cause === 'object' && 'body' in cause) {
    const body = (cause as { body?: { code?: unknown } }).body
    if (body && typeof body.code === 'string') return body.code
  }
  return undefined
}

/**
 * Maps Better Auth accept failures to product outcomes. Source of codes:
 * better-auth 1.7.16 organization error-codes.mjs and the acceptInvitation
 * route in crud-invites.mjs.
 */
function reasonFromAcceptError(cause: unknown): InvitationUnavailableReason {
  switch (readApiErrorCode(cause)) {
    case 'INVITATION_NOT_FOUND':
      return 'not_found'
    case 'ORGANIZATION_MEMBERSHIP_LIMIT_REACHED':
      return 'workspace_full'
    case 'EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION':
      return 'email_unverified'
    default:
      return 'temporary'
  }
}

/**
 * Core invite acceptance, exported so integration tests can drive it with a
 * real Better Auth instance and session cookie against isolated Postgres.
 * Order matters: membership is checked before invitation status so repeat
 * clicks on an already-accepted link reopen the workspace instead of failing,
 * while canceled/expired invites still stop sessions that never joined.
 *
 * A matching-email session must have a confirmed address before the invite is
 * consumed. Without that gate, pre-registering someone else's email and
 * clicking their invite link joined the workspace on an address the person did
 * not control. See `docs/concepts/features/account-verification.md`.
 */
export async function acceptInvitationWithSession(args: {
  auth: GardenAuth
  db: Db
  requestHeaders: Headers
  session: NonNullable<GardenAuthSession>
  invitationId: string
  forwardResponseHeaders?: (headers: Headers) => void
}): Promise<InvitationAutoAcceptResult> {
  const { db, session } = args
  const [row] = await db
    .select({
      invitation: schema.invitation,
      organizationName: schema.organization.name,
    })
    .from(schema.invitation)
    .leftJoin(
      schema.organization,
      eq(schema.organization.id, schema.invitation.organizationId),
    )
    .where(eq(schema.invitation.id, args.invitationId))
    .limit(1)

  if (!row) {
    return {
      status: 'unavailable',
      reason: 'not_found',
      message: invitationUnavailableMessages.not_found,
    }
  }

  const invitation = toInvitation({
    ...row.invitation,
    organizationName: row.organizationName,
  })

  if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
    return {
      status: 'email_mismatch',
      invitationEmail: invitation.email,
      organizationName: invitation.organizationName,
      sessionEmail: session.user.email,
    }
  }

  if (!session.user.emailVerified) {
    return {
      status: 'unavailable',
      reason: 'email_unverified',
      message: invitationUnavailableMessages.email_unverified,
    }
  }

  const existingMembership = await findInvitationMembership({
    db,
    organizationId: invitation.organizationId,
    userId: session.user.id,
  })

  if (existingMembership) {
    await activateExistingInvitationMembership({
      auth: args.auth,
      db,
      headers: args.requestHeaders,
      invitationId: args.invitationId,
      organizationId: invitation.organizationId,
      forwardResponseHeaders: args.forwardResponseHeaders,
    })

    await joinTeamsAfterAccept({
      db,
      invitationId: args.invitationId,
      invitationStatus: invitation.status,
      organizationId: invitation.organizationId,
      userId: session.user.id,
    })

    return {
      status: 'accepted',
      workspaceId: invitation.organizationId,
    }
  }

  if (invitation.status !== 'pending') {
    const reason =
      invitation.status === 'accepted'
        ? 'used'
        : invitation.status === 'canceled'
          ? 'canceled'
          : 'rejected'
    return {
      status: 'unavailable',
      reason,
      message: invitationUnavailableMessages[reason],
    }
  }

  if (new Date(invitation.expiresAt).getTime() <= Date.now()) {
    return {
      status: 'unavailable',
      reason: 'expired',
      message: invitationUnavailableMessages.expired,
    }
  }

  const acceptResult = await Result.tryPromise({
    try: async () =>
      (await args.auth.api.acceptInvitation({
        headers: args.requestHeaders,
        body: {
          invitationId: args.invitationId,
        },
      })) as { member: { organizationId: string } },
    catch: (cause) =>
      new InvitationAcceptError({
        cause,
        message:
          cause instanceof Error
            ? cause.message
            : 'Failed to accept invitation.',
      }),
  })

  return await acceptResult.match({
    ok: async (result): Promise<InvitationAutoAcceptResult> => {
      await activateWorkspace({
        auth: args.auth,
        headers: args.requestHeaders,
        organizationId: result.member.organizationId,
        forwardResponseHeaders: args.forwardResponseHeaders,
      })

      await joinTeamsAfterAccept({
        db,
        invitationId: args.invitationId,
        invitationStatus: invitation.status,
        organizationId: invitation.organizationId,
        userId: session.user.id,
      })

      return {
        status: 'accepted' as const,
        workspaceId: result.member.organizationId,
      }
    },
    err: async (error): Promise<InvitationAutoAcceptResult> => {
      const recoveredMembership = await findInvitationMembership({
        db,
        organizationId: invitation.organizationId,
        userId: session.user.id,
      })

      if (recoveredMembership) {
        await activateExistingInvitationMembership({
          auth: args.auth,
          db,
          headers: args.requestHeaders,
          invitationId: args.invitationId,
          organizationId: invitation.organizationId,
          forwardResponseHeaders: args.forwardResponseHeaders,
        })

        await joinTeamsAfterAccept({
          db,
          invitationId: args.invitationId,
          invitationStatus: invitation.status,
          organizationId: invitation.organizationId,
          userId: session.user.id,
        })

        return {
          status: 'accepted' as const,
          workspaceId: invitation.organizationId,
        }
      }

      const reason = reasonFromAcceptError(error.cause)
      logger.error('invitation.accept_failed', {
        invitationId: args.invitationId,
        organizationId: invitation.organizationId,
        reason,
        errorMessage: error.message,
        errorCode: readApiErrorCode(error.cause) ?? null,
      })

      return {
        status: 'unavailable' as const,
        reason,
        message: invitationUnavailableMessages[reason],
      }
    },
  })
}
