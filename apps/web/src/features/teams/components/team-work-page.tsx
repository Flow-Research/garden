import { useCallback, useMemo, useState } from 'react'
import { Link, Navigate } from '@tanstack/react-router'
import { useQuery, useSuspenseQueries } from '@tanstack/react-query'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { useAuthStore } from '@garden/app-state/auth'
import {
  useViewStore,
  ViewStoreProvider,
} from '@garden/app-state/issues/stores/view-store-context'
import type { Issue, IssueStatus } from '@garden/core/types'
import { BOARD_STATUSES } from '@garden/core/issues/config'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@garden/ui/components/ui/empty'
import { Button } from '@garden/ui/components/ui/button'
import { cn } from '@garden/ui/lib/utils'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { BoardView } from '@/features/issues/components/board-view'
import { ListView } from '@/features/issues/components/list-view'
import { StatusIcon } from '@/features/issues/components/status-icon'
import { PageHeader } from '@/features/layout/page-header'
import { CreateIssueModal } from '@/features/modals/create-issue'
import { useUpdateIssue } from '@/lib/issues/mutations'
import { projectListOptions } from '@/lib/projects/queries'
import { memberListOptions } from '@/lib/workspace/queries'
import { allTeamIssuesOptions, teamListOptions } from '../queries'
import { teamIssueViewStore } from '../view-store'
import { TeamMembersLoadError } from './team-route-error'
import { TeamSummaryCard } from './team-summary-card'
import { ViewModeToggle } from './team-tab-toolbar'
import { hashColor, teamColor, TEAM_BOARD_FRAME_CLASS } from './team-tokens'

/**
 * Admin-only cross-team work surface backing the sidebar Teams dropdown
 * (Teams › Issues). The status cards count every Team issue; the Team pills
 * narrow the issues to one Team, with All as the default, and the toggle beside them flips between
 * the grouped list and the board. Garden has no Backlog status, so the
 * design's Backlog card is In Review, as on the Team detail Issues tab.
 */
export function TeamWorkPage() {
  const wsId = useWorkspaceId()
  const currentUserId = useAuthStore((s) => s.user?.id ?? '')
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createData, setCreateData] = useState<Record<string, unknown> | null>(
    null,
  )

  const {
    data: members,
    isPending: membersPending,
    isError: membersError,
    refetch: refetchMembers,
  } = useQuery(memberListOptions(wsId))
  const { data: projectList = [] } = useQuery(projectListOptions(wsId))
  const [{ data: allIssues }, { data: teamList }] = useSuspenseQueries({
    queries: [allTeamIssuesOptions(wsId), teamListOptions(wsId)],
  })

  const currentRole =
    members?.find((member) => member.user_id === currentUserId)?.role ?? null
  const isAdmin = currentRole === 'owner' || currentRole === 'admin'

  const teams = teamList.teams
  const teamById = useMemo(
    () => new Map(teams.map((team) => [team.id, team] as const)),
    [teams],
  )
  // Project chips for the Team list variant (Teams › Issues).
  const projects = useMemo(
    () =>
      new Map(
        projectList.map(
          (project) =>
            [
              project.id,
              { title: project.title, color: hashColor(project.id) },
            ] as const,
        ),
      ),
    [projectList],
  )
  // null = the All view: every team's tasks, the page's default.
  const effectiveTeam = selectedTeamId
    ? (teams.find((team) => team.id === selectedTeamId) ?? null)
    : null

  const teamChips = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>()
    for (const issue of allIssues) {
      if (!issue.team_id) continue
      const team = teamById.get(issue.team_id)
      map.set(issue.id, {
        name: team?.name ?? 'Team',
        color: teamColor(issue.team_id),
      })
    }
    return map
  }, [allIssues, teamById])

  const filteredIssues = useMemo(
    () =>
      effectiveTeam
        ? allIssues.filter((issue) => issue.team_id === effectiveTeam.id)
        : allIssues,
    [allIssues, effectiveTeam],
  )

  const counts = useMemo(() => {
    const byStatus = new Map<IssueStatus, number>()
    for (const issue of allIssues) {
      byStatus.set(issue.status, (byStatus.get(issue.status) ?? 0) + 1)
    }
    return byStatus
  }, [allIssues])

  const doneTotal = useMemo(
    () => filteredIssues.filter((issue) => issue.status === 'done').length,
    [filteredIssues],
  )

  /**
   * Shared by the header CTA and the per-status plus buttons. The modal
   * receives the filtered Team when one is active, otherwise the Team picker
   * (All view), plus any per-status data from the list.
   */
  const openCreateIssue = useCallback(
    (data?: Record<string, unknown> | null) => {
      setCreateData(data ?? null)
      setCreateOpen(true)
    },
    [],
  )

  if (membersPending) {
    return (
      <div className="flex-1 p-6 text-sm text-text-secondary">Loading…</div>
    )
  }
  if (membersError || !members) {
    return <TeamMembersLoadError onRetry={() => void refetchMembers()} />
  }
  if (!isAdmin) {
    return <Navigate to="/teams" replace />
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader className="gap-1.5">
        <Link
          to="/teams"
          className="text-sm text-text-secondary hover:underline"
        >
          Teams
        </Link>
        <span className="text-sm text-text-tertiary">/</span>
        <span className="text-sm font-medium text-text-default">Issues</span>
      </PageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[80rem] flex-col gap-6 px-4 py-6 sm:px-6 md:py-10">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className="text-xl font-medium">Issues</h1>
            {teams.length > 0 ? (
              <Button
                className="h-8 gap-2 rounded-md px-3"
                onClick={() => openCreateIssue()}
              >
                <Plus className="size-4" />
                New Issue
              </Button>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {STATUS_CARDS.map(({ status, label }) => (
              <TeamSummaryCard
                icon={<StatusIcon status={status} className="size-4.5" />}
                key={status}
                label={label}
                value={counts.get(status) ?? 0}
              />
            ))}
          </div>

          <div className="border-t border-border-default" />

          {teams.length === 0 ? (
            <Empty className="rounded-2xl bg-background-main-secondary py-16">
              <EmptyHeader>
                <EmptyTitle>No Teams yet</EmptyTitle>
                <EmptyDescription>
                  Create a Team to see its issues here.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ViewStoreProvider store={teamIssueViewStore}>
              <div className="flex items-center justify-between gap-2">
                <div className="-ml-4 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pl-4 sm:ml-0 sm:flex-wrap sm:pl-0">
                  <TeamPill
                    active={!effectiveTeam}
                    onClick={() => setSelectedTeamId(null)}
                  >
                    All
                  </TeamPill>
                  {teams.map((team) => {
                    const active = team.id === effectiveTeam?.id
                    return (
                      <TeamPill
                        active={active}
                        key={team.id}
                        onClick={() =>
                          setSelectedTeamId(active ? null : team.id)
                        }
                      >
                        {team.name}
                      </TeamPill>
                    )
                  })}
                </div>
                <div className="shrink-0">
                  <ViewModeToggle />
                </div>
              </div>

              <TeamWorkPanel
                doneTotal={doneTotal}
                issues={filteredIssues}
                onCreateIssue={openCreateIssue}
                projects={projects}
                teamChips={teamChips}
              />
            </ViewStoreProvider>
          )}
        </div>
      </div>

      {createOpen ? (
        <CreateIssueModal
          onClose={() => {
            setCreateOpen(false)
            setCreateData(null)
          }}
          data={{
            ...(selectedTeamId
              ? { team_id: selectedTeamId }
              : { show_team_picker: true }),
            ...(createData ?? null),
          }}
        />
      ) : null}
    </div>
  )
}

/**
 * List or board for the cross-team Issues page, following the shared
 * `teamIssueViewStore` viewMode. Split out of `TeamWorkPage` because the view
 * store is only readable below its `ViewStoreProvider`.
 */
function TeamWorkPanel({
  doneTotal,
  issues,
  onCreateIssue,
  projects,
  teamChips,
}: {
  doneTotal: number
  issues: Issue[]
  onCreateIssue: (data?: Record<string, unknown> | null) => void
  projects: Map<string, { title: string; color: string }>
  teamChips: Map<string, { name: string; color: string }>
}) {
  const viewMode = useViewStore((s) => s.viewMode)
  const statusFilters = useViewStore((s) => s.statusFilters)
  const updateIssueMutation = useUpdateIssue()

  // The board's hide/show column controls write the shared `statusFilters`,
  // so the board must read them back or hiding a column does nothing here
  // and only shows up on the Team detail tab. The list keeps every status:
  // this page has no Filter control to reveal or clear a status filter.
  const { boardVisible, boardHidden } = useMemo(() => {
    if (statusFilters.length === 0) {
      return { boardVisible: BOARD_STATUSES, boardHidden: [] }
    }
    return {
      boardVisible: BOARD_STATUSES.filter((s) => statusFilters.includes(s)),
      boardHidden: BOARD_STATUSES.filter((s) => !statusFilters.includes(s)),
    }
  }, [statusFilters])

  const handleMoveIssue = useCallback(
    (issueId: string, newStatus: IssueStatus, newPosition?: string) => {
      const viewState = teamIssueViewStore.getState()
      if (viewState.sortBy !== 'position') {
        viewState.setSortBy('position')
        viewState.setSortDirection('asc')
      }
      updateIssueMutation.mutate(
        {
          id: issueId,
          status: newStatus,
          ...(newPosition !== undefined ? { position: newPosition } : {}),
        },
        { onError: () => toast.error('Failed to move issue') },
      )
    },
    [updateIssueMutation],
  )

  return viewMode === 'board' ? (
    <div className={TEAM_BOARD_FRAME_CLASS}>
      <BoardView
        allIssues={issues}
        doneTotal={doneTotal}
        hiddenStatuses={boardHidden}
        issues={issues}
        onCreateIssue={onCreateIssue}
        onMoveIssue={handleMoveIssue}
        teamChips={teamChips}
        visibleStatuses={boardVisible}
      />
    </div>
  ) : (
    <ListView
      doneTotal={doneTotal}
      issues={issues}
      onCreateIssue={onCreateIssue}
      projects={projects}
      teamChips={teamChips}
      variant="team"
      visibleStatuses={BOARD_STATUSES}
    />
  )
}

const STATUS_CARDS: readonly { status: IssueStatus; label: string }[] = [
  { status: 'todo', label: 'Todo' },
  { status: 'in_progress', label: 'In Progress' },
  { status: 'in_review', label: 'In Review' },
]

function TeamPill({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      aria-pressed={active}
      type="button"
      onClick={onClick}
      className={cn(
        'flex h-6 shrink-0 items-center rounded-pill px-4 text-sm',
        active
          ? 'bg-background-brand-tertiary text-text-brand-secondary'
          : 'bg-background-main-secondary text-text-neutral-default hover:bg-background-main-secondary-hover',
      )}
    >
      {children}
    </button>
  )
}
