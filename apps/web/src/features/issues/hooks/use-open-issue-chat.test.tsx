import type { ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '@garden/app-state/platform/query-client'
import type { AgentChatSession, Issue } from '@garden/core/types'
import { chatThreadKeys } from '@/features/chat/queries'
import { useOpenIssueChat } from './use-open-issue-chat'

const nav = vi.hoisted(() => ({ openChatSession: vi.fn() }))
vi.mock('@/features/navigation/use-surface-navigation', () => ({
  useSurfaceNavigation: () => nav,
}))
const api = vi.hoisted(() => ({
  listChatThreads: vi.fn(),
  openChatForIssue: vi.fn(),
}))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api,
}))
const tabs = vi.hoisted(() => ({ closeTab: vi.fn() }))
vi.mock('@garden/app-state/surface-tabs', () => ({
  useSurfaceTabsStore: { getState: () => tabs },
}))
const toast = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const ISSUE = {
  id: 'issue-1',
  identifier: 'GAR-1',
  title: 'Fix login',
  status: 'todo',
  workspace_id: 'ws-1',
  assignee_type: 'agent',
  assignee_id: 'agent-1',
} as Issue

const SESSION = {
  id: 'chat-1',
  title: 'Fix login',
  agentId: 'agent-1',
  primary_issue_id: 'issue-1',
  runtime_key: 'chat-1',
  updatedAt: '2026-12-25T00:00:00.000Z',
} as AgentChatSession

const LIST_KEY = chatThreadKeys.list('ws-1', 'u1')

function setup(cached?: AgentChatSession[]) {
  // The app's defaults keep cached lists fresh forever, which can hide a deletion.
  const queryClient = createQueryClient()
  if (cached) queryClient.setQueryData(LIST_KEY, cached)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const { result } = renderHook(
    () => useOpenIssueChat({ issueId: 'issue-1', issue: ISSUE, userId: 'u1' }),
    { wrapper },
  )
  return { queryClient, open: () => act(() => result.current.openChat()) }
}

describe('useOpenIssueChat', () => {
  beforeEach(() => vi.clearAllMocks())

  it('opens the server-created chat, then reuses it without waiting', async () => {
    api.openChatForIssue.mockResolvedValue(SESSION)
    api.listChatThreads.mockResolvedValue([SESSION])
    const { queryClient, open } = setup()

    open()
    await waitFor(() =>
      expect(nav.openChatSession).toHaveBeenCalledWith({
        id: 'chat-1',
        title: 'Fix login',
      }),
    )
    expect(api.openChatForIssue).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      issueId: 'issue-1',
      agentId: 'agent-1',
    })
    expect(queryClient.getQueryData(LIST_KEY)).toEqual([SESSION])

    open()
    expect(nav.openChatSession).toHaveBeenCalledTimes(2)
    await act(async () => {})
    expect(api.listChatThreads).toHaveBeenCalledTimes(1)
    expect(api.openChatForIssue).toHaveBeenCalledTimes(1)
  })

  it('replaces a cached chat that was deleted in another window', async () => {
    const replacement = { ...SESSION, id: 'chat-2', runtime_key: 'chat-2' }
    api.listChatThreads.mockResolvedValue([])
    api.openChatForIssue.mockResolvedValue(replacement)
    const { queryClient, open } = setup([SESSION])

    open()
    expect(nav.openChatSession).toHaveBeenLastCalledWith({
      id: 'chat-1',
      title: 'Fix login',
    })

    await waitFor(() =>
      expect(nav.openChatSession).toHaveBeenLastCalledWith({
        id: 'chat-2',
        title: 'Fix login',
      }),
    )
    expect(tabs.closeTab).toHaveBeenCalledWith('chats', 'chat-1')
    expect(queryClient.getQueryData(LIST_KEY)).toEqual([replacement])
  })

  it.each([
    ['unlinked', { ...SESSION, primary_issue_id: null }],
    ['relinked', { ...SESSION, primary_issue_id: 'issue-2' }],
    ['with another agent', { ...SESSION, agentId: 'agent-2' }],
  ] as const)(
    'reopens the issue when the same chat ID is %s',
    async (_, changed) => {
      const replacement = { ...SESSION, id: 'chat-2', runtime_key: 'chat-2' }
      api.listChatThreads.mockResolvedValue([changed])
      api.openChatForIssue.mockResolvedValue(replacement)
      const { queryClient, open } = setup([SESSION])

      open()

      await waitFor(() =>
        expect(nav.openChatSession).toHaveBeenLastCalledWith({
          id: 'chat-2',
          title: 'Fix login',
        }),
      )
      expect(api.openChatForIssue).toHaveBeenCalledWith({
        workspaceId: 'ws-1',
        issueId: 'issue-1',
        agentId: 'agent-1',
      })
      expect(queryClient.getQueryData(LIST_KEY)).toEqual([replacement, changed])
    },
  )

  it('keeps the cached chat when the refresh fails', async () => {
    api.listChatThreads.mockRejectedValue(new Error('Offline'))
    const { queryClient, open } = setup([SESSION])

    open()
    // The app's defaults retry once, after a second.
    await waitFor(
      () => expect(queryClient.getQueryState(LIST_KEY)?.status).toBe('error'),
      { timeout: 3_000 },
    )

    expect(api.openChatForIssue).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(LIST_KEY)).toEqual([SESSION])
  })

  it('asks the server when the cached chat is with another agent', async () => {
    const other = { ...SESSION, id: 'chat-0', agentId: 'agent-2' }
    api.openChatForIssue.mockResolvedValue(SESSION)
    const { queryClient, open } = setup([other])

    open()

    await waitFor(() => expect(nav.openChatSession).toHaveBeenCalledTimes(1))
    expect(queryClient.getQueryData(LIST_KEY)).toEqual([SESSION, other])
  })

  it('stays on the issue and explains when opening fails', async () => {
    api.openChatForIssue.mockRejectedValue(new Error('Agent unavailable'))
    const { queryClient, open } = setup([])

    open()

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Agent unavailable'),
    )
    expect(nav.openChatSession).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(LIST_KEY)).toEqual([])
  })
})
