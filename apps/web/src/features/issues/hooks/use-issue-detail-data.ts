import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { useActorName } from '@/lib/workspace/hooks'
import { useWorkspaceId } from '@garden/app-state/hooks'
import {
  issueKeys,
  issueDetailOptions,
  childIssuesOptions,
  issueUsageOptions,
} from '@/lib/issues/queries'
import { memberListOptions, agentListOptions } from '@/lib/workspace/queries'
import { teamDetailOptions } from '@/features/teams/queries'
import { useRecentIssuesStore } from '@garden/app-state/issues/stores/recent-issues-store'
import { useIssueTimeline } from './use-issue-timeline'
import { useIssueReactions } from './use-issue-reactions'
import { useIssueSubscribers } from './use-issue-subscribers'
import { useAttachmentUpload } from '@/lib/hooks/use-attachment-upload'
import { useDeleteIssue, useUpdateIssue } from '@/lib/issues/mutations'
import type { Issue, ListIssuesResponse } from '@garden/core/types'
import { isMissingError } from '@/lib/api/errors'

/**
 * Loads issue-detail dependencies without subscribing the detail panel to the
 * whole issue board. Before this change, opening a detail mounted
 * issueListOptions(wsId), which could kick broad list work during panel open.
 * Now the detail query is still workspace-scoped for cache safety, but seeds
 * from any existing detail/list cache snapshot through QueryClient only. Ref:
 * TanStack Query initialData/cache guidance in the local query skill docs.
 */
export function useIssueDetailData(issueId: string) {
  const queryClient = useQueryClient()
  const user = useAuthStore((state) => state.user)
  const userId = useAuthStore((state) => state.user?.id)
  const workspace = useWorkspaceStore((state) => state.workspace)
  const wsId = useWorkspaceId()
  const membersQuery = useQuery(memberListOptions(wsId))
  const members = membersQuery.data ?? []
  const { data: agents = [] } = useQuery(agentListOptions(wsId))
  const currentMemberRole = members.find(
    (member) => member.user_id === user?.id,
  )?.role
  const { getActorName } = useActorName()
  const { uploadWithToast } = useAttachmentUpload()

  // The list's copy of an issue, shown while its detail loads. It is
  // placeholder data, not initial data: as initial data it counted as fresh
  // under the infinite staleTime, so the detail was never fetched and the
  // page showed the list's (partial, possibly old) copy indefinitely.
  const listCopyOf = (id: string | null | undefined): Issue | undefined => {
    if (!id) return undefined
    return queryClient
      .getQueryData<ListIssuesResponse>(issueKeys.list(wsId))
      ?.issues.find((candidate) => candidate.id === id)
  }

  const issueQuery = useQuery({
    ...issueDetailOptions(wsId, issueId),
    placeholderData: () => listCopyOf(issueId),
  })
  const issue = issueQuery.data ?? null
  const issueLoading = issueQuery.isLoading
  // Only a 404 or 403 means the issue is gone. Any other failure used to show
  // "does not exist or has been deleted" too, with no way to retry.
  const issueLoadFailed =
    issueQuery.isError && !issue && !isMissingError(issueQuery.error)
  const retryIssue = () => void issueQuery.refetch()
  const retryingIssue = issueQuery.isFetching

  // Who may assign a Team issue to someone else: workspace managers and the
  // Team owner. The server enforces the same rule. Until the Team has loaded,
  // a normal member is treated as unable to.
  const isManager =
    currentMemberRole === 'owner' || currentMemberRole === 'admin'
  const teamId = issue?.team_id ?? ''
  const teamQuery = useQuery({
    ...teamDetailOptions(wsId, teamId),
    enabled: !!teamId && !isManager,
  })
  const team = teamQuery.data
  const canAssignOthers =
    isManager || (team?.id === teamId && team.owner_user_id === userId)
  /** Reloads the role and Team if they failed, so a manager is not left locked. */
  const retryAssignRights = () => {
    if (membersQuery.isError) void membersQuery.refetch()
    if (teamQuery.isError) void teamQuery.refetch()
  }

  // Once per issue opened. Depending on the issue object as well rewrote the
  // persisted recent-visits list on every update to the issue.
  const recordVisit = useRecentIssuesStore((state) => state.recordVisit)
  const visitedIssueId = issue?.id
  useEffect(() => {
    if (visitedIssueId) recordVisit(visitedIssueId)
  }, [visitedIssueId, recordVisit])

  const timelineState = useIssueTimeline(issueId, user?.id)
  const issueReactionState = useIssueReactions(issueId, user?.id)
  const subscriberState = useIssueSubscribers(issueId, user?.id)
  const { data: usage } = useQuery(issueUsageOptions(issueId))
  const parentIssueId = issue?.parent_issue_id
  const { data: parentIssue = null } = useQuery({
    ...issueDetailOptions(wsId, parentIssueId ?? ''),
    enabled: !!parentIssueId,
    placeholderData: () => listCopyOf(parentIssueId),
  })
  const { data: childIssues = [] } = useQuery({
    ...childIssuesOptions(wsId, issueId),
    enabled: !!issue,
  })
  const { data: parentChildIssues = [] } = useQuery({
    ...childIssuesOptions(wsId, parentIssueId ?? ''),
    enabled: !!parentIssueId,
  })

  return {
    user,
    userId,
    workspace,
    wsId,
    members,
    agents,
    currentMemberRole,
    canAssignOthers,
    retryAssignRights,
    getActorName,
    uploadWithToast,
    issue,
    issueLoading,
    issueLoadFailed,
    retryIssue,
    retryingIssue,
    timelineState,
    issueReactionState,
    subscriberState,
    usage,
    parentIssueId,
    parentIssue,
    childIssues,
    parentChildIssues,
    updateIssueMutation: useUpdateIssue(),
    deleteIssueMutation: useDeleteIssue(),
  }
}
