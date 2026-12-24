import { parseWorkProductPrTarget } from '@garden/core/issues/work-product-pr-target'
import { parseWorkProductSavedFile } from '@garden/core/issues/work-product-saved-file'
import { useEffect, useRef, useState } from 'react'
import {
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  GitPullRequest,
  History,
  ListChecks,
  Loader2,
  MessageSquare,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import { cn } from '@garden/ui/lib/utils'
import { Badge } from '@garden/ui/components/ui/badge'
import { Button } from '@garden/ui/components/ui/button'
import { ConfirmDialog } from '@garden/ui/components/common/confirm-dialog'
import type { WorkProductReviewAction } from '@/lib/issues/mutations'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@garden/ui/components/ui/empty'
import { ConnectorIcon } from './connector-icon'
import { Markdown } from '@/features/common/markdown'

// ─── Types ───────────────────────────────────────────────────────────────────

export type WorkProductType =
  | 'brief'
  | 'plan'
  | 'connector_reply'
  | 'pull_request'
  | 'report'
  | 'checklist'

export type WorkProductStatus =
  | 'draft'
  | 'review'
  | 'approved'
  | 'applying'
  | 'applied'
  | 'superseded'

export type WorkProductReviewState =
  | 'pending'
  | 'approved'
  | 'changes_requested'

export interface WorkProductCardProps {
  workProduct: {
    id: string
    type: WorkProductType
    status: WorkProductStatus
    review_state: WorkProductReviewState
    is_primary: boolean
    title: string
    body: string
    applied_external_url: string | null
    /** Carries `pr_target` when the work product can be applied as a PR. */
    payload?: Record<string, unknown> | null
    previous_versions_count: number
    created_at: string
    updated_at: string
  }
  /** When set, shows an Apply button + connector icon. */
  connectorId?: string | null
  /** When true, the card briefly pulses on mount — used by ?focus=wp_review deep links. */
  pulseOnMount?: boolean
  /** The review action in flight for this card; disables its actions. */
  pendingAction?: WorkProductReviewAction | null
  /** Approves and keeps the issue open so follow-up comments can start runs. */
  onApprove?: () => void
  /** Approves and moves the issue to done. */
  onApproveAndClose?: () => void
  onRequestChanges?: () => void
  /**
   * Posts the work product to the connector. Confirmed first; return the
   * request's promise so the confirmation stays open until it settles (and
   * stays open on failure, for a retry).
   */
  onApply?: () => Promise<unknown>
  /** Opens a PR writing the body to `payload.pr_target`; confirmed first. */
  onApplyPr?: () => Promise<unknown>
  /** Saves an approved workspace document to Files; approval alone does not. */
  onSaveFiles?: () => void
  onShowDiff?: () => void
}

const CONNECTOR_NAME: Record<string, string> = {
  github: 'GitHub',
  slack: 'Slack',
  linear: 'Linear',
  gmail: 'Gmail',
}

const TYPE_ICON: Record<
  WorkProductType,
  React.ComponentType<{ className?: string }>
> = {
  brief: FileText,
  plan: ListChecks,
  connector_reply: MessageSquare,
  pull_request: GitPullRequest,
  report: FileText,
  checklist: ListChecks,
}

const TYPE_LABEL: Record<WorkProductType, string> = {
  brief: 'Brief',
  plan: 'Plan',
  connector_reply: 'Reply',
  pull_request: 'PR',
  report: 'Report',
  checklist: 'Checklist',
}

// ─── Status pill ─────────────────────────────────────────────────────────────
//
// Tinted Badge per status, sized to the work-product card's compact header.

const STATUS_BADGE_CLASS: Record<WorkProductStatus, string> = {
  draft: 'bg-muted text-muted-foreground',
  review: 'bg-warning/15 text-warning',
  approved: 'bg-info/15 text-info',
  applying: 'bg-info/15 text-info animate-pulse motion-reduce:animate-none',
  applied: 'bg-success/15 text-success',
  superseded: 'bg-muted/50 text-muted-foreground/70 line-through',
}

function StatusPill({ status }: { status: WorkProductStatus }) {
  return (
    <Badge
      className={cn(
        'h-4 rounded px-1.5 text-[10px] uppercase tracking-wide',
        STATUS_BADGE_CLASS[status],
      )}
    >
      {status}
    </Badge>
  )
}

// ─── Markdown body ───────────────────────────────────────────────────────────

function MarkdownBody({ body, expanded }: { body: string; expanded: boolean }) {
  return (
    <div className={cn('text-sm leading-relaxed', !expanded && 'line-clamp-6')}>
      <Markdown mode="minimal">{body}</Markdown>
    </div>
  )
}

// ─── Card ────────────────────────────────────────────────────────────────────

export function WorkProductCard({
  workProduct,
  connectorId,
  pulseOnMount = false,
  pendingAction = null,
  onApprove,
  onApproveAndClose,
  onRequestChanges,
  onApply,
  onApplyPr,
  onSaveFiles,
  onShowDiff,
}: WorkProductCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [confirmApply, setConfirmApply] = useState(false)
  const [confirmApplyPr, setConfirmApplyPr] = useState(false)
  const prTarget = parseWorkProductPrTarget(workProduct.payload)
  const busy = pendingAction !== null
  const connectorName = connectorId
    ? (CONNECTOR_NAME[connectorId] ?? 'the connector')
    : 'the connector'
  const [pulse, setPulse] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  const TypeIcon = TYPE_ICON[workProduct.type]
  const isSuperseded = workProduct.status === 'superseded'

  const showReviewActions =
    workProduct.status === 'review' && workProduct.review_state === 'pending'
  const applyable =
    workProduct.status === 'approved' && !workProduct.applied_external_url
  const showApply = applyable && connectorId
  const showApplyPr = applyable && prTarget !== null && onApplyPr
  const savedFile = parseWorkProductSavedFile(workProduct.payload)

  useEffect(() => {
    if (!pulseOnMount) return
    setPulse(true)
    const node = ref.current
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const timer = setTimeout(() => setPulse(false), 1800)
    return () => clearTimeout(timer)
  }, [pulseOnMount])

  return (
    <div
      ref={ref}
      id={`work-product-${workProduct.id}`}
      className={cn(
        'rounded-lg border transition-shadow',
        isSuperseded && 'opacity-60 border-dashed',
        workProduct.status === 'review' &&
          'border-warning/30 bg-warning/[0.03]',
        (workProduct.status === 'approved' ||
          workProduct.status === 'applying') &&
          'border-info/20 bg-info/[0.03]',
        workProduct.status === 'applied' &&
          'border-success/20 bg-success/[0.03]',
        (workProduct.status === 'draft' ||
          workProduct.status === 'superseded') &&
          'border-border bg-card',
        pulse && 'ring-2 ring-brand/60 ring-offset-2 ring-offset-background',
      )}
    >
      {/* Header */}
      <div className="flex items-start gap-3 px-4 pt-3.5 pb-2">
        <TypeIcon
          aria-label={TYPE_LABEL[workProduct.type]}
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="flex-1 min-w-0">
          <div className="flex items-start gap-2">
            <h4 className="flex-1 min-w-0 text-sm font-semibold text-foreground leading-snug">
              {workProduct.title}
            </h4>
            <StatusPill status={workProduct.status} />
          </div>
          {(workProduct.previous_versions_count > 0 || connectorId) && (
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              {workProduct.previous_versions_count > 0 && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={onShowDiff}
                  className="h-4 px-1 text-[10px] text-muted-foreground"
                >
                  <History />v{workProduct.previous_versions_count + 1} (
                  {workProduct.previous_versions_count} prev)
                </Button>
              )}
              {connectorId && (
                <ConnectorIcon
                  connectorId={connectorId}
                  className="text-muted-foreground"
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="px-4 pb-3">
        <MarkdownBody body={workProduct.body} expanded={expanded} />
        {workProduct.body.trim().length > 0 && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setExpanded((v) => !v)}
            className="mt-2 h-5 px-1 text-xs text-muted-foreground"
          >
            {expanded ? 'Show less' : 'Show more'}
          </Button>
        )}
      </div>

      {/* Footer / actions */}
      {showReviewActions && (
        <div className="flex items-center gap-2 border-t border-warning/15 px-4 py-2.5">
          <Button size="sm" className="h-7" disabled={busy} onClick={onApprove}>
            <Check className="size-3.5 mr-1" />
            {pendingAction === 'approve' ? 'Approving…' : 'Approve'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7"
            disabled={busy}
            onClick={onApproveAndClose}
          >
            {pendingAction === 'approve_and_close'
              ? 'Closing…'
              : 'Approve and close'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7"
            disabled={busy}
            onClick={onRequestChanges}
          >
            {pendingAction === 'request_changes'
              ? 'Requesting…'
              : 'Request changes'}
          </Button>
        </div>
      )}

      {(showApply || showApplyPr) && (
        <div className="flex items-center gap-2 border-t border-info/15 px-4 py-2.5">
          {showApply && (
            <Button
              size="sm"
              className="h-7"
              disabled={busy}
              onClick={() => setConfirmApply(true)}
            >
              <Send className="size-3.5 mr-1" />
              Apply{connectorId === 'github' ? ' to GitHub' : ''}
            </Button>
          )}
          {showApplyPr && (
            <Button
              size="sm"
              variant={showApply ? 'outline' : 'default'}
              className="h-7"
              disabled={busy}
              onClick={() => setConfirmApplyPr(true)}
            >
              <GitPullRequest className="size-3.5 mr-1" />
              {pendingAction === 'apply_pr' ? 'Opening PR…' : 'Apply as PR'}
            </Button>
          )}
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {showApplyPr && prTarget
              ? `PR to ${prTarget.repository}: ${prTarget.path}`
              : 'Posts to the connector under your account.'}
          </span>
        </div>
      )}

      {prTarget && (
        <ConfirmDialog
          open={confirmApplyPr}
          onOpenChange={setConfirmApplyPr}
          title="Open a pull request?"
          description={`Garden will create a branch from ${prTarget.base_branch} in ${prTarget.repository}, write “${workProduct.title}” to ${prTarget.path}, and open a pull request under your approval. Merging stays on GitHub.`}
          confirmLabel="Open PR"
          pendingLabel="Opening…"
          onConfirm={() => (onApplyPr ? onApplyPr() : Promise.resolve())}
        />
      )}

      <ConfirmDialog
        open={confirmApply}
        onOpenChange={setConfirmApply}
        title={`Post to ${connectorName}?`}
        description={`“${workProduct.title}” will be posted to ${connectorName} under your account. Garden can't take it back once it's posted.`}
        confirmLabel="Post"
        pendingLabel="Posting…"
        onConfirm={() => (onApply ? onApply() : Promise.resolve())}
      />

      <div
        role="status"
        aria-live="polite"
        className={
          workProduct.status === 'applying'
            ? 'flex items-center gap-2 border-t border-info/15 px-4 py-2.5 text-xs text-muted-foreground'
            : 'sr-only'
        }
      >
        {workProduct.status === 'applying' && (
          <>
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
            Applying to the connector…
          </>
        )}
      </div>

      {workProduct.status === 'applied' && workProduct.applied_external_url && (
        <div className="flex items-center gap-2 border-t border-success/15 px-4 py-2.5">
          <CheckCircle2 className="size-3.5 text-success" />
          <a
            href={workProduct.applied_external_url}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-success hover:underline inline-flex items-center gap-1"
          >
            {prTarget ? 'View pull request' : 'View on connector'}
            <ExternalLink className="size-3" />
          </a>
        </div>
      )}

      {onSaveFiles &&
        (workProduct.status === 'approved' ||
          workProduct.status === 'applied') &&
        workProduct.review_state === 'approved' &&
        documentTypes.has(workProduct.type) && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onSaveFiles}
          >
            {savedFile ? 'Update in Files' : 'Save to Files'}
          </Button>
        )}
      {savedFile && (
        <div className="flex items-center gap-2 border-t border-border px-4 py-2.5">
          <a
            href={savedFile.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 truncate text-xs text-foreground hover:underline inline-flex items-center gap-1"
          >
            {savedFile.file_name}
            <ExternalLink className="size-3 shrink-0" />
          </a>
          <a
            href={`${savedFile.url}?download`}
            className="text-xs text-muted-foreground hover:underline inline-flex items-center gap-1"
          >
            <Download className="size-3" />
            Markdown
          </a>
          <a
            href={savedFile.url.replace(/\/content$/, '/docx')}
            className="text-xs text-muted-foreground hover:underline inline-flex items-center gap-1"
          >
            <Download className="size-3" />
            Word
          </a>
        </div>
      )}

      {workProduct.review_state === 'changes_requested' &&
        workProduct.status !== 'superseded' && (
          <div className="flex items-center gap-2 border-t border-warning/15 px-4 py-2 text-xs text-warning">
            <X className="size-3.5" />
            Changes requested. Bot will revise on next run.
          </div>
        )}
    </div>
  )
}

// ─── List wrapper ────────────────────────────────────────────────────────────

interface WorkProductListProps {
  workProducts: WorkProductCardProps['workProduct'][]
  connectorId?: string | null
  /** ID of the card to pulse on mount (e.g. from `?focus=wp_review:<id>`). */
  pulseId?: string | null
  /** The review in flight, if any; only the matching card is disabled. */
  pending?: { id: string; action: WorkProductReviewAction } | null
  onApprove?: (id: string) => void
  onApproveAndClose?: (id: string) => void
  onRequestChanges?: (id: string) => void
  onApply?: (id: string) => Promise<unknown>
  onSaveFiles?: (id: string) => void
  /** The only work product that offers Save to Files. */
  saveFilesWorkProductId?: string | null
  onApplyPr?: (id: string) => Promise<unknown>
}

const documentTypes: ReadonlySet<string> = new Set([
  'brief',
  'report',
  'plan',
  'checklist',
])

type LatestCandidate = {
  id: string
  type: string
  status: string
  created_at: string
}

/**
 * The issue's newest document work product. Agents often create a new work
 * product instead of revising, and nothing marks the older ones superseded,
 * so only this one offers Save to Files.
 */
export function latestDocumentWorkProductId(
  workProducts: readonly LatestCandidate[],
): string | null {
  return (
    workProducts.reduce<LatestCandidate | null>(
      (latest, wp) =>
        documentTypes.has(wp.type) &&
        wp.status !== 'superseded' &&
        (!latest || wp.created_at > latest.created_at)
          ? wp
          : latest,
      null,
    )?.id ?? null
  )
}

export function WorkProductList({
  workProducts,
  connectorId,
  pulseId,
  pending = null,
  onApprove,
  onApproveAndClose,
  onRequestChanges,
  onApply,
  onApplyPr,
  onSaveFiles,
  saveFilesWorkProductId = latestDocumentWorkProductId(workProducts),
}: WorkProductListProps) {
  if (workProducts.length === 0) return null

  return (
    <div className="space-y-2">
      {workProducts.map((wp) => (
        <WorkProductCard
          key={wp.id}
          workProduct={wp}
          connectorId={connectorId}
          pulseOnMount={pulseId === wp.id}
          pendingAction={pending?.id === wp.id ? pending.action : null}
          onSaveFiles={
            onSaveFiles && wp.id === saveFilesWorkProductId
              ? () => onSaveFiles(wp.id)
              : undefined
          }
          onApprove={() => onApprove?.(wp.id)}
          onApproveAndClose={() => onApproveAndClose?.(wp.id)}
          onRequestChanges={() => onRequestChanges?.(wp.id)}
          onApply={() => (onApply ? onApply(wp.id) : Promise.resolve())}
          onApplyPr={onApplyPr ? () => onApplyPr(wp.id) : undefined}
        />
      ))}
    </div>
  )
}

export function WorkProductListEmpty({
  message = 'Bot will produce briefs, plans, and drafts here as it works.',
}: {
  message?: string
}) {
  return (
    <Empty className="border px-4 py-6">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Sparkles />
        </EmptyMedia>
        <EmptyTitle>No work products yet</EmptyTitle>
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
