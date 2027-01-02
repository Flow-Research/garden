import { Result } from 'better-result'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { sendIssueAssignmentEmail } from '@/lib/server/email/issue-assignment'
import { appEnv } from '@/lib/server/env'
import {
  parseJsonBody,
  updateIssueBodySchema,
} from '@/lib/server/validation/issues'
import {
  badRequest,
  getWorkspaceIssuePrefix,
  notFound,
  toIssue,
  toIssueReaction,
} from '@/lib/server/control-plane'
import {
  requireWorkspacePermission,
  workspacePermissions,
} from '@/lib/server/workspace-permissions'
import { publishWorkspaceEvent } from '@/lib/server/realtime'
import { applyIssueMutationSideEffects } from '@/lib/server/issue-mutation-effects'
import {
  parentTeamMismatch,
  requireIssueAccess,
  requireParentIssue,
} from '@/lib/server/issue-access'
import {
  isWorkspaceManager,
  requireTeamAccess,
  teamError,
} from '@/lib/server/team-access'
import {
  isProjectReferenceError,
  isWorkspaceProject,
  isWorkspaceParticipant,
} from '@/lib/server/workspace-refs'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import {
  addIssueSubscriberRows,
  assigneeToSubscriberType,
  deleteIssueRow,
  getOrganizationName,
  getUserEmail,
  isTeamAssigneeMember,
  listIssueReactionRows,
  updateIssueRow,
  upsertIssueAssignmentInboxItem,
  type IssueRowUpdate,
} from '@/lib/server/queries/issues'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'issues-api',
})

export const Route = createFileRoute('/api/issues/$id')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const access = await requireIssueAccess(appContext, params.id)
        if (access instanceof Response) return access
        const issuePrefix = await getWorkspaceIssuePrefix(
          access.db,
          access.issue.workspaceId,
        )
        const reactionRows = await listIssueReactionRows(
          access.db,
          access.issue.id,
        )
        const reactions = reactionRows.map((row) =>
          toIssueReaction({ ...row, issueId: access.issue.id }),
        )
        return Response.json(toIssue(access.issue, { issuePrefix, reactions }))
      },
      PUT: async ({ context, request, params }) => {
        const appContext = requireAppRequestContext(context)
        const bodyResult = await parseJsonBody(
          request,
          updateIssueBodySchema,
          'Invalid issue payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value

        const access = await requireIssueAccess(appContext, params.id)
        if (access instanceof Response) return access
        const existingIssue = access.issue
        const db = access.db
        const session = access.session
        const isManager = access.isWorkspaceManager
        const isTeamOwner = access.isTeamOwner

        // Team issues are editable by the Team owner and Team members; workspace
        // issues keep the existing issueManage permission.
        const teamScoped = existingIssue.teamId !== null
        const privileged = isManager || (teamScoped && isTeamOwner)
        const canEdit = privileged || (teamScoped && access.teamMembership)
        if (!canEdit) {
          const permission = await requireWorkspacePermission({
            appContext,
            request,
            workspaceId: existingIssue.workspaceId,
            permissions: workspacePermissions.issueManage,
          })
          if (permission) return permission
        }

        const nextTeamId = Object.prototype.hasOwnProperty.call(body, 'team_id')
          ? (body.team_id ?? null)
          : existingIssue.teamId
        const teamChanged = nextTeamId !== existingIssue.teamId

        if (teamChanged) {
          if (!privileged && !isManager) {
            return teamError(
              403,
              'ISSUE_TEAM_ACCESS_DENIED',
              'Only workspace managers and Team owners can move issues between Teams',
            )
          }
          if (nextTeamId !== null) {
            const targetAccess = await requireTeamAccess(appContext, nextTeamId)
            if (targetAccess instanceof Response) return targetAccess
            const targetManager = isWorkspaceManager(
              targetAccess.workspaceMembership.role,
            )
            const targetOwner =
              targetAccess.team.ownerUserId === session.user.id
            if (!(isManager || targetManager || targetOwner)) {
              return teamError(
                403,
                'ISSUE_TEAM_ACCESS_DENIED',
                'Team access denied for target Team',
              )
            }
          } else if (!(isManager || isTeamOwner)) {
            return teamError(
              403,
              'ISSUE_TEAM_ACCESS_DENIED',
              'Only workspace managers and the Team owner can move issues out of a Team',
            )
          }
        }

        if (!privileged) {
          if (Object.prototype.hasOwnProperty.call(body, 'assignee_id')) {
            if (
              body.assignee_type === 'agent' ||
              // Session IDs are lowercase, but clients may send either case.
              body.assignee_id?.toLowerCase() !== session.user.id
            ) {
              return teamError(
                403,
                'ISSUE_TEAM_ACCESS_DENIED',
                'Team members can only assign issues to themselves',
              )
            }
          }
        }

        const assigneeFieldPresent = Object.prototype.hasOwnProperty.call(
          body,
          'assignee_id',
        )
        const resultingAssigneeId = assigneeFieldPresent
          ? (body.assignee_id ?? null)
          : existingIssue.assigneeId
        // Team issues may be unassigned; an assignee, when present, must
        // belong to the Team the issue ends up on.
        if (
          nextTeamId !== null &&
          resultingAssigneeId &&
          (teamChanged || assigneeFieldPresent)
        ) {
          const resultingAssigneeType =
            assigneeFieldPresent && typeof body.assignee_id === 'string'
              ? body.assignee_type === 'agent'
                ? 'agent'
                : 'user'
              : existingIssue.assigneeType
          const assigneeIsTeamMember = await isTeamAssigneeMember(db, {
            teamId: nextTeamId,
            assigneeId: resultingAssigneeId,
            assigneeType:
              resultingAssigneeType === 'agent' ? 'agent' : 'member',
          })
          if (!assigneeIsTeamMember) {
            return badRequest('Assignee must be a Team member')
          }
        }

        // Build field changes first, then stamp updatedAt, so the empty-update
        // check stays `length === 0` instead of relying on a sentinel key count.
        const updateValues: Omit<IssueRowUpdate, 'updatedAt'> = {}

        if (typeof body.title === 'string') updateValues.title = body.title
        if (Object.prototype.hasOwnProperty.call(body, 'description')) {
          updateValues.description = body.description ?? null
        }
        if (body.status) updateValues.status = body.status
        if (body.priority) updateValues.priority = body.priority
        if (typeof body.position === 'string')
          updateValues.position = body.position
        if (Object.prototype.hasOwnProperty.call(body, 'due_date')) {
          updateValues.dueDate = body.due_date ? new Date(body.due_date) : null
        }
        if (Object.prototype.hasOwnProperty.call(body, 'assignee_id')) {
          updateValues.assigneeId = body.assignee_id ?? null
          updateValues.assigneeType =
            typeof body.assignee_id === 'string'
              ? body.assignee_type === 'agent'
                ? 'agent'
                : 'user'
              : null
        }
        if (Object.prototype.hasOwnProperty.call(body, 'team_id')) {
          updateValues.teamId = nextTeamId
        }
        if (Object.prototype.hasOwnProperty.call(body, 'parent_issue_id')) {
          updateValues.parentId = body.parent_issue_id ?? null
        }
        if (Object.prototype.hasOwnProperty.call(body, 'project_id')) {
          updateValues.projectId = body.project_id ?? null
        }

        if (Object.keys(updateValues).length === 0) {
          return badRequest('No valid issue changes submitted')
        }

        // IDs from the body are global: confirm they live in this workspace
        // before storing them (and before emailing an assignee below).
        if (updateValues.assigneeId) {
          const assigneeInWorkspace = await isWorkspaceParticipant(
            db,
            existingIssue.workspaceId,
            {
              type: updateValues.assigneeType === 'agent' ? 'agent' : 'member',
              id: updateValues.assigneeId,
            },
          )
          if (!assigneeInWorkspace) {
            return badRequest('Assignee is not in this workspace')
          }
        }
        if (updateValues.parentId) {
          if (updateValues.parentId === params.id) {
            return badRequest('An issue cannot be its own parent')
          }
          // An unchanged parent passes, so an issue moved to another Team can
          // still be edited by a client that sends every field.
          if (updateValues.parentId !== existingIssue.parentId) {
            const parent = await requireParentIssue(
              appContext,
              existingIssue.workspaceId,
              updateValues.parentId,
            )
            if (parent instanceof Response) return parent
            const mismatch = parentTeamMismatch(parent.teamId, nextTeamId)
            if (mismatch) return mismatch
          }
        }

        if (
          updateValues.projectId &&
          !(await isWorkspaceProject(
            db,
            existingIssue.workspaceId,
            updateValues.projectId,
          ))
        ) {
          return badRequest('Project not found in this workspace')
        }
        const updateResult = await Result.tryPromise({
          try: () =>
            updateIssueRow(db, {
              workspaceId: existingIssue.workspaceId,
              issueId: params.id,
              values: { ...updateValues, updatedAt: new Date() },
            }),
          catch: (cause) => cause,
        })
        if (updateResult.isErr()) {
          if (isProjectReferenceError(updateResult.error))
            return badRequest('Project not found in this workspace')
          logger.error('issue.update.failed', errorFields(updateResult.error))
          return Response.json(
            { error: 'Issue update failed' },
            { status: 500 },
          )
        }
        const issue = updateResult.value
        if (!issue) return notFound('Issue not found')

        // Assigning (member or agent) durably joins them to the issue so they
        // appear in the participants panel. Idempotent + best-effort; the
        // assignment write above is the source of truth.
        const assigneeChanged =
          existingIssue.assigneeType !== issue.assigneeType ||
          existingIssue.assigneeId !== issue.assigneeId
        const newAssigneeType = assigneeToSubscriberType(issue.assigneeType)
        if (assigneeChanged && newAssigneeType && issue.assigneeId) {
          // Best-effort per the note above: the assignment write is the source of
          // truth, so a participants-join failure (e.g. a not-yet-applied
          // issue_subscriber migration) must not 500 the assignment or skip the
          // downstream inbox + assignment email.
          const assigneeId = issue.assigneeId
          const subscriberResult = await Result.tryPromise({
            try: () =>
              addIssueSubscriberRows(db, {
                workspaceId: existingIssue.workspaceId,
                issueId: issue.id,
                entries: [
                  {
                    userType: newAssigneeType,
                    userId: assigneeId,
                    reason: 'assignee',
                  },
                ],
              }),
            catch: (cause) => cause,
          })
          if (subscriberResult.isErr())
            logger.error(
              'issue.subscriber_add_failed',
              errorFields(subscriberResult.error),
            )
        }

        if (
          issue.assigneeType === 'user' &&
          issue.assigneeId &&
          (existingIssue.assigneeType !== issue.assigneeType ||
            existingIssue.assigneeId !== issue.assigneeId)
        ) {
          await upsertIssueAssignmentInboxItem(db, {
            workspaceId: existingIssue.workspaceId,
            issueId: issue.id,
            actorType: 'member',
            actorId: session.user.id,
          })

          // Out-of-app nudge for the new assignee. Skip self-assignment (no
          // point emailing yourself) and keep it best-effort so a Resend failure
          // never fails the assignment write.
          if (issue.assigneeId !== session.user.id) {
            const assigneeEmail = await getUserEmail(db, issue.assigneeId)
            const workspaceName = await getOrganizationName(
              db,
              existingIssue.workspaceId,
            )

            if (assigneeEmail) {
              const assignerName =
                session.user.name?.trim() || session.user.email
              const emailResult = await Result.tryPromise({
                try: () =>
                  sendIssueAssignmentEmail({
                    baseURL:
                      appEnv.BETTER_AUTH_URL ?? new URL(request.url).origin,
                    data: {
                      issue: { id: issue.id, title: issue.title },
                      workspace: {
                        id: existingIssue.workspaceId,
                        name: workspaceName ?? 'your workspace',
                      },
                      assignee: { email: assigneeEmail },
                      assignerName,
                    },
                    env: appEnv,
                  }),
                catch: (cause) => cause,
              })
              if (emailResult.isErr())
                logger.error(
                  'issue.assignment_email_failed',
                  errorFields(emailResult.error),
                )
            }
          }
        }
        const updatedIssue = await applyIssueMutationSideEffects({
          db,
          env: appEnv,
          waitUntil: (promise) => appContext.waitUntil(promise),
          workspaceId: existingIssue.workspaceId,
          previous: {
            status: existingIssue.status,
            assigneeType: existingIssue.assigneeType,
            assigneeId: existingIssue.assigneeId,
          },
          nextIssue: issue,
          actor: { type: 'member', id: session.user.id },
          wakeOnAssignment: true,
        })
        return Response.json(updatedIssue)
      },
      DELETE: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const access = await requireIssueAccess(appContext, params.id)
        if (access instanceof Response) return access

        const permission = await requireWorkspacePermission({
          appContext,
          request: appContext.request,
          workspaceId: access.issue.workspaceId,
          permissions: workspacePermissions.issueManage,
        })
        if (permission) return permission

        await deleteIssueRow(access.db, {
          workspaceId: access.issue.workspaceId,
          issueId: params.id,
        })
        appContext.waitUntil(
          publishWorkspaceEvent(appContext.env, access.issue.workspaceId, {
            type: 'issue:deleted',
            payload: {
              issue_id: access.issue.id,
              team_id: access.issue.teamId,
            },
          }),
        )

        return new Response(null, { status: 204 })
      },
    },
  },
})
