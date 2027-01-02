import { useMemo } from 'react'
import { Columns3, Database, Funnel, List, Plus, Search } from 'lucide-react'
import type { Issue } from '@garden/core/types'
import {
  useViewStore,
  useViewStoreApi,
} from '@garden/app-state/issues/stores/view-store-context'
import { Button } from '@garden/ui/components/ui/button'
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@garden/ui/components/ui/drawer'
import { useIsMobile } from '@garden/ui/hooks/use-mobile'
import { Input } from '@garden/ui/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@garden/ui/components/ui/popover'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@garden/ui/components/ui/tooltip'
import { cn } from '@garden/ui/lib/utils'
import {
  IssueFilterTray,
  countIssues,
  numberOfActiveFilters,
} from '@/features/issues/components/issue-filter-tray'

/** Design pill tab chrome shared by the Team detail and member tabs. */
export const TEAM_TABS_LIST_CLASS =
  'h-auto gap-2 rounded-none bg-transparent p-0'

export const TEAM_TAB_TRIGGER_CLASS = cn(
  'h-8 gap-2 rounded-pill border-[0.5px] border-border-default bg-background-main-secondary px-4 text-sm font-normal text-text-default',
  'data-active:border-border-brand-secondary data-active:bg-background-brand-tertiary data-active:text-text-brand-secondary',
  'group-data-[variant=default]/tabs-list:data-active:shadow-none',
  'dark:text-text-default dark:hover:text-text-default',
  'dark:data-active:bg-background-brand-tertiary dark:data-active:text-text-brand-secondary',
)

/** Design toolbar buttons: transparent, hairline border, secondary text. */
export const TOOLBAR_BUTTON_CLASS =
  'h-8 gap-2 rounded-md border-[0.5px] border-border-default bg-transparent px-3 text-sm font-normal text-text-secondary shadow-none hover:bg-background-main-secondary'

/** Design search field: gray fill, no border, leading search glyph. */
export function SearchField({
  label,
  onChange,
  placeholder,
  value,
}: {
  label: string
  onChange: (value: string) => void
  placeholder: string
  value: string
}) {
  return (
    <div className="relative w-[21.25rem] max-w-full">
      <Search className="pointer-events-none absolute z-10 left-3 top-1/2 size-4 -translate-y-1/2 text-icon-secondary" />
      <Input
        aria-label={label}
        className="h-8 rounded-md border-0 bg-background-main-secondary pl-9 shadow-none placeholder:text-text-secondary"
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        value={value}
      />
    </div>
  )
}

/**
 * Design Export Data button. Surfaces with a client-side export pass
 * `onExport`; the rest (the issues toolbars) still render it disabled.
 */
export function ExportDataButton({ onExport }: { onExport?: () => void }) {
  return (
    <Button
      className={TOOLBAR_BUTTON_CLASS}
      disabled={!onExport}
      onClick={onExport}
      variant="outline"
    >
      <Database className="size-4" />
      Export Data
    </Button>
  )
}

/**
 * List/board toggle for the Team issues surfaces. Replaces the old
 * Issues/Tasks pill split: there is one Issues view now and this button flips
 * it between the list and the kanban board. Reads/writes the surrounding
 * view-store provider so the toggle, the toolbar filters, and the panel below
 * stay on the same state. Mirrors the icon-button toggle in the workspace
 * Issues header.
 */
export function ViewModeToggle() {
  const viewMode = useViewStore((s) => s.viewMode)
  const actions = useViewStoreApi().getState()
  const label =
    viewMode === 'board' ? 'Switch to list view' : 'Switch to board view'
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            aria-label={label}
            className={TOOLBAR_BUTTON_CLASS}
            onClick={() =>
              actions.setViewMode(viewMode === 'board' ? 'list' : 'board')
            }
            variant="outline"
          />
        }
      >
        {viewMode === 'board' ? (
          <List className="size-4" />
        ) : (
          <Columns3 className="size-4" />
        )}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * Filter popover for the Team issue surfaces, shown as a bottom sheet on
 * mobile where a popover is cramped. Reads and writes the
 * surrounding `teamIssueViewStore` provider, so the panel below applies the
 * same filters.
 */
export function IssueFilterButton({ issues }: { issues: Issue[] }) {
  const actions = useViewStoreApi().getState()
  const statusFilters = useViewStore((s) => s.statusFilters)
  const priorityFilters = useViewStore((s) => s.priorityFilters)
  const assigneeFilters = useViewStore((s) => s.assigneeFilters)
  const includeNoAssignee = useViewStore((s) => s.includeNoAssignee)
  const creatorFilters = useViewStore((s) => s.creatorFilters)
  const projectFilters = useViewStore((s) => s.projectFilters)
  const includeNoProject = useViewStore((s) => s.includeNoProject)
  const counts = useMemo(() => countIssues(issues), [issues])
  const isMobile = useIsMobile()
  const filterCount = numberOfActiveFilters({
    statusFilters,
    priorityFilters,
    assigneeFilters,
    includeNoAssignee,
    creatorFilters,
    projectFilters,
    includeNoProject,
  })

  const trigger = (
    <Button className={TOOLBAR_BUTTON_CLASS} variant="outline">
      <Funnel className="size-4" />
      Filter
      {filterCount ? (
        <span className="flex size-4 items-center justify-center rounded-full bg-primary text-[10px] text-primary-foreground">
          {filterCount}
        </span>
      ) : null}
    </Button>
  )
  const tray = (
    <IssueFilterTray
      actions={actions}
      counts={counts}
      state={{
        statusFilters,
        priorityFilters,
        assigneeFilters,
        includeNoAssignee,
        creatorFilters,
        projectFilters,
        includeNoProject,
      }}
    />
  )

  if (isMobile) {
    return (
      <Drawer showSwipeHandle>
        <DrawerTrigger render={trigger} />
        <DrawerContent className="max-h-[80dvh] pb-[env(safe-area-inset-bottom)]">
          <DrawerTitle className="px-4 pt-2 pb-1 text-base font-medium text-text-default">
            Filter
          </DrawerTitle>
          <div className="min-h-0 overflow-y-auto px-4 pb-4">{tray}</div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <Popover>
      <PopoverTrigger render={trigger} />
      <PopoverContent
        align="end"
        className="max-h-[min(70vh,38rem)] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto p-4"
      >
        {tray}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Issues toolbar for the member Teams view: search, filter, list/board
 * toggle and New Issue. Lives inside the shared `teamIssueViewStore`
 * provider. The Team detail page uses search and filter only.
 */
export function IssuesToolbar({
  issues,
  onCreateIssue,
  onSearchChange,
  search,
}: {
  issues: Issue[]
  onCreateIssue: () => void
  onSearchChange: (value: string) => void
  search: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <SearchField
        label="Search issues"
        onChange={onSearchChange}
        placeholder="Search issues..."
        value={search}
      />
      <IssueFilterButton issues={issues} />
      <ExportDataButton />
      <ViewModeToggle />
      <Button className="h-8 gap-2 rounded-md px-3" onClick={onCreateIssue}>
        <Plus className="size-4" />
        New Issue
      </Button>
    </div>
  )
}
