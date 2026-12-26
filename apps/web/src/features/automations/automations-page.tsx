import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import type { AutomationListItem } from '@/lib/api'
import {
  isFailingAutomation,
  isQuietAutomation,
} from '@/lib/api/automations-contract'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import { Skeleton } from '@garden/ui/components/ui/skeleton'
import { LoadError } from '@garden/ui/components/common/load-error'
import { cn } from '@garden/ui/lib/utils'
import { agentListOptions } from '@/lib/workspace/queries'
import { automationListOptions } from './queries'
import type { AutomationTemplate } from './automation-templates'
import { CreateAutomationDialog } from './create-automation-dialog'
import { AutomationListEmpty } from './automation-list-empty'
import {
  AutomationListRow,
  type AutomationOpenTarget,
} from './automation-list-row'

type ListFilter = 'all' | 'failing' | 'quiet'

const FILTER_MATCH: Record<ListFilter, (item: AutomationListItem) => boolean> =
  {
    all: () => true,
    failing: isFailingAutomation,
    quiet: isQuietAutomation,
  }

const FILTERS: Array<{ id: ListFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'failing', label: 'Failing' },
  { id: 'quiet', label: 'Gone quiet' },
]

const COUNT_CARDS: Array<{
  id: Exclude<ListFilter, 'all'>
  label: string
  description: string
  tone: string
}> = [
  {
    id: 'failing',
    label: 'Failing',
    description: 'The last finished run failed',
    tone: 'text-text-danger-default',
  },
  {
    id: 'quiet',
    label: 'Gone quiet',
    description: 'Turned on, but missed a scheduled run',
    tone: 'text-text-warning-default',
  },
]

/** The Workflows list: health counts, filters, and one row per workflow. */
export function AutomationsPage({
  onOpenAutomation,
}: {
  onOpenAutomation?: (automation: AutomationOpenTarget) => void
}) {
  const wsId = useWorkspaceId()
  const automationsQuery = useQuery(automationListOptions(wsId))
  const { data, isLoading } = automationsQuery
  const automations = data?.automations ?? []
  const [filter, setFilter] = useState<ListFilter>('all')
  const [createOpen, setCreateOpen] = useState(false)
  const [selectedTemplate, setSelectedTemplate] =
    useState<AutomationTemplate | null>(null)
  const { data: agents = [] } = useQuery({
    ...agentListOptions(wsId),
    enabled: createOpen,
  })
  const now = new Date()

  const openCreate = (template?: AutomationTemplate) => {
    setSelectedTemplate(template ?? null)
    setCreateOpen(true)
  }
  const count = (id: ListFilter) => automations.filter(FILTER_MATCH[id]).length
  const visible = automations.filter(FILTER_MATCH[filter])

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8 sm:py-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-semibold tracking-tight">Workflows</h1>
            <p className="text-sm text-muted-foreground">
              Standing jobs your agents run on a schedule. Each one says what it
              does, when, and how its recent runs went.
            </p>
          </div>
          <Button data-tour="workflows-new" onClick={() => openCreate()}>
            <Plus className="mr-1 size-4" />
            New workflow
          </Button>
        </header>

        {isLoading ? (
          <div className="flex flex-col gap-2" aria-label="Loading workflows">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-20 w-full rounded-xl" />
            ))}
          </div>
        ) : automationsQuery.isError && !data ? (
          <LoadError
            className="justify-center py-16"
            message="Could not load workflows."
            onRetry={() => void automationsQuery.refetch()}
            retrying={automationsQuery.isFetching}
          />
        ) : automations.length === 0 ? (
          <AutomationListEmpty onCreate={openCreate} />
        ) : (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {COUNT_CARDS.map((card) => (
                <div
                  key={card.id}
                  className="flex flex-col gap-1 rounded-xl border bg-card px-4 py-3"
                >
                  <span className={cn('text-sm font-medium', card.tone)}>
                    {card.label}
                  </span>
                  <span className="text-2xl font-semibold tabular-nums">
                    {count(card.id)}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    {card.description}
                  </span>
                </div>
              ))}
            </div>

            <nav aria-label="Filter workflows" className="flex flex-wrap gap-2">
              {FILTERS.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  aria-pressed={filter === entry.id}
                  onClick={() => setFilter(entry.id)}
                  className={cn(
                    'h-9 rounded-full border px-3.5 text-sm font-medium transition-colors',
                    filter === entry.id
                      ? 'border-foreground bg-foreground text-background'
                      : 'bg-card text-muted-foreground hover:bg-accent/40',
                  )}
                >
                  {entry.label} {count(entry.id)}
                </button>
              ))}
            </nav>

            <div className="divide-y overflow-hidden rounded-xl border bg-card">
              {visible.length === 0 ? (
                <p className="px-5 py-10 text-center text-sm text-muted-foreground">
                  No workflows match this filter.
                </p>
              ) : (
                visible.map((automation) => (
                  <AutomationListRow
                    key={automation.id}
                    automation={automation}
                    now={now}
                    onOpenAutomation={onOpenAutomation}
                  />
                ))
              )}
            </div>
          </>
        )}
      </div>

      <CreateAutomationDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        template={selectedTemplate}
        agents={agents}
        onCreated={onOpenAutomation}
      />
    </div>
  )
}
