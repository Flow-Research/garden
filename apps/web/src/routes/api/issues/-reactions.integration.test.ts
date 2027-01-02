import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Route as CommentReactionsRoute } from '../comments/$id/reactions'
import { Route as IssueRoute } from './$id'
import { Route as IssueReactionsRoute } from './$id/reactions'
import { Route as IssueTimelineRoute } from './$id/timeline'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamIssue,
  seedWorkspace,
} from '../teams/-fixtures'

describe('issue and comment reactions (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  async function seedIssueWithComment() {
    const fixture = await seedWorkspace(testDb)
    const issueId = await seedTeamIssue(testDb, {
      workspaceId: fixture.workspaceId,
      teamId: null,
      number: 1,
      createdBy: fixture.memberId,
    })
    const commentId = randomUUID()
    await testDb.db.insert(schema.issueComment).values({
      id: commentId,
      issueId,
      authorType: 'user',
      authorId: fixture.memberId,
      body: 'First comment',
    })
    return { ...fixture, issueId, commentId }
  }

  async function callAs(args: {
    route: unknown
    method: 'GET' | 'POST' | 'PUT' | 'DELETE'
    url: string
    workspaceId: string
    userId: string
    params: Record<string, string>
    body?: unknown
    role?: 'owner' | 'member'
  }): Promise<Response> {
    const request = jsonRequest(
      `https://garden.test${args.url}`,
      args.workspaceId,
      args.method,
      args.body,
    )
    return handlerFor(
      args.route,
      args.method,
    )(
      invocation(
        makeContext({
          testDb,
          userId: args.userId,
          role: args.role ?? 'member',
          request,
        }),
        request,
        args.params,
        new URL(request.url).pathname,
      ),
    )
  }

  it('keeps an issue reaction after the issue is loaded again', async () => {
    const fixture = await seedIssueWithComment()
    const params = { id: fixture.issueId }

    const added = await callAs({
      route: IssueReactionsRoute,
      method: 'POST',
      url: `/api/issues/${fixture.issueId}/reactions`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params,
      body: { emoji: '👍' },
    })
    const detail = await callAs({
      route: IssueRoute,
      method: 'GET',
      url: `/api/issues/${fixture.issueId}`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params,
    })
    const issue = (await detail.json()) as {
      reactions: Array<{ emoji: string; actor_id: string }>
    }

    expect({ addStatus: added.status, reactions: issue.reactions }).toEqual({
      addStatus: 200,
      reactions: [
        expect.objectContaining({ emoji: '👍', actor_id: fixture.memberId }),
      ],
    })
  })

  it('keeps a comment reaction after the timeline is loaded again', async () => {
    const fixture = await seedIssueWithComment()

    const added = await callAs({
      route: CommentReactionsRoute,
      method: 'POST',
      url: `/api/comments/${fixture.commentId}/reactions`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params: { id: fixture.commentId },
      body: { emoji: '🎉' },
    })
    const timeline = await callAs({
      route: IssueTimelineRoute,
      method: 'GET',
      url: `/api/issues/${fixture.issueId}/timeline`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params: { id: fixture.issueId },
    })
    const timelineBody: unknown = await timeline.json()
    const entries = Array.isArray(timelineBody)
      ? (timelineBody as Array<{ id: string; reactions?: unknown }>)
      : []
    const comment = entries.find((entry) => entry.id === fixture.commentId)

    expect({ addStatus: added.status, reactions: comment?.reactions }).toEqual({
      addStatus: 200,
      reactions: [
        expect.objectContaining({ emoji: '🎉', actor_id: fixture.memberId }),
      ],
    })
  })

  it('adds a repeated reaction once and removes only the row of the caller', async () => {
    const fixture = await seedIssueWithComment()
    const params = { id: fixture.issueId }
    const react = (userId: string, method: 'POST' | 'DELETE') =>
      callAs({
        route: IssueReactionsRoute,
        method,
        url: `/api/issues/${fixture.issueId}/reactions`,
        workspaceId: fixture.workspaceId,
        userId,
        params,
        body: { emoji: '👍' },
      })

    const first = (await (await react(fixture.memberId, 'POST')).json()) as {
      id: string
    }
    const repeat = (await (await react(fixture.memberId, 'POST')).json()) as {
      id: string
    }
    await react(fixture.otherId, 'POST')
    const removed = await react(fixture.memberId, 'DELETE')
    const detail = await callAs({
      route: IssueRoute,
      method: 'GET',
      url: `/api/issues/${fixture.issueId}`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params,
    })
    const issue = (await detail.json()) as {
      reactions: Array<{ emoji: string; actor_id: string }>
    }

    expect({
      sameRowOnRepeat: repeat.id === first.id,
      removeStatus: removed.status,
      reactions: issue.reactions,
    }).toEqual({
      sameRowOnRepeat: true,
      removeStatus: 204,
      reactions: [
        expect.objectContaining({ emoji: '👍', actor_id: fixture.otherId }),
      ],
    })
  })

  it('removes a comment reaction', async () => {
    const fixture = await seedIssueWithComment()
    const react = (method: 'POST' | 'DELETE') =>
      callAs({
        route: CommentReactionsRoute,
        method,
        url: `/api/comments/${fixture.commentId}/reactions`,
        workspaceId: fixture.workspaceId,
        userId: fixture.memberId,
        params: { id: fixture.commentId },
        body: { emoji: '🎉' },
      })

    await react('POST')
    const removed = await react('DELETE')
    const timeline = await callAs({
      route: IssueTimelineRoute,
      method: 'GET',
      url: `/api/issues/${fixture.issueId}/timeline`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params: { id: fixture.issueId },
    })
    const entries = (await timeline.json()) as Array<{
      id: string
      reactions?: unknown
    }>
    const comment = entries.find((entry) => entry.id === fixture.commentId)

    expect({
      removeStatus: removed.status,
      reactions: comment?.reactions,
    }).toEqual({
      removeStatus: 204,
      reactions: [],
    })
  })

  it('keeps reactions on the issue returned by an edit', async () => {
    const fixture = await seedIssueWithComment()
    const params = { id: fixture.issueId }
    await callAs({
      route: IssueReactionsRoute,
      method: 'POST',
      url: `/api/issues/${fixture.issueId}/reactions`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params,
      body: { emoji: '👀' },
    })

    const edited = await callAs({
      route: IssueRoute,
      method: 'PUT',
      url: `/api/issues/${fixture.issueId}`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params,
      body: { title: 'Renamed' },
      role: 'owner',
    })
    const issue = (await edited.json()) as {
      title: string
      reactions: Array<{ emoji: string }>
    }

    expect({
      status: edited.status,
      title: issue.title,
      reactions: issue.reactions,
    }).toEqual({
      status: 200,
      title: 'Renamed',
      reactions: [expect.objectContaining({ emoji: '👀' })],
    })
  })

  it('rejects an emoji longer than one reaction', async () => {
    const fixture = await seedIssueWithComment()

    const response = await callAs({
      route: IssueReactionsRoute,
      method: 'POST',
      url: `/api/issues/${fixture.issueId}/reactions`,
      workspaceId: fixture.workspaceId,
      userId: fixture.memberId,
      params: { id: fixture.issueId },
      body: { emoji: 'x'.repeat(33) },
    })
    const stored = await testDb.db
      .select({ id: schema.issueReaction.id })
      .from(schema.issueReaction)
      .where(eq(schema.issueReaction.issueId, fixture.issueId))

    expect({ status: response.status, stored }).toEqual({
      status: 400,
      stored: [],
    })
  })
})
