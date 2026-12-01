import { MoreVertical } from 'lucide-react'
import { Button } from '@garden/ui/components/ui/button'
import { cn } from '@garden/ui/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@garden/ui/components/ui/dropdown-menu'

/**
 * The Teams design's summary card (label over value, optional trailing
 * action/menu), shared by the admin overview and the Team detail tabs so the
 * two surfaces stay pixel-identical: 113px tall, 0.5px border, radius 16.
 * Values are grouped ("3,029") per the design frames and never zero-padded.
 * Passing `onSelect` makes the whole card a toggle button, so it cannot also
 * hold an `action` (a button inside a button).
 */
export function TeamSummaryCard({
  label,
  value,
  icon,
  ...rest
}: {
  label: string
  value: number
  icon?: React.ReactNode
} & (
  | { action?: React.ReactNode; selected?: never; onSelect?: never }
  | { action?: never; selected: boolean; onSelect: () => void }
)) {
  const content = (
    <>
      <span className="flex items-center gap-3 text-sm text-text-secondary">
        {icon}
        {label}
      </span>
      <div className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-3xl font-semibold tracking-tight tabular-nums">
          {value.toLocaleString()}
        </span>
        {rest.action}
      </div>
    </>
  )
  const base =
    'flex min-h-[113px] min-w-0 flex-1 flex-col gap-2 rounded-xl bg-background-main-default p-4'

  if (rest.onSelect) {
    return (
      <button
        aria-pressed={rest.selected}
        className={cn(
          base,
          'text-left transition-colors',
          rest.selected
            ? 'border border-border-brand-default'
            : 'border-[0.5px] border-border-default hover:border-border-brand-secondary',
        )}
        onClick={rest.onSelect}
        type="button"
      >
        {content}
      </button>
    )
  }
  return (
    <div className={cn(base, 'border-[0.5px] border-border-default')}>
      {content}
    </div>
  )
}

/**
 * The ⋯ menu the design puts on every Team detail summary card. Items are
 * caller-supplied so each tab can cross-link to the surface that explains the
 * number.
 */
export function TeamSummaryMenu({
  items,
}: {
  items: { label: string; disabled?: boolean; onSelect?: () => void }[]
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            aria-label="Summary actions"
            className="text-icon-secondary"
            size="icon"
            variant="ghost"
          />
        }
      >
        <MoreVertical className="size-5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {items.map((item) => (
          <DropdownMenuItem
            disabled={item.disabled}
            key={item.label}
            onClick={item.onSelect}
          >
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
