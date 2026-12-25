import { cn } from '@garden/ui/lib/utils'
import type { LucideIcon } from 'lucide-react'
import type { TriggerConfig, TriggerFrequency } from './trigger-config'

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground/80">
      {children}
    </div>
  )
}

export function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <SectionLabel>{label}</SectionLabel>
      {children}
    </div>
  )
}

export function TemplateRow({
  icon: Icon,
  title,
  selected,
  onClick,
}: {
  icon: LucideIcon
  title: string
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group/row flex h-9 items-center gap-2 rounded-[10px] border px-2.5 text-left transition-all duration-150',
        'active:scale-[0.985]',
        selected
          ? 'border-success/60 bg-success/[0.08] text-foreground shadow-2'
          : 'border-border bg-card/55 hover:border-success/30 hover:bg-card',
      )}
      aria-pressed={selected}
    >
      <Icon
        className={cn(
          'size-3.5 shrink-0 transition-colors',
          selected
            ? 'text-success'
            : 'text-muted-foreground group-hover/row:text-foreground',
        )}
        strokeWidth={1.75}
      />
      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-tight">
        {title}
      </span>
      {selected ? (
        <span className="size-1.5 shrink-0 rounded-full bg-success" />
      ) : null}
    </button>
  )
}

export function TemplateDetail({
  title,
  summary,
  promptPreview,
  frequency,
  time,
  connectors,
  skills,
  tags,
  category,
}: {
  title: string
  summary: string
  promptPreview?: string
  frequency: TriggerFrequency
  time: string
  connectors: readonly string[]
  skills: readonly string[]
  tags: readonly string[]
  category?: string
}) {
  const cadence = (() => {
    switch (frequency) {
      case 'hourly':
        return 'Hourly'
      case 'daily':
        return `Daily · ${formatClock(time)}`
      case 'weekdays':
        return `Weekdays · ${formatClock(time)}`
      case 'weekly':
        return `Weekly · ${formatClock(time)}`
      case 'custom':
        return 'Custom cadence'
    }
  })()
  const hasChips =
    connectors.length > 0 ||
    skills.length > 0 ||
    tags.length > 0 ||
    Boolean(category)

  return (
    <div className="mt-3 overflow-hidden rounded-[12px] border border-border bg-card/60 shadow-2">
      <div className="flex items-baseline justify-between gap-3 px-3.5 pt-3 pb-2">
        <div className="min-w-0">
          <div className="text-[13px] font-medium tracking-tight">{title}</div>
          <p className="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
            {summary}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-muted/70 px-2 py-0.5 text-[10px] font-medium tracking-wide text-muted-foreground ring-1 ring-border/60">
          {cadence}
        </span>
      </div>

      {promptPreview ? (
        <div className="border-t border-border/60 bg-muted/30 px-3.5 py-2.5">
          <div className="mb-1 text-[9.5px] font-medium uppercase tracking-[0.14em] text-muted-foreground/80">
            What it does
          </div>
          <pre className="whitespace-pre-wrap font-prose text-[11.5px] leading-snug text-foreground/85 [&::-webkit-scrollbar]:hidden">
            {clampLines(promptPreview, 5)}
          </pre>
        </div>
      ) : null}

      {hasChips ? (
        <div className="flex flex-wrap items-center gap-1 border-t border-border/60 px-3.5 py-2.5">
          {category ? <DetailChip tone="lichen">{category}</DetailChip> : null}
          {connectors.map((connector) => (
            <DetailChip key={`c:${connector}`} tone="moss">
              {connector}
            </DetailChip>
          ))}
          {skills.map((skill) => (
            <DetailChip key={`s:${skill}`} tone="sage">
              {skill}
            </DetailChip>
          ))}
          {tags.map((tag) => (
            <DetailChip key={`t:${tag}`} tone="stone">
              {tag}
            </DetailChip>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function DetailChip({
  children,
  tone,
}: {
  children: React.ReactNode
  tone: 'moss' | 'sage' | 'lichen' | 'stone'
}) {
  const toneClass =
    tone === 'moss'
      ? 'bg-success/10 text-success ring-success/20'
      : tone === 'sage'
        ? 'bg-icon-success-tertiary/15 text-foreground/80 ring-border-success-tertiary/25'
        : tone === 'lichen'
          ? 'bg-muted text-foreground/80 ring-border'
          : 'bg-muted/60 text-muted-foreground ring-border/60'
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium tracking-tight ring-1',
        toneClass,
      )}
    >
      {children}
    </span>
  )
}

function clampLines(value: string, maxLines: number): string {
  const lines = value.split('\n')
  if (lines.length <= maxLines) return value
  return `${lines.slice(0, maxLines).join('\n')}…`
}

export function ConnectorStatusDot({
  status,
}: {
  status:
    | 'available'
    | 'connected'
    | 'degraded'
    | 'disconnected'
    | 'setup_required'
}) {
  const tone =
    status === 'connected'
      ? 'bg-icon-success-tertiary'
      : status === 'degraded'
        ? 'bg-icon-warning-tertiary'
        : status === 'disconnected'
          ? 'bg-icon-tertiary'
          : 'bg-icon-tertiary/60'
  return (
    <span
      className={cn(
        'inline-block size-1.5 shrink-0 rounded-full ring-2 ring-card',
        tone,
      )}
      aria-label={status}
      title={status}
    />
  )
}

export function agentInitials(name: string): string {
  return name
    .split(' ')
    .map((part) => part[0])
    .filter(Boolean)
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

export function describeTriggerShort(config: TriggerConfig): string {
  switch (config.frequency) {
    case 'hourly': {
      const min = parseInt(config.time.split(':')[1] ?? '0', 10)
      return `hourly at :${min.toString().padStart(2, '0')}`
    }
    case 'daily':
      return `daily at ${formatClock(config.time)}`
    case 'weekdays':
      return `weekdays at ${formatClock(config.time)}`
    case 'weekly': {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      return `every ${days[config.dayOfWeek]} at ${formatClock(config.time)}`
    }
    case 'custom':
      return `on \`${config.cronExpression}\``
  }
}

function formatClock(time: string): string {
  const [h, m] = time.split(':')
  const hour = parseInt(h ?? '9', 10)
  const min = parseInt(m ?? '0', 10)
  const ampm = hour >= 12 ? 'PM' : 'AM'
  return `${hour % 12 || 12}:${min.toString().padStart(2, '0')} ${ampm}`
}
