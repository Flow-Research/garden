import { useState } from 'react'
import { Result } from 'better-result'
import { useQuery } from '@tanstack/react-query'
import { Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import { createAutomationExecutionConfig } from '@garden/core/automations/templates'
import type { Agent } from '@garden/core/types'
import type { Automation } from '@/lib/api'
import { useWorkspaceId } from '@garden/app-state/hooks'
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
import { ActorAvatar as ActorAvatarBase } from '@garden/ui/components/common/actor-avatar'
import { cn } from '@garden/ui/lib/utils'
import {
  connectionListOptions,
  skillListOptions,
} from '@/lib/workspace/queries'
import { useCreateAutomation } from './mutations'
import { TriggerConfigSection, toCronExpression } from './trigger-config'
import { useCreateAutomationDialogStore } from './create-automation-dialog-store'
import { TEMPLATES, type AutomationTemplate } from './automation-templates'
import { AdvancedOptions } from './create-automation-advanced'
import {
  Field,
  SectionLabel,
  TemplateDetail,
  TemplateRow,
  agentInitials,
  describeTriggerShort,
} from './create-automation-dialog-parts'

export function CreateAutomationDialog({
  open,
  onOpenChange,
  template,
  agents,
  onCreated,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  template?: AutomationTemplate | null
  agents: Agent[]
  onCreated?: (automation: Automation) => void
}) {
  const wsId = useWorkspaceId()
  const createAutomation = useCreateAutomation()
  // Pure consumers: the app shell warms these caches upstream at mount,
  // so by the time the dialog opens the data is already there and these
  // hooks just subscribe — the dialog is not a caller.
  const { data: skills = [] } = useQuery({
    ...skillListOptions(wsId),
    enabled: open,
  })
  const { data: connections } = useQuery({
    ...connectionListOptions(wsId),
    enabled: open,
  })
  const liveConnectors = (connections?.integrations ?? []).filter(
    (integration) =>
      integration.status === 'connected' || integration.status === 'degraded',
  )
  const title = useCreateAutomationDialogStore((state) => state.title)
  const description = useCreateAutomationDialogStore(
    (state) => state.description,
  )
  const assigneeId = useCreateAutomationDialogStore((state) => state.assigneeId)
  const triggerConfig = useCreateAutomationDialogStore(
    (state) => state.triggerConfig,
  )
  const selectedTemplate = useCreateAutomationDialogStore(
    (state) => state.selectedTemplate,
  )
  const selectedSkillSlugs = useCreateAutomationDialogStore(
    (state) => state.selectedSkillSlugs,
  )
  const selectedConnectorIds = useCreateAutomationDialogStore(
    (state) => state.selectedConnectorIds,
  )
  const selectedToolNames = useCreateAutomationDialogStore(
    (state) => state.selectedToolNames,
  )
  const setTitle = useCreateAutomationDialogStore((state) => state.setTitle)
  const setDescription = useCreateAutomationDialogStore(
    (state) => state.setDescription,
  )
  const setAssigneeId = useCreateAutomationDialogStore(
    (state) => state.setAssigneeId,
  )
  const setTriggerConfig = useCreateAutomationDialogStore(
    (state) => state.setTriggerConfig,
  )
  const applyTemplate = useCreateAutomationDialogStore(
    (state) => state.applyTemplate,
  )
  const resetDraft = useCreateAutomationDialogStore((state) => state.reset)
  const [appliedTemplate, setAppliedTemplate] = useState<
    AutomationTemplate | null | undefined
  >(null)

  if (template !== appliedTemplate && open) {
    setAppliedTemplate(template)
    applyTemplate(template ?? null)
  }

  const activeAgents = agents.filter((agent) => !agent.archived_at)
  const submitting = createAutomation.isPending
  const selectedAgent = activeAgents.find((agent) => agent.id === assigneeId)

  const handleSubmit = async () => {
    if (!title.trim() || !assigneeId || submitting) return
    const requiredConnectors = selectedConnectorIds.filter(
      (
        connectorId,
      ): connectorId is 'github' | 'slack' | 'gmail' | 'google-drive' =>
        ['github', 'slack', 'gmail', 'google-drive'].includes(connectorId),
    )
    const templateCapabilities = selectedTemplate?.executionConfig?.capabilities
    const executionConfig = createAutomationExecutionConfig({
      templateId:
        selectedTemplate?.executionConfig?.templateId ?? 'custom-automation',
      templateVersion: selectedTemplate?.executionConfig?.templateVersion ?? 1,
      capabilities: {
        browser:
          templateCapabilities?.browser === true ||
          selectedToolNames.some((tool) => tool.startsWith('browser_')),
        sandbox:
          templateCapabilities?.sandbox === true ||
          selectedToolNames.some((tool) => tool.includes('sandbox')),
        github:
          templateCapabilities?.github === true ||
          selectedConnectorIds.includes('github'),
      },
      requiredSkills: selectedSkillSlugs,
      requiredConnectors,
      inputContract: selectedTemplate?.executionConfig?.runContract.input,
      outputContract: selectedTemplate?.executionConfig?.runContract.output,
    })
    const result = await Result.tryPromise(() =>
      createAutomation.mutateAsync({
        title: title.trim(),
        description: description.trim() || null,
        assignee_agent_id: assigneeId,
        priority: 'medium',
        system_prompt: selectedTemplate?.systemPrompt ?? null,
        execution_config: executionConfig,
        output_config: selectedTemplate?.outputConfig ?? null,
        category: selectedTemplate?.category ?? null,
        tags: selectedTemplate?.tags ?? [],
        template_source: selectedTemplate?.templateSource ?? null,
        trigger: {
          kind: 'schedule',
          cron_expression: toCronExpression(triggerConfig),
          timezone: triggerConfig.timezone,
        },
      }),
    )
    if (Result.isError(result)) {
      toast.error(
        result.error instanceof Error
          ? result.error.message
          : 'Failed to create automation',
      )
      return
    }
    onOpenChange(false)
    resetDraft()
    toast.success('Automation created')
    onCreated?.(result.value.automation)
  }

  const previewLine = (() => {
    const agentLabel = selectedAgent?.name ?? 'an agent'
    return `Runs ${describeTriggerShort(triggerConfig)} as ${agentLabel}.`
  })()

  const detailTemplate = selectedTemplate
    ? (TEMPLATES.find(
        (candidate) =>
          (candidate.templateSource &&
            candidate.templateSource === selectedTemplate.templateSource) ||
          candidate.title === selectedTemplate.title,
      ) ?? null)
    : null
  const detailPromptSource = detailTemplate?.prompt ?? selectedTemplate?.prompt
  const detailConnectors =
    detailTemplate?.executionConfig?.requiredConnectors ??
    selectedTemplate?.executionConfig?.requiredConnectors ??
    []
  const detailSkills =
    detailTemplate?.executionConfig?.requiredSkills ??
    selectedTemplate?.executionConfig?.requiredSkills ??
    []
  const detailTags = detailTemplate?.tags ?? selectedTemplate?.tags ?? []

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          '!w-[min(94vw,35rem)] !max-w-[min(94vw,35rem)] sm:!max-w-[min(94vw,35rem)]',
          'flex max-h-[88vh] flex-col gap-0 overflow-hidden rounded-[18px] border-0 p-0',
          'bg-popover shadow-5 backdrop-blur-2xl',
        )}
      >
        <div className="border-b border-border px-5 pt-5 pb-3.5">
          <DialogTitle className="text-[15px] font-medium tracking-tight">
            New automation
          </DialogTitle>
          <p className="mt-1 line-clamp-1 text-[11.5px] text-muted-foreground">
            {previewLine}
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pt-4 pb-5">
          <div className="space-y-5">
            <section>
              <SectionLabel>Template</SectionLabel>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                <TemplateRow
                  icon={Sparkles}
                  title="Custom"
                  selected={!selectedTemplate}
                  onClick={() => applyTemplate(null)}
                />
                {TEMPLATES.map((candidate) => (
                  <TemplateRow
                    key={candidate.templateSource ?? candidate.title}
                    icon={candidate.icon}
                    title={candidate.title}
                    selected={
                      (selectedTemplate?.templateSource &&
                        selectedTemplate.templateSource ===
                          candidate.templateSource) ||
                      selectedTemplate?.title === candidate.title
                    }
                    onClick={() => applyTemplate(candidate)}
                  />
                ))}
              </div>

              <TemplateDetail
                title={detailTemplate?.title ?? 'Custom'}
                summary={
                  detailTemplate?.summary ??
                  'Start blank. Write the prompt yourself and choose tools and skills under Advanced.'
                }
                promptPreview={detailPromptSource}
                frequency={detailTemplate?.frequency ?? triggerConfig.frequency}
                time={detailTemplate?.time ?? triggerConfig.time}
                connectors={detailConnectors}
                skills={detailSkills}
                tags={detailTags}
                category={detailTemplate?.category}
              />
            </section>

            <Field label="Name">
              <input
                type="text"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="e.g. Daily code review"
                className={cn(
                  'h-9 w-full rounded-[6px] border border-border bg-card px-3 text-sm outline-none transition-colors',
                  'focus:border-success/60 focus:ring-2 focus:ring-success/15',
                )}
                autoFocus
              />
            </Field>

            <Field label="Prompt">
              <textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Step-by-step instructions for the agent…"
                rows={4}
                className={cn(
                  'w-full resize-y rounded-[6px] border border-border bg-card px-3 py-2 text-sm leading-relaxed outline-none transition-colors',
                  'focus:border-success/60 focus:ring-2 focus:ring-success/15',
                )}
              />
            </Field>

            <Field label="Run as">
              <Select
                value={assigneeId}
                onValueChange={(value) => value && setAssigneeId(value)}
              >
                <SelectTrigger className="h-9 w-full rounded-[6px] border-border bg-card transition-colors hover:border-foreground/20 focus:ring-2 focus:ring-success/15">
                  <SelectValue placeholder="Select an agent">
                    {() =>
                      selectedAgent ? (
                        <span className="flex items-center gap-2">
                          <ActorAvatarBase
                            name={selectedAgent.name}
                            initials={agentInitials(selectedAgent.name)}
                            avatarUrl={selectedAgent.avatar_url}
                            isAgent
                            size={18}
                          />
                          <span className="truncate text-sm">
                            {selectedAgent.name}
                          </span>
                        </span>
                      ) : (
                        <span className="text-muted-foreground">
                          Select an agent
                        </span>
                      )
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {activeAgents.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id}>
                      <span className="flex items-center gap-2">
                        <ActorAvatarBase
                          name={agent.name}
                          initials={agentInitials(agent.name)}
                          avatarUrl={agent.avatar_url}
                          isAgent
                          size={18}
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-sm leading-tight">
                            {agent.name}
                          </span>
                          {agent.description ? (
                            <span className="truncate text-[11px] leading-tight text-muted-foreground">
                              {agent.description}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>

            <Field label="Schedule">
              <TriggerConfigSection
                config={triggerConfig}
                onChange={setTriggerConfig}
              />
            </Field>

            <AdvancedOptions skills={skills} liveConnectors={liveConnectors} />
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="rounded-full"
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={!title.trim() || !assigneeId || submitting}
            className="rounded-full bg-success text-background hover:bg-success/90 active:scale-[0.98]"
          >
            {submitting ? 'Creating…' : 'Create automation'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
