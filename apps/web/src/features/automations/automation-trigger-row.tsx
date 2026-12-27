import { useState } from 'react'
import { Result } from 'better-result'
import { Clock, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { formatDateTime } from '@garden/core/format'
import type { AutomationTrigger } from '@/lib/api'
import { Button } from '@garden/ui/components/ui/button'
import { ConfirmDialog } from '@garden/ui/components/common/confirm-dialog'
import { useDeleteAutomationTrigger } from './mutations'
import { describeTrigger, parseCronExpression } from './trigger-config'

export function TriggerRow({
  trigger,
  automationId,
}: {
  trigger: AutomationTrigger
  automationId: string
}) {
  const deleteTrigger = useDeleteAutomationTrigger()
  const [confirmDelete, setConfirmDelete] = useState(false)

  const handleDelete = async () => {
    const result = await Result.tryPromise(() =>
      deleteTrigger.mutateAsync({ automationId, triggerId: trigger.id }),
    )
    if (Result.isError(result)) {
      toast.error(
        result.error instanceof Error
          ? result.error.message
          : 'Failed to delete trigger',
      )
      // Keep the confirm dialog open so the delete can be retried.
      throw result.error
    }
    toast.success('Trigger deleted')
  }

  return (
    <div className="flex items-center gap-3 rounded-md border px-3 py-2">
      <Clock className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium capitalize">{trigger.kind}</span>
          {trigger.label ? (
            <span className="text-xs text-muted-foreground">
              ({trigger.label})
            </span>
          ) : null}
          {!trigger.enabled ? (
            <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
              Disabled
            </span>
          ) : null}
        </div>
        {trigger.cron_expression ? (
          // In words, with the raw cron kept as a hint; it used to be raw
          // cron only.
          <div className="mt-0.5 text-xs text-muted-foreground">
            {describeTrigger(
              parseCronExpression(
                trigger.cron_expression,
                trigger.timezone ?? 'UTC',
              ),
            )}
            <span className="ml-1.5 font-mono text-[11px] opacity-70">
              {trigger.cron_expression}
            </span>
          </div>
        ) : null}
        {trigger.next_run_at ? (
          <div className="text-xs text-muted-foreground">
            Next: {formatDateTime(trigger.next_run_at)}
          </div>
        ) : null}
      </div>
      <Button
        aria-label="Delete trigger"
        size="icon"
        variant="ghost"
        className="size-7 shrink-0"
        onClick={() => setConfirmDelete(true)}
      >
        <Trash2 className="size-3.5 text-muted-foreground" />
      </Button>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete trigger?"
        description="The automation will no longer run on this schedule. This cannot be undone."
        confirmLabel="Delete trigger"
        pendingLabel="Deleting…"
        tone="destructive"
        onConfirm={handleDelete}
      />
    </div>
  )
}
