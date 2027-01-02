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
 * Open the cached chat immediately, then verify its issue and agent.
 * The server reopens or creates a chat if the cached match is stale or missing.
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
    const matchesIssue = (session: AgentChatSession) =>
      session.primary_issue_id === issueId && session.agentId === input.agentId
    const cached = queryClient
      .getQueryData<AgentChatSession[]>(queryKey)
      ?.find(matchesIssue)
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
        const current = refreshed.value.find(
          (session) => session.id === cached.id,
        )
        if (current && matchesIssue(current)) return
        useSurfaceTabsStore.getState().closeTab('chats', cached.id)
        mutation.mutate(input)
      })
      return
    }

    mutation.mutate(input)
  }, [issue, issueId, mutation, openChatSession, queryClient, userId])

  return { openChat, isPending: mutation.isPending }
}
