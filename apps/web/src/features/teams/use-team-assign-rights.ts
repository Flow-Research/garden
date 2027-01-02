import { useQuery } from '@tanstack/react-query'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { teamDetailOptions } from './queries'

/**
 * Whether the user may assign this Team's issues to other people. The server
 * allows the same people who can manage the Team, and enforces it on every
 * write. False until the Team has loaded.
 */
export function useTeamAssignRights(teamId: string | null | undefined) {
  const wsId = useWorkspaceId()
  const team = useQuery({
    ...teamDetailOptions(wsId, teamId ?? ''),
    enabled: Boolean(teamId),
  })
  return {
    // The query keeps the previous Team as a placeholder, so match the id.
    canAssignOthers: team.data?.id === teamId && team.data?.can_manage === true,
    /** Loads the Team again if it failed, so a manager is not left locked. */
    retryIfFailed: () => {
      if (team.isError) void team.refetch()
    },
  }
}
