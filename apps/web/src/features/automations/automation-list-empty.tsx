import { Plus, Zap } from 'lucide-react'
import { Button } from '@garden/ui/components/ui/button'
import { TEMPLATES, type AutomationTemplate } from './automation-templates'

/** First-run state: template cards and a blank start. */
export function AutomationListEmpty({
  onCreate,
}: {
  onCreate: (template?: AutomationTemplate) => void
}) {
  return (
    <div className="flex flex-col items-center px-5 py-16">
      <Zap className="mb-3 size-10 text-muted-foreground opacity-30" />
      <p className="text-sm text-muted-foreground">No workflows yet</p>
      <p className="mt-1 mb-6 max-w-lg text-center text-xs text-muted-foreground">
        Schedule recurring tasks for your AI agents. Pick a template or start
        from scratch.
      </p>
      <div className="grid w-full max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {TEMPLATES.map((template) => {
          const Icon = template.icon
          return (
            <button
              key={template.title}
              type="button"
              className="flex items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/40"
              onClick={() => onCreate(template)}
            >
              <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <div className="text-sm font-medium">{template.title}</div>
                <div className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                  {template.summary}
                </div>
                {template.executionConfig ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {template.executionConfig.requiredConnectors.map(
                      (connector) => (
                        <span
                          key={connector}
                          className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                        >
                          {connector}
                        </span>
                      ),
                    )}
                    {template.executionConfig.requiredSkills
                      .slice(0, 2)
                      .map((skill) => (
                        <span
                          key={skill}
                          className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                        >
                          {skill}
                        </span>
                      ))}
                  </div>
                ) : null}
              </div>
            </button>
          )
        })}
      </div>
      <Button
        size="sm"
        variant="outline"
        className="mt-4"
        onClick={() => onCreate()}
      >
        <Plus className="mr-1 size-3.5" />
        Start from scratch
      </Button>
    </div>
  )
}
