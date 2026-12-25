import { useId, useState } from 'react'
import { Result } from 'better-result'
import { toast } from 'sonner'
import type { Agent } from '@garden/core/types'
import type { Automation } from '@/lib/api'
import { Button } from '@garden/ui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from '@garden/ui/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@garden/ui/components/ui/select'
import { useCreateAutomationTrigger, useUpdateAutomation } from './mutations'
import {
  TriggerConfigSection,
  getDefaultTriggerConfig,
  toCronExpression,
  type TriggerConfig,
} from './trigger-config'

const PRIORITY_OPTIONS = [
  { value: 'urgent', label: 'Urgent' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
  { value: 'none', label: 'None' },
]

export function EditAutomationDialog({
  open,
  onOpenChange,
  automation,
  agents,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  automation: Automation
  agents: Agent[]
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogTitle>Edit Automation</DialogTitle>
        {/* Mounted per opening, so the form starts from the saved automation
            and a refetch while it is open no longer overwrites what is being
            typed; a cancelled edit is gone the next time. */}
        {open ? (
          <EditAutomationForm
            key={automation.id}
            automation={automation}
            agents={agents}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function EditAutomationForm({
  automation,
  agents,
  onDone,
}: {
  automation: Automation
  agents: Agent[]
  onDone: () => void
}) {
  const fieldId = useId()
  const updateAutomation = useUpdateAutomation()
  const [title, setTitle] = useState(automation.title)
  const [description, setDescription] = useState(automation.description ?? '')
  const [assigneeId, setAssigneeId] = useState(automation.assignee_agent_id)
  const [priority, setPriority] = useState(automation.priority)

  const activeAgents = agents.filter((agent) => !agent.archived_at)
  const submitting = updateAutomation.isPending

  const handleSubmit = async () => {
    if (!title.trim() || !assigneeId || submitting) return
    const result = await Result.tryPromise(() =>
      updateAutomation.mutateAsync({
        id: automation.id,
        title: title.trim(),
        description: description.trim() || null,
        assignee_agent_id: assigneeId,
        priority,
      }),
    )
    if (Result.isError(result)) {
      toast.error(
        result.error instanceof Error
          ? result.error.message
          : 'Failed to update automation',
      )
      return
    }
    onDone()
    toast.success('Automation updated')
  }

  return (
    <div className="space-y-4 pt-2">
      <div>
        <label
          htmlFor={`${fieldId}-name`}
          className="text-xs font-medium text-muted-foreground"
        >
          Name
        </label>
        <input
          id={`${fieldId}-name`}
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
          autoFocus
        />
      </div>
      <div>
        <label
          htmlFor={`${fieldId}-prompt`}
          className="text-xs font-medium text-muted-foreground"
        >
          Prompt
        </label>
        <textarea
          id={`${fieldId}-prompt`}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          rows={6}
          className="mt-1 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
        />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs font-medium text-muted-foreground">
            Agent
          </label>
          <Select
            value={assigneeId}
            onValueChange={(value) => value && setAssigneeId(value)}
          >
            <SelectTrigger className="mt-1 w-full">
              <SelectValue placeholder="Select agent..." />
            </SelectTrigger>
            <SelectContent>
              {activeAgents.map((agent) => (
                <SelectItem key={agent.id} value={agent.id}>
                  {agent.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <label className="text-xs font-medium text-muted-foreground">
            Priority
          </label>
          <Select
            value={priority}
            onValueChange={(value) =>
              value && setPriority(value as Automation['priority'])
            }
          >
            <SelectTrigger className="mt-1 w-full">
              <SelectValue placeholder="Medium" />
            </SelectTrigger>
            <SelectContent>
              {PRIORITY_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="flex justify-end gap-2 pt-1">
        <Button size="sm" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={handleSubmit}
          disabled={!title.trim() || !assigneeId || submitting}
        >
          {submitting ? 'Saving...' : 'Save'}
        </Button>
      </div>
    </div>
  )
}

export function AddTriggerDialog({
  open,
  onOpenChange,
  automationId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  automationId: string
}) {
  const fieldId = useId()
  const createTrigger = useCreateAutomationTrigger()
  const [config, setConfig] = useState<TriggerConfig>(getDefaultTriggerConfig)
  const [label, setLabel] = useState('')

  const handleSubmit = async () => {
    const cronExpression = toCronExpression(config)
    if (createTrigger.isPending || !cronExpression.trim()) return
    const result = await Result.tryPromise(() =>
      createTrigger.mutateAsync({
        automationId,
        kind: 'schedule',
        cron_expression: cronExpression,
        timezone: config.timezone,
        label: label.trim() || null,
      }),
    )
    if (Result.isError(result)) {
      toast.error(
        result.error instanceof Error
          ? result.error.message
          : 'Failed to add trigger',
      )
      return
    }
    onOpenChange(false)
    setConfig(getDefaultTriggerConfig())
    setLabel('')
    toast.success('Trigger added')
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogTitle>Add Trigger</DialogTitle>
        <div className="space-y-4 pt-2">
          <TriggerConfigSection config={config} onChange={setConfig} />
          <div>
            <label
              htmlFor={`${fieldId}-label`}
              className="text-xs font-medium text-muted-foreground"
            >
              Label (optional)
            </label>
            <input
              id={`${fieldId}-label`}
              type="text"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="e.g. Weekday morning"
              className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
          <div className="flex justify-end pt-1">
            <Button
              size="sm"
              onClick={handleSubmit}
              disabled={createTrigger.isPending}
            >
              {createTrigger.isPending ? 'Adding...' : 'Add trigger'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
