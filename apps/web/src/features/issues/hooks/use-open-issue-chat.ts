import { useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { Issue } from '@garden/core/types'
import { api, sortSessions, type AgentChatSession } from '@/lib/api'
import { chatThreadKeys } from '@/features/chat/queries'
import { useSurfaceNavigation } from '@/features/navigation/use-surface-navigation'

/**
 * "Open in chat" for an agent-assigned issue. Opens the member's cached chat
 * with the assigned agent at once. Otherwise the server creates the chat or
 * reopens an archived one, and it opens when the server returns its ID.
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

    const cached = queryClient
      .getQueryData<AgentChatSession[]>(
        chatThreadKeys.list(issue.workspace_id, userId),
      )
      ?.find(
        (session) =>
          session.primary_issue_id === issue.id &&
          session.agentId === issue.assignee_id,
      )
    if (cached) {
      openChatSession({ id: cached.id, title: cached.title })
      return
    }

    mutation.mutate({
      agentId: issue.assignee_id,
      userId,
      workspaceId: issue.workspace_id,
    })
  }, [issue, mutation, openChatSession, queryClient, userId])

  return { openChat, isPending: mutation.isPending }
}
