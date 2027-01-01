import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { teamIssueVisibilityCondition } from '@garden/db/team-issue-visibility'
import { createFileRoute } from '@tanstack/react-router'
import {
  createChatThreadBodySchema,
  parseJsonBody,
} from '@/lib/server/validation/chat'
import { ensureAgentRow } from '@/lib/server/chat-agents'
import { requireAppRequestContext } from '@/lib/server/context'
import { requireReturnedRow, schema } from '@/lib/server/db'
import { requireIssueAccess } from '@/lib/server/issue-access'
import { isWorkspaceManager } from '@/lib/server/team-access'
import {
  badRequest,
  forbidden,
  notFound,
  requireSession,
  requireWorkspaceAccess,
  resolveWorkspaceId,
  getWorkspaceIssuePrefix,
  toChatThread,
  unauthorized,
} from '@/lib/server/control-plane'
import { GARDEN_ANALYTICS_EVENTS } from '@garden/observability/analytics/events'
import { capturePostHogEvent } from '@/lib/posthog-server'

const NEW_CHAT_TITLE = 'New Chat'

/**
 * The title to show for a chat. A linked chat without a title of its own takes
 * its issue's title from the access-checked issue, so the title is not stored
 * on the chat, where it would outlive the owner's access.
 */
function chatDisplayTitle(
  thread: ReturnType<typeof toChatThread>,
  visibleIssue: { title: string } | null,
) {
  const untitled =
    thread.title.trim().toLowerCase() === NEW_CHAT_TITLE.toLowerCase()
  const linked =
    thread.primary_issue_id !== null || thread.runtime_kind !== 'chat'
  return untitled && linked
    ? (visibleIssue?.title ?? 'Issue chat')
    : thread.title
}

export const Route = createFileRoute('/api/chat/threads')({
  server: {
    handlers: {
      GET: async ({ context }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const workspaceId = await resolveWorkspaceId(
          appContext,
          session.user.id,
        )
        if (!workspaceId) return Response.json([])
        const access = await requireWorkspaceAccess(appContext, workspaceId)
        if (access instanceof Response) return access

        const db = await appContext.db()
        const rows = await db
          .select({
            thread: schema.chatThread,
            hostName: schema.agent.hostName,
            primaryIssue: {
              id: schema.issue.id,
              number: schema.issue.number,
              title: schema.issue.title,
              status: schema.issue.status,
            },
          })
          .from(schema.chatThread)
          .innerJoin(
            schema.agent,
            eq(schema.agent.id, schema.chatThread.agentId),
          )
          .leftJoin(
            schema.issue,
            and(
              eq(schema.issue.id, schema.chatThread.primaryIssueId),
              eq(schema.issue.workspaceId, schema.chatThread.workspaceId),
              teamIssueVisibilityCondition({
                viewerId: session.user.id,
                manager: isWorkspaceManager(access.membership.role),
              }),
            ),
          )
          .where(
            and(
              eq(schema.chatThread.workspaceId, workspaceId),
              eq(schema.chatThread.ownerUserId, session.user.id),
              isNull(schema.chatThread.archivedAt),
            ),
          )
          .orderBy(desc(schema.chatThread.updatedAt))

        const issuePrefix = await getWorkspaceIssuePrefix(db, workspaceId)
        return Response.json(
          rows.flatMap((row) => {
            if (!row.hostName) return []
            const thread = toChatThread(
              row.thread,
              row.hostName,
              row.primaryIssue ? { ...row.primaryIssue, issuePrefix } : null,
            )
            return [
              { ...thread, title: chatDisplayTitle(thread, row.primaryIssue) },
            ]
          }),
        )
      },
      POST: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()

        const workspaceId = await resolveWorkspaceId(
          appContext,
          session.user.id,
        )
        if (!workspaceId) {
          return Response.json(
            { error: 'Workspace not found' },
            { status: 404 },
          )
        }

        const bodyResult = await parseJsonBody(
          request,
          createChatThreadBodySchema,
          'Invalid chat thread payload',
        )
        if (bodyResult.isErr()) return badRequest(bodyResult.error.message)
        const body = bodyResult.value

        const primaryIssueId = body.primary_issue_id ?? null
        // The ID also names the chat's runtime and stored transcript. A
        // caller-supplied ID could name a runtime left by another chat.
        const id = crypto.randomUUID()
        const runtimeKind = primaryIssueId ? 'issue_run' : 'chat'
        const now = new Date()
        const db = await appContext.db()

        let primaryIssue: {
          id: string
          number: number
          title: string
          status: string | null
        } | null = null
        if (primaryIssueId) {
          const issueAccess = await requireIssueAccess(
            appContext,
            primaryIssueId,
          )
          // One answer for a missing, foreign or hidden issue, so the caller
          // cannot learn that an issue they cannot see exists.
          if (
            issueAccess instanceof Response ||
            issueAccess.issue.workspaceId !== workspaceId
          ) {
            return notFound('Issue not found')
          }
          const issue = issueAccess.issue
          primaryIssue = {
            id: issue.id,
            number: issue.number,
            title: issue.title,
            status: issue.status,
          }
        }

        // Web clients loaded before titles were derived still send the issue's
        // title. Saving it would keep it after the owner loses access.
        const requestedTitle =
          body.title === primaryIssue?.title.trim() ? '' : (body.title ?? '')
        const title = requestedTitle || NEW_CHAT_TITLE

        let issueRuntimeAgentId: string | null = null
        if (primaryIssueId) {
          const [run] = await db
            .select({ agentId: schema.issueRun.agentId })
            .from(schema.issueRun)
            .where(
              and(
                eq(schema.issueRun.workspaceId, workspaceId),
                eq(schema.issueRun.issueId, primaryIssueId),
              ),
            )
            .orderBy(desc(schema.issueRun.createdAt))
            .limit(1)

          issueRuntimeAgentId = run?.agentId ?? null
        }

        const requestedAgentId = issueRuntimeAgentId ?? body.agent_id
        let agentRow: typeof schema.agent.$inferSelect | undefined
        if (requestedAgentId) {
          ;[agentRow] = await db
            .select()
            .from(schema.agent)
            .where(
              and(
                eq(schema.agent.id, requestedAgentId),
                eq(schema.agent.workspaceId, workspaceId),
              ),
            )
            .limit(1)
          if (!agentRow) return forbidden('Agent access denied')
        } else {
          const defaultResult = await ensureAgentRow({
            db,
            workspaceId,
            ownerUserId: session.user.id,
          })
          if (defaultResult.isErr())
            return Response.json(
              { error: defaultResult.error.message },
              { status: defaultResult.error.status },
            )
          agentRow = defaultResult.value
        }

        const agentRuntimeName = agentRow.hostName ?? agentRow.id
        if (!agentRow.hostName) {
          await db
            .update(schema.agent)
            .set({ hostName: agentRuntimeName })
            .where(eq(schema.agent.id, agentRow.id))
        }

        const threadResult = await db.transaction(async (tx) => {
          await tx.execute(sql`
            select pg_advisory_xact_lock(
              hashtext(${`${workspaceId}:${session.user.id}:${primaryIssueId ? `issue-chat:${primaryIssueId}` : `${agentRow.id}:warm-chat`}`})
            )
          `)

          if (primaryIssueId) {
            const [existingIssueThread] = await tx
              .select()
              .from(schema.chatThread)
              .where(
                and(
                  eq(schema.chatThread.workspaceId, workspaceId),
                  eq(schema.chatThread.ownerUserId, session.user.id),
                  eq(schema.chatThread.primaryIssueId, primaryIssueId),
                  // The transcript lives under this agent's Durable Object, so
                  // a chat cannot move to another agent.
                  eq(schema.chatThread.agentId, agentRow.id),
                ),
              )
              .orderBy(desc(schema.chatThread.updatedAt))
              .limit(1)
              // Relinking the chat to another issue does not take the advisory
              // lock, so hold the row until the reopen commits.
              .for('update')

            if (existingIssueThread) {
              const [reopenedThread] = await tx
                .update(schema.chatThread)
                .set({
                  ...(requestedTitle ? { title: requestedTitle } : {}),
                  archivedAt: null,
                  runtimeKind,
                  updatedAt: now,
                })
                .where(eq(schema.chatThread.id, existingIssueThread.id))
                .returning()

              return {
                thread: reopenedThread ?? existingIssueThread,
                transition: 'reopened' as const,
              }
            }
          }

          const createdThread = requireReturnedRow(
            await tx
              .insert(schema.chatThread)
              .values({
                id,
                workspaceId,
                ownerUserId: session.user.id,
                agentId: agentRow.id,
                title,
                lastMessage: '',
                primaryIssueId,
                runtimeKind,
                runtimeKey: id,
                createdAt: now,
                updatedAt: now,
              })
              .returning(),
            'chat thread',
          )

          return { thread: createdThread, transition: 'created' as const }
        })

        capturePostHogEvent(appContext, {
          distinctId: session.user.id,
          event:
            threadResult.transition === 'created'
              ? GARDEN_ANALYTICS_EVENTS.chatThreadCreated
              : GARDEN_ANALYTICS_EVENTS.chatThreadReopened,
          workspaceId,
          properties: {
            thread_id: threadResult.thread.id,
            agent_id: agentRow.id,
            runtime_kind: runtimeKind,
            primary_issue_id: primaryIssueId,
            has_primary_issue: !!primaryIssueId,
          },
        })
        const thread = toChatThread(
          threadResult.thread,
          agentRuntimeName,
          primaryIssue
            ? {
                ...primaryIssue,
                issuePrefix: await getWorkspaceIssuePrefix(db, workspaceId),
              }
            : null,
        )
        return Response.json(
          { ...thread, title: chatDisplayTitle(thread, primaryIssue) },
          { status: 201 },
        )
      },
    },
  },
})
