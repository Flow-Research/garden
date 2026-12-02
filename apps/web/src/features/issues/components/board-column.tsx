import { useMemo, type ReactNode } from 'react'
import { EyeOff, Plus } from 'lucide-react'
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from '@garden/ui/components/ui/tooltip'
import { useDroppable } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable'
import type { Issue, IssueStatus } from '@garden/core/types'
import { Button } from '@garden/ui/components/ui/button'
import { STATUS_CONFIG, STATUS_PILL_TEXT } from '@garden/core/issues/config'
import { useViewStoreApi } from '@garden/app-state/issues/stores/view-store-context'
import { StatusIcon } from './status-icon'
import { DraggableBoardCard } from './board-card'
import type { ChildProgress } from './list-row'

export function BoardColumn({
  status,
  canHide,
  issueIds,
  issueMap,
  childProgressMap,
  totalCount,
  footer,
  onCreateIssue,
  projectTitleById,
  teamChips,
}: {
  status: IssueStatus
  /** False for the last visible column, which must stay on the board. */
  canHide: boolean
  issueIds: string[]
  issueMap: Map<string, Issue>
  childProgressMap?: Map<string, ChildProgress>
  totalCount?: number
  footer?: ReactNode
  /** When omitted, the add-issue button is hidden. */
  onCreateIssue?: (data?: Record<string, unknown> | null) => void
  /** Project title lookup for the card's project chip. */
  projectTitleById?: Map<string, string>
  /** Team chip lookup for cross-team boards (Teams › Tasks). */
  teamChips?: Map<string, { name: string; color: string }>
}) {
  const cfg = STATUS_CONFIG[status]
  const { setNodeRef, isOver } = useDroppable({ id: status })
  const viewStoreApi = useViewStoreApi()

  // Resolve IDs to Issue objects, preserving parent-provided order
  const resolvedIssues = useMemo(
    () =>
      issueIds.flatMap((id) => {
        const issue = issueMap.get(id)
        return issue ? [issue] : []
      }),
    [issueIds, issueMap],
  )

  return (
    // Below sm a column takes 85% of the board so the next one peeks in,
    // showing that the board scrolls sideways.
    <div className="flex w-[85%] shrink-0 flex-col rounded-lg border-[0.5px] border-border-default bg-background-main-secondary p-3 sm:w-95.25 sm:p-4">
      <div className="flex items-center justify-between">
        {/* Left: pastel status pill + plain count (design) */}
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-pill px-2 py-0.5 text-xs ${STATUS_PILL_TEXT}`}
            style={{ backgroundColor: cfg.pillFill }}
          >
            <StatusIcon status={status} className="size-3.5" inheritColor />
            {cfg.label}
          </span>
          <span className="text-xs text-text-secondary">
            {totalCount ?? issueIds.length}
          </span>
        </div>

        {/* Right: hide + add (design shows the eye icon directly) */}
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  aria-label={`Hide ${cfg.label} column`}
                  className="text-icon-secondary aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  disabled={!canHide}
                  focusableWhenDisabled
                  onClick={() => viewStoreApi.getState().hideStatus(status)}
                  size="icon-sm"
                  variant="ghost"
                />
              }
            >
              <EyeOff className="size-4" />
            </TooltipTrigger>
            <TooltipContent>
              {canHide ? 'Hide column' : 'At least one column stays visible'}
            </TooltipContent>
          </Tooltip>
          {onCreateIssue ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Add ${cfg.label} issue`}
                    className="text-icon-secondary"
                    onClick={() => onCreateIssue({ status })}
                  />
                }
              >
                <Plus className="size-4" />
              </TooltipTrigger>
              <TooltipContent>Add issue</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </div>
      <div
        ref={setNodeRef}
        className={`mt-4 flex min-h-[200px] flex-1 flex-col gap-2 overflow-y-auto rounded-md transition-colors ${
          isOver ? 'bg-accent/60' : ''
        }`}
      >
        <SortableContext
          items={issueIds}
          strategy={verticalListSortingStrategy}
        >
          {resolvedIssues.map((issue) => (
            <DraggableBoardCard
              key={issue.id}
              issue={issue}
              childProgress={childProgressMap?.get(issue.id)}
              projectTitle={
                issue.project_id
                  ? projectTitleById?.get(issue.project_id)
                  : undefined
              }
              team={teamChips?.get(issue.id)}
            />
          ))}
        </SortableContext>
        {issueIds.length === 0 && (
          <p className="py-8 text-center text-xs text-muted-foreground">
            No issues
          </p>
        )}
        {footer}
      </div>
    </div>
  )
}
