import { useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Result } from 'better-result'
import { toast } from 'sonner'
import type { Issue } from '@garden/core/types'
import { useSurfaceTabsStore } from '@garden/app-state/surface-tabs'
import { api, sortSessions, type AgentChatSession } from '@/lib/api'
import { chatThreadKeys } from '@/features/chat/queries'
import { useSurfaceNavigation } from '@/features/navigation/use-surface-navigation'

/**
 * "Open in chat" for an agent-assigned issue. Opens the member's cached chat
 * with the assigned agent at once, then refreshes the list and replaces the
 * chat if it was deleted elsewhere. Without a cached chat, the server creates
 * one or reopens an archived one, and it opens when the server returns its ID.
 */
export function useOpenIssueChat({
  issueId,
  issue,
  userId,
}: {
  issueId: string
  issue: Issue | null | undefined
  userId: string | undefined
}) {
  const queryClient = useQueryClient()
  const { openChatSession } = useSurfaceNavigation()

  const mutation = useMutation({
    mutationFn: async (input: {
      agentId: string
      userId: string
      workspaceId: string
    }) =>
      api.openChatForIssue({
        workspaceId: input.workspaceId,
        issueId,
        issueTitle: issue?.title ?? 'Issue chat',
        agentId: input.agentId,
      }),
    onSuccess: (session, input) => {
      queryClient.setQueryData<AgentChatSession[]>(
        chatThreadKeys.list(input.workspaceId, input.userId),
        (current = []) =>
          sortSessions([
            session,
            ...current.filter((item) => item.id !== session.id),
          ]),
      )
      openChatSession({ id: session.id, title: session.title })
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : 'Failed to open chat')
    },
  })

  const openChat = useCallback(() => {
    if (!issue) return
    if (issue.assignee_type !== 'agent' || !issue.assignee_id) {
      toast.error('Open chat is only available for agent-assigned issues')
      return
    }

    if (!userId) return

    const queryKey = chatThreadKeys.list(issue.workspace_id, userId)
    const input = {
      agentId: issue.assignee_id,
      userId,
      workspaceId: issue.workspace_id,
    }
    const cached = queryClient
      .getQueryData<AgentChatSession[]>(queryKey)
      ?.find(
        (session) =>
          session.primary_issue_id === issue.id &&
          session.agentId === issue.assignee_id,
      )
    if (cached) {
      openChatSession({ id: cached.id, title: cached.title })
      // A failed refresh keeps the cached chat; the chat screen reports it.
      void Result.tryPromise(() =>
        queryClient.fetchQuery({
          queryKey,
          queryFn: () => api.listChatThreads(issue.workspace_id),
          // The app default is Infinity, which would return the cached list.
          staleTime: 0,
        }),
      ).then((refreshed) => {
        if (refreshed.isErr()) return
        if (refreshed.value.some((session) => session.id === cached.id)) return
        useSurfaceTabsStore.getState().closeTab('chats', cached.id)
        mutation.mutate(input)
      })
      return
    }

    mutation.mutate(input)
  }, [issue, mutation, openChatSession, queryClient, userId])

  return { openChat, isPending: mutation.isPending }
}
