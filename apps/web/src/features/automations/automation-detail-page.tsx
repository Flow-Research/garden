import { useState } from 'react'
import { Result } from 'better-result'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, Pencil, Play, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import { Switch } from '@garden/ui/components/ui/switch'
import { ConfirmDialog } from '@garden/ui/components/common/confirm-dialog'
import { Skeleton } from '@garden/ui/components/ui/skeleton'
import { LoadError } from '@garden/ui/components/common/load-error'
import { useDevSettingsStore } from '@/features/settings/dev-settings-store'
import { isMissingError } from '@/lib/api/errors'
import { useActorName } from '@/lib/workspace/hooks'
import { agentListOptions } from '@/lib/workspace/queries'
import {
  useDeleteAutomation,
  useTriggerAutomation,
  useUpdateAutomation,
} from './mutations'
import { automationDetailOptions, automationRunsOptions } from './queries'
import { AutomationRunList } from './automation-run-list'
import {
  InstructionsPanel,
  LimitsPanel,
  WhenItRunsPanel,
} from './automation-detail-panels'
import {
  AddTriggerDialog,
  EditAutomationDialog,
} from './automation-edit-dialogs'

function errorText(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

/** One workflow: on/off, edit and run controls, its runs, and its setup. */
export function AutomationDetailPage({
  automationId,
  onBack,
  onDeleted,
}: {
  automationId: string
  onBack?: () => void
  onDeleted?: () => void
}) {
  const wsId = useWorkspaceId()
  const debugMode = useDevSettingsStore((state) => state.debugMode)
  const { getActorName } = useActorName()
  const detailQuery = useQuery(automationDetailOptions(wsId, automationId))
  const { data, isLoading } = detailQuery
  const runsQuery = useQuery(
    automationRunsOptions(wsId, automationId, debugMode),
  )
  const runs = runsQuery.data ?? []
  const { data: agents = [] } = useQuery(agentListOptions(wsId))
  const updateAutomation = useUpdateAutomation()
  const deleteAutomation = useDeleteAutomation()
  const triggerAutomation = useTriggerAutomation()
  const [triggerDialogOpen, setTriggerDialogOpen] = useState(false)
  const [editDialogOpen, setEditDialogOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  if (isLoading) {
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-4 p-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 w-full" />
      </div>
    )
  }

  // Only a 404 or 403 means it is gone; other failures can be retried.
  if (!data && detailQuery.isError && !isMissingError(detailQuery.error)) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <LoadError
          message="Could not load this workflow."
          onRetry={() => void detailQuery.refetch()}
          retrying={detailQuery.isFetching}
        />
      </div>
    )
  }

  if (!data) {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground">
        Workflow not found
      </div>
    )
  }

  const { automation, triggers } = data
  const isOn = automation.status === 'active'
  const togglingStatus = updateAutomation.isPending

  const handleRunNow = async () => {
    const result = await Result.tryPromise(() =>
      triggerAutomation.mutateAsync(automationId),
    )
    if (Result.isError(result)) {
      toast.error(errorText(result.error, 'Could not start a run'))
      return
    }
    // The skip policy saves a skipped run instead of starting one (202).
    if (result.value.status === 'skipped') {
      toast('Not started: another run was still going')
      return
    }
    toast.success('Run started')
  }

  const handleDelete = async () => {
    const result = await Result.tryPromise(() =>
      deleteAutomation.mutateAsync(automationId),
    )
    if (Result.isError(result)) {
      toast.error(errorText(result.error, 'Could not delete the workflow'))
      // Keep the confirm dialog open so the delete can be retried.
      throw result.error
    }
    toast.success('Workflow deleted')
    onDeleted?.()
  }

  const handleToggleStatus = (turnOn: boolean) => {
    updateAutomation.mutate(
      { id: automationId, status: turnOn ? 'active' : 'paused' },
      {
        onSuccess: () =>
          toast.success(turnOn ? 'Workflow turned on' : 'Workflow turned off'),
        onError: (error) =>
          toast.error(
            errorText(
              error,
              turnOn
                ? 'Could not turn the workflow on'
                : 'Could not turn the workflow off',
            ),
          ),
      },
    )
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 sm:px-8">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-2">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex w-fit items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3.5" />
              Workflows
            </button>
            <h1 className="text-2xl font-semibold tracking-tight break-words">
              {automation.title}
            </h1>
            <p className="text-sm text-muted-foreground">
              Runs as {getActorName('agent', automation.assignee_agent_id)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex h-9 items-center gap-2 rounded-md border bg-card px-3 text-sm font-medium">
              <Switch
                checked={isOn}
                disabled={togglingStatus || automation.status === 'archived'}
                onCheckedChange={handleToggleStatus}
              />
              On
            </label>
            <Button variant="outline" onClick={() => setEditDialogOpen(true)}>
              <Pencil className="mr-1 size-3.5" />
              Edit
            </Button>
            <Button
              onClick={handleRunNow}
              disabled={!isOn || triggerAutomation.isPending}
              aria-describedby={isOn ? undefined : 'run-now-off-hint'}
            >
              <Play className="mr-1 size-3.5" />
              {triggerAutomation.isPending ? 'Starting…' : 'Run now'}
            </Button>
          </div>
          {isOn ? null : (
            <p
              id="run-now-off-hint"
              className="w-full text-xs text-muted-foreground sm:text-right"
            >
              Turn the workflow on to run it.
            </p>
          )}
        </header>

        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <main className="flex min-w-0 flex-col gap-6">
            <AutomationRunList
              runs={runs}
              loading={runsQuery.isLoading}
              error={
                !runsQuery.data && runsQuery.isError
                  ? {
                      onRetry: () => void runsQuery.refetch(),
                      retrying: runsQuery.isFetching,
                    }
                  : null
              }
              debugMode={debugMode}
            />
            <div>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="mr-1 size-3.5" />
                Delete workflow
              </Button>
            </div>
          </main>
          <aside aria-label="Setup" className="flex flex-col gap-4">
            <WhenItRunsPanel
              automation={automation}
              triggers={triggers}
              onAddSchedule={() => setTriggerDialogOpen(true)}
            />
            <InstructionsPanel
              automation={automation}
              onEdit={() => setEditDialogOpen(true)}
            />
            <LimitsPanel budget={data.run_token_budget} runs={runs} />
          </aside>
        </div>
      </div>

      <AddTriggerDialog
        open={triggerDialogOpen}
        onOpenChange={setTriggerDialogOpen}
        automationId={automationId}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${automation.title}?`}
        description="It stops running on all of its schedules and is removed from Workflows. Its run history is kept."
        confirmLabel="Delete workflow"
        pendingLabel="Deleting…"
        tone="destructive"
        onConfirm={handleDelete}
      />
      <EditAutomationDialog
        open={editDialogOpen}
        onOpenChange={setEditDialogOpen}
        automation={automation}
        agents={agents}
      />
    </div>
  )
}
