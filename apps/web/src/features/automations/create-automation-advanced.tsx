import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import type { Skill } from '@garden/core/types'
import { Checkbox } from '@garden/ui/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@garden/ui/components/ui/collapsible'
import { cn } from '@garden/ui/lib/utils'
import type { listConnections } from '@/lib/api'
import { useCreateAutomationDialogStore } from './create-automation-dialog-store'
import {
  ConnectorStatusDot,
  SectionLabel,
} from './create-automation-dialog-parts'

type LiveConnector = Awaited<
  ReturnType<typeof listConnections>
>['integrations'][number]

export function skillSlug(skill: Skill) {
  return skill.slug ?? skill.name
}

/** The create dialog's collapsible tool and skill picker. */
export function AdvancedOptions({
  skills,
  liveConnectors,
}: {
  skills: Skill[]
  liveConnectors: LiveConnector[]
}) {
  const selectedSkillSlugs = useCreateAutomationDialogStore(
    (state) => state.selectedSkillSlugs,
  )
  const selectedConnectorIds = useCreateAutomationDialogStore(
    (state) => state.selectedConnectorIds,
  )
  const selectedToolNames = useCreateAutomationDialogStore(
    (state) => state.selectedToolNames,
  )
  const toggleSkillSlug = useCreateAutomationDialogStore(
    (state) => state.toggleSkillSlug,
  )
  const toggleConnectorId = useCreateAutomationDialogStore(
    (state) => state.toggleConnectorId,
  )
  const toggleToolName = useCreateAutomationDialogStore(
    (state) => state.toggleToolName,
  )
  const [expandedConnectorId, setExpandedConnectorId] = useState<string | null>(
    null,
  )
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const totalCapabilities =
    selectedConnectorIds.length + selectedToolNames.length

  return (
    <Collapsible
      open={advancedOpen}
      onOpenChange={setAdvancedOpen}
      className="-mx-1"
    >
      <CollapsibleTrigger
        className={cn(
          'group/adv flex w-full items-center justify-between gap-2 rounded-full px-2 py-1.5 text-left transition-colors',
          'hover:bg-muted/50',
        )}
      >
        <span className="flex items-baseline gap-2">
          <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground/80">
            Advanced options
          </span>
          <span className="text-[10.5px] text-muted-foreground/70">
            {totalCapabilities} tools · {selectedSkillSlugs.length} skills
          </span>
        </span>
        <ChevronDown
          className={cn(
            'size-3.5 text-muted-foreground transition-transform duration-200',
            advancedOpen && 'rotate-180',
          )}
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-3 space-y-5 px-1">
          <section>
            <div className="flex items-baseline justify-between">
              <SectionLabel>Tools</SectionLabel>
              <span className="text-[10.5px] text-muted-foreground/80">
                {totalCapabilities} selected
              </span>
            </div>
            <div className="mt-2 divide-y divide-border/60 overflow-hidden rounded-[10px] border border-border bg-card/70">
              {liveConnectors.map((connector) => {
                const expanded = expandedConnectorId === connector.slug
                const selected = selectedConnectorIds.includes(connector.slug)
                return (
                  <div key={connector.slug}>
                    <div
                      className={cn(
                        'flex items-center gap-2.5 px-3 py-2 transition-colors',
                        selected && 'bg-success/[0.05]',
                      )}
                    >
                      <Checkbox
                        checked={selected}
                        onCheckedChange={() =>
                          toggleConnectorId(connector.slug)
                        }
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium">
                          <span className="truncate">{connector.label}</span>
                          <ConnectorStatusDot status={connector.status} />
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">
                          {connector.description}
                        </div>
                      </div>
                      {connector.tools.length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedConnectorId(
                              expanded ? null : connector.slug,
                            )
                          }
                          className="flex shrink-0 items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-[10px] font-medium text-muted-foreground ring-1 ring-border/60 transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {connector.tools.length} tools
                          <ChevronDown
                            className={cn(
                              'size-3 transition-transform duration-200',
                              expanded && 'rotate-180',
                            )}
                          />
                        </button>
                      ) : null}
                    </div>
                    {expanded && connector.tools.length > 0 ? (
                      <div className="space-y-px bg-muted/40 px-3 py-2">
                        {connector.tools.map((tool) => (
                          <label
                            key={`${connector.slug}:${tool.name}`}
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 transition-colors hover:bg-card/70"
                          >
                            <Checkbox
                              checked={selectedToolNames.includes(tool.name)}
                              onCheckedChange={() => toggleToolName(tool.name)}
                            />
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <span className="truncate font-mono text-[11px]">
                                {tool.name}
                              </span>
                            </span>
                          </label>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}
              {liveConnectors.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                  No connectors are connected yet. Connect one in Settings to
                  expose its tools here.
                </div>
              ) : null}
            </div>
          </section>

          <section>
            <div className="flex items-baseline justify-between">
              <SectionLabel>Skills</SectionLabel>
              <span className="text-[10.5px] text-muted-foreground/80">
                {selectedSkillSlugs.length} selected
              </span>
            </div>
            <div className="mt-2 max-h-44 space-y-px overflow-y-auto rounded-[10px] border border-border bg-card/70">
              {skills.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                  No skills configured
                </div>
              ) : (
                skills.map((skill) => {
                  const slug = skillSlug(skill)
                  const checked = selectedSkillSlugs.includes(slug)
                  return (
                    <label
                      key={skill.id}
                      className={cn(
                        'flex cursor-pointer items-center gap-2.5 px-3 py-2 transition-colors',
                        checked ? 'bg-success/[0.06]' : 'hover:bg-muted/40',
                      )}
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={() => toggleSkillSlug(slug)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">
                          {skill.name}
                        </span>
                        {skill.description ? (
                          <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                            {skill.description}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  )
                })
              )}
            </div>
          </section>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
