import { useState, useCallback, useMemo, useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  pointerWithin,
  closestCenter,
  type CollisionDetection,
  type DragStartEvent,
  type DragEndEvent,
  type DragOverEvent,
} from '@dnd-kit/core'
import { arrayMove } from '@dnd-kit/sortable'
import { Eye, MoreHorizontal } from 'lucide-react'
import type { Issue, IssueStatus } from '@garden/core/types'
import { FIRST_ORDER_KEY, orderKeyBetween } from '@garden/core/issues/order-key'
import { Button } from '@garden/ui/components/ui/button'
import { useLoadMoreDoneIssues } from '@/lib/issues/mutations'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { projectListOptions } from '@/lib/projects/queries'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@garden/ui/components/ui/dropdown-menu'
import { ALL_STATUSES, STATUS_CONFIG } from '@garden/core/issues/config'
import {
  useViewStoreApi,
  useViewStore,
} from '@garden/app-state/issues/stores/view-store-context'
import type {
  SortField,
  SortDirection,
} from '@garden/app-state/issues/stores/view-store'
import { sortIssues } from '../utils/sort'
import { StatusIcon } from './status-icon'
import { BoardColumn } from './board-column'
import { BoardCardContent } from './board-card'
import { InfiniteScrollSentinel } from './infinite-scroll-sentinel'
import type { ChildProgress } from './list-row'

const COLUMN_IDS = new Set<string>(ALL_STATUSES)

const kanbanCollision: CollisionDetection = (args) => {
  const pointer = pointerWithin(args)
  if (pointer.length > 0) {
    // Prefer card collisions over column collisions so that
    // dragging down within a column finds the target card
    // instead of the column droppable.
    const cards = pointer.filter((c) => !COLUMN_IDS.has(c.id as string))
    if (cards.length > 0) return cards
  }
  // Fallback: closestCenter finds the nearest card even when
  // the pointer is in a gap between cards (common when dragging down).
  return closestCenter(args)
}

/** Build column ID arrays from TQ issue data, respecting current sort. */
function buildColumns(
  issues: Issue[],
  visibleStatuses: IssueStatus[],
  sortBy: SortField,
  sortDirection: SortDirection,
): Record<IssueStatus, string[]> {
  const cols = {} as Record<IssueStatus, string[]>
  for (const status of visibleStatuses) {
    const sorted = sortIssues(
      issues.filter((i) => i.status === status),
      sortBy,
      sortDirection,
    )
    cols[status] = sorted.map((i) => i.id)
  }
  return cols
}

/** Compute a float position for `activeId` based on its neighbors in `ids`. */
function computePosition(
  ids: string[],
  activeId: string,
  issueMap: Map<string, Issue>,
): string {
  const keyOf = (id: string | undefined) =>
    id === undefined ? null : (issueMap.get(id)?.position ?? null)
  const idx = ids.indexOf(activeId)
  if (idx === -1) return keyOf(activeId) ?? FIRST_ORDER_KEY
  // An order key between the card's new neighbours. This used to average two
  // integer positions, and the API rejected the fraction (3.5) whenever the
  // neighbours were adjacent, so the drop failed and the card snapped back.
  const before = idx > 0 ? keyOf(ids[idx - 1]) : null
  // Skip neighbours that tie with `before` (two clients raced into the same
  // gap): no key fits between equal keys, so the card goes after the tie.
  let after: string | null = null
  for (let next = idx + 1; next < ids.length; next++) {
    const key = keyOf(ids[next])
    if (key !== null && (before === null || key > before)) {
      after = key
      break
    }
  }
  return orderKeyBetween(before, after)
}

/** Find which column (status) contains a given ID (issue or column droppable). */
function findColumn(
  columns: Record<IssueStatus, string[]>,
  id: string,
  visibleStatuses: IssueStatus[],
): IssueStatus | null {
  if (visibleStatuses.includes(id as IssueStatus)) return id as IssueStatus
  for (const [status, ids] of Object.entries(columns)) {
    if (ids.includes(id)) return status as IssueStatus
  }
  return null
}

const EMPTY_PROGRESS_MAP = new Map<string, ChildProgress>()

export function BoardView({
  issues,
  allIssues,
  visibleStatuses,
  hiddenStatuses,
  onMoveIssue,
  childProgressMap = EMPTY_PROGRESS_MAP,
  doneTotal: doneTotalOverride,
  onCreateIssue,
  teamChips,
}: {
  issues: Issue[]
  allIssues: Issue[]
  visibleStatuses: IssueStatus[]
  hiddenStatuses: IssueStatus[]
  onMoveIssue: (
    issueId: string,
    newStatus: IssueStatus,
    newPosition?: string,
  ) => void
  childProgressMap?: Map<string, ChildProgress>
  /** Override the done-column count (e.g. with a server-filtered total). */
  doneTotal?: number
  /** When omitted, create affordances are hidden (read-only cross-team views). */
  onCreateIssue?: (data?: Record<string, unknown> | null) => void
  /** Team chip lookup for cross-team boards (Teams › Tasks). */
  teamChips?: Map<string, { name: string; color: string }>
}) {
  const sortBy = useViewStore((s) => s.sortBy)
  const sortDirection = useViewStore((s) => s.sortDirection)
  const {
    loadMore,
    hasMore,
    isLoading: loadingMore,
    failed: loadMoreFailed,
    doneTotal: hookDoneTotal,
  } = useLoadMoreDoneIssues()
  const displayDoneTotal = doneTotalOverride ?? hookDoneTotal
  const canLoadMoreDone = doneTotalOverride === undefined && hasMore

  // Project titles for the card's project chip, resolved once here (shared
  // query cache) and threaded to each card as a plain string.
  const workspaceId = useWorkspaceId()
  const { data: projectList } = useQuery(projectListOptions(workspaceId))
  const projectTitleById = useMemo(
    () => new Map((projectList ?? []).map((p) => [p.id, p.title] as const)),
    [projectList],
  )

  // --- Drag state ---
  const [activeIssue, setActiveIssue] = useState<Issue | null>(null)
  const isDraggingRef = useRef(false)

  // --- Local columns state ---
  // Between drags: follows TQ via useEffect.
  // During drag: local-only, driven by onDragOver/onDragEnd.
  const [columns, setColumns] = useState<Record<IssueStatus, string[]>>(() =>
    buildColumns(issues, visibleStatuses, sortBy, sortDirection),
  )
  const columnsRef = useRef(columns)
  columnsRef.current = columns

  useEffect(() => {
    if (!isDraggingRef.current) {
      setColumns(buildColumns(issues, visibleStatuses, sortBy, sortDirection))
    }
  }, [issues, visibleStatuses, sortBy, sortDirection])

  // After a cross-column move, lock for one animation frame so dnd-kit's
  // collision detection can stabilize before processing the next move.
  // Without this, collision oscillates: A→B→A→B… until React bails out.
  const recentlyMovedRef = useRef(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      recentlyMovedRef.current = false
    })
    return () => cancelAnimationFrame(id)
  }, [columns])

  // --- Issue map ---
  // Frozen during drag so BoardColumn/DraggableBoardCard props stay
  // referentially stable even if a TQ refetch lands mid-drag.
  const issueMap = useMemo(() => {
    const map = new Map<string, Issue>()
    for (const issue of issues) map.set(issue.id, issue)
    return map
  }, [issues])

  const issueMapRef = useRef(issueMap)
  if (!isDraggingRef.current) {
    issueMapRef.current = issueMap
  }

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  )

  const handleDragStart = useCallback((event: DragStartEvent) => {
    isDraggingRef.current = true
    const issue = issueMapRef.current.get(event.active.id as string) ?? null
    setActiveIssue(issue)
  }, [])

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      const { active, over } = event
      if (!over || recentlyMovedRef.current) return

      const activeId = active.id as string
      const overId = over.id as string

      setColumns((prev) => {
        const activeCol = findColumn(prev, activeId, visibleStatuses)
        const overCol = findColumn(prev, overId, visibleStatuses)
        if (!activeCol || !overCol || activeCol === overCol) return prev

        recentlyMovedRef.current = true
        const oldIds = prev[activeCol]!.filter((id) => id !== activeId)
        const newIds = [...prev[overCol]!]
        const overIndex = newIds.indexOf(overId)
        const insertIndex = overIndex >= 0 ? overIndex : newIds.length
        newIds.splice(insertIndex, 0, activeId)
        return { ...prev, [activeCol]: oldIds, [overCol]: newIds }
      })
    },
    [visibleStatuses],
  )

  // Rebuild from the latest issues. Needed after any drag that does not
  // move a card: the sync effect skipped updates that landed mid-drag and
  // will not run again until the issues change once more.
  const resetColumns = useCallback(
    () =>
      setColumns(buildColumns(issues, visibleStatuses, sortBy, sortDirection)),
    [issues, visibleStatuses, sortBy, sortDirection],
  )

  // Esc, a hidden tab or a resize cancels a drag without firing onDragEnd.
  // Unhandled, the board stayed in drag mode (frozen to query updates) with
  // the card shown in whatever column it was over.
  const handleDragCancel = useCallback(() => {
    isDraggingRef.current = false
    setActiveIssue(null)
    resetColumns()
  }, [resetColumns])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event
      isDraggingRef.current = false
      setActiveIssue(null)

      if (!over) {
        resetColumns()
        return
      }

      const activeId = active.id as string
      const overId = over.id as string

      const cols = columnsRef.current
      const activeCol = findColumn(cols, activeId, visibleStatuses)
      const overCol = findColumn(cols, overId, visibleStatuses)
      if (!activeCol || !overCol) {
        resetColumns()
        return
      }

      // Same-column reorder
      let finalColumns = cols
      if (activeCol === overCol) {
        const ids = cols[activeCol]!
        const oldIndex = ids.indexOf(activeId)
        const newIndex = ids.indexOf(overId)
        if (oldIndex !== -1 && newIndex !== -1 && oldIndex !== newIndex) {
          const reordered = arrayMove(ids, oldIndex, newIndex)
          finalColumns = { ...cols, [activeCol]: reordered }
          setColumns(finalColumns)
        }
      }

      const finalCol = findColumn(finalColumns, activeId, visibleStatuses)
      if (!finalCol) {
        resetColumns()
        return
      }

      const map = issueMapRef.current
      const finalIds = finalColumns[finalCol]!
      const newPosition = computePosition(finalIds, activeId, map)
      const currentIssue = map.get(activeId)

      if (
        currentIssue &&
        currentIssue.status === finalCol &&
        currentIssue.position === newPosition
      ) {
        resetColumns()
        return
      }

      onMoveIssue(activeId, finalCol, newPosition)
    },
    [visibleStatuses, resetColumns, onMoveIssue],
  )

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={kanbanCollision}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <div className="flex flex-1 min-h-0 gap-4 overflow-x-auto p-4">
        {visibleStatuses.map((status) => (
          <BoardColumn
            key={status}
            status={status}
            canHide={visibleStatuses.length > 1}
            issueIds={columns[status] ?? []}
            issueMap={issueMapRef.current}
            childProgressMap={childProgressMap}
            totalCount={status === 'done' ? displayDoneTotal : undefined}
            onCreateIssue={onCreateIssue}
            projectTitleById={projectTitleById}
            teamChips={teamChips}
            footer={
              status === 'done' && canLoadMoreDone ? (
                <InfiniteScrollSentinel
                  onVisible={loadMore}
                  loading={loadingMore}
                  failed={loadMoreFailed}
                />
              ) : undefined
            }
          />
        ))}

        {hiddenStatuses.length > 0 && (
          <HiddenColumnsPanel
            hiddenStatuses={hiddenStatuses}
            issues={allIssues}
          />
        )}
      </div>

      {/* DragOverlay sizes its wrapper to the picked-up card; fill it. */}
      <DragOverlay dropAnimation={null}>
        {activeIssue ? (
          <div className="w-full rotate-2 scale-105 cursor-grabbing opacity-90 shadow-lg shadow-black/10">
            <BoardCardContent
              issue={activeIssue}
              childProgress={childProgressMap.get(activeIssue.id)}
              projectTitle={
                activeIssue.project_id
                  ? projectTitleById.get(activeIssue.project_id)
                  : undefined
              }
              team={teamChips?.get(activeIssue.id)}
            />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  )
}

function HiddenColumnsPanel({
  hiddenStatuses,
  issues,
}: {
  hiddenStatuses: IssueStatus[]
  issues: Issue[]
}) {
  const viewStoreApi = useViewStoreApi()
  return (
    <div className="flex w-[240px] shrink-0 flex-col">
      <div className="mb-2 flex items-center gap-2 px-1">
        <span className="text-sm font-medium text-muted-foreground">
          Hidden columns
        </span>
      </div>
      <div className="flex-1 space-y-0.5">
        {hiddenStatuses.map((status) => {
          const cfg = STATUS_CONFIG[status]
          const count = issues.filter((i) => i.status === status).length
          return (
            <div
              key={status}
              className="flex items-center justify-between rounded-lg px-2.5 py-2 hover:bg-muted/50"
            >
              <div className="flex items-center gap-2">
                <StatusIcon status={status} className="size-3.5" />
                <span className="text-sm">{cfg.label}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-muted-foreground">{count}</span>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        aria-label="Column options"
                        variant="ghost"
                        size="icon-sm"
                        className="rounded-full text-muted-foreground"
                      >
                        <MoreHorizontal className="size-3.5" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent align="end" className="w-auto">
                    <DropdownMenuItem
                      className="whitespace-nowrap"
                      onClick={() => viewStoreApi.getState().showStatus(status)}
                    >
                      <Eye className="size-3.5" />
                      Show column
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
