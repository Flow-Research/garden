import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Option } from 'effect'
import type { StructuredQuestion } from '@garden/app-state/chat'
import type {
  InboxItem,
  IssueRunEvent,
  IssueWorkProduct,
} from '@garden/core/types'
import { describeRunFailure } from '@garden/core/runs/failure'
import { getConnectorById } from '@garden/connectors'
import { api, ApiError } from '@/lib/api'
import { executorOAuthStartUrl } from '@/lib/api/executor'
import type { ExecutorIntegrationItem } from '@/lib/executor-contract'
import { connectionListOptions } from '@/lib/workspace/queries'
import { Badge } from '@garden/ui/components/ui/badge'
import { Button } from '@garden/ui/components/ui/button'
import {
  Command,
  CommandInput,
  CommandList,
  CommandItem,
} from '@garden/ui/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@garden/ui/components/ui/popover'
import { useDebouncedValue } from '@/lib/hooks/use-debounced-value'
import { ChevronsUpDown, X } from 'lucide-react'
import { Textarea } from '@garden/ui/components/ui/textarea'
import {
  issueActiveRunOptions,
  issueDetailOptions,
  issueWorkProductsOptions,
} from '@/lib/issues/queries'
import {
  useIssueActionInvalidation,
  useReviewWorkProduct,
  type WorkProductReviewAction,
} from '@/lib/issues/mutations'
import {
  decisionProposalOptions,
  inboxKeys,
  refreshInboxAndCount,
} from '@/lib/inbox/queries'
import { useWorkspaceId } from '@garden/app-state/hooks'
import {
  ApprovalCard,
  ConnectorWriteBody,
} from '@/features/issues/components/approval-card'
import { QuestionCard } from '@/features/issues/components/question-card'
import {
  WorkProductCard,
  WorkProductList,
  latestDocumentWorkProductId,
} from '@/features/issues/components/work-product-card'
import { LastRunSummary } from '@/features/issues/components/active-run-panel'
import { toast } from 'sonner'

function payloadObject(event: IssueRunEvent | undefined) {
  return event?.payload &&
    typeof event.payload === 'object' &&
    !Array.isArray(event.payload)
    ? event.payload
    : null
}

function pendingQuestionFromEvents(
  events: IssueRunEvent[],
): StructuredQuestion | null {
  const event = [...events]
    .reverse()
    .find((candidate) => candidate.event_type === 'issue_run:input_requested')
  const payload = payloadObject(event)
  if (!payload || typeof payload.question !== 'string') return null

  const options = Array.isArray(payload.options)
    ? payload.options
        .filter(
          (option): option is { label: string; description?: string } =>
            option !== null &&
            typeof option === 'object' &&
            'label' in option &&
            typeof option.label === 'string',
        )
        .map((option) => ({
          label: option.label,
          ...(typeof option.description === 'string'
            ? { description: option.description }
            : {}),
        }))
    : []

  return {
    id:
      typeof payload.id === 'string'
        ? payload.id
        : (event?.run_id ?? 'question'),
    question: payload.question,
    options,
    ...(typeof payload.header === 'string' ? { header: payload.header } : {}),
    ...(typeof payload.multiSelect === 'boolean'
      ? { multiSelect: payload.multiSelect }
      : {}),
  }
}

function pendingApprovalFromEvents(events: IssueRunEvent[]) {
  const event = [...events]
    .reverse()
    .find(
      (candidate) => candidate.event_type === 'issue_run:approval_requested',
    )
  const payload = payloadObject(event)
  if (!payload || typeof payload.title !== 'string') return null
  return {
    title: payload.title,
    body: typeof payload.body === 'string' ? payload.body : '',
    ...(typeof payload.targetLabel === 'string'
      ? { targetLabel: payload.targetLabel }
      : {}),
  }
}

function workProductForItem(item: InboxItem, workProducts: IssueWorkProduct[]) {
  const targetId = item.details?.work_product_id
  if (targetId) {
    const target = workProducts.find((wp) => wp.id === targetId)
    if (target) return target
  }
  return (
    workProducts.find(
      (wp) => wp.status === 'review' && wp.review_state === 'pending',
    ) ??
    workProducts[0] ??
    null
  )
}

type LinkChoice = { id: string; label: string }

function DecisionLinkPicker({
  proposalId,
  type,
  value,
  onChange,
  disabled,
}: {
  proposalId: string
  type: 'person' | 'project'
  value: LinkChoice | null
  onChange: (choice: LinkChoice | null) => void
  disabled: boolean
}) {
  const workspaceId = useWorkspaceId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const q = useDebouncedValue(query.trim(), 300)
  const label = type === 'person' ? 'Decision-maker' : 'Project'
  const results = useQuery({
    queryKey: ['decision-links', workspaceId, proposalId, type, q],
    queryFn: ({ signal }) =>
      api.searchDecisionLinks({ id: proposalId, type, q, signal }),
    enabled: open && q.length > 0 && q === query.trim(),
    retry: false,
  })
  const status = !query.trim()
    ? 'Type a name to search'
    : query.trim() !== q || results.isPending
      ? 'Searching…'
      : results.isError
        ? 'Search unavailable. Try again.'
        : !results.data.length
          ? 'No matches'
          : null
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) setQuery('')
  }
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium">
        {label}{' '}
        <span className="font-normal text-muted-foreground">(optional)</span>
      </p>
      <div className="flex gap-1">
        <Popover open={open} onOpenChange={changeOpen}>
          <PopoverTrigger
            disabled={disabled}
            aria-label={label}
            className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-2 text-sm"
          >
            <span className="truncate">
              {value?.label ?? `Choose a ${type}`}
            </span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-(--anchor-width) min-w-52 p-0"
          >
            <Command shouldFilter={false}>
              <CommandInput
                aria-label={`Search ${label}`}
                placeholder={
                  type === 'person' ? 'Search people…' : 'Search projects…'
                }
                value={query}
                onValueChange={setQuery}
                maxLength={200}
              />
              <CommandList>
                {status ? (
                  <p
                    role="status"
                    className="p-3 text-sm text-muted-foreground"
                  >
                    {status}
                  </p>
                ) : (
                  results.data?.map((choice) => (
                    <CommandItem
                      key={choice.id}
                      value={choice.id}
                      onSelect={() => {
                        onChange(choice)
                        changeOpen(false)
                      }}
                    >
                      {choice.label}
                    </CommandItem>
                  ))
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        {value && (
          <Button
            size="icon"
            variant="ghost"
            disabled={disabled}
            aria-label={`Clear ${label}`}
            onClick={() => onChange(null)}
          >
            <X className="size-4" />
          </Button>
        )}
      </div>
    </div>
  )
}

function BrainProposalInboxAction({ item }: { item: InboxItem }) {
  const queryClient = useQueryClient()
  const invalidate = useIssueActionInvalidation(item.issue_id)
  const proposalId = item.details?.proposal_id
  const proposalType = item.details?.proposal_type
  const detail = useQuery({
    ...decisionProposalOptions(item, proposalId ?? ''),
    enabled: proposalType === 'decision' && Boolean(proposalId),
  })
  const invalidateDecision = () => {
    invalidate()
    if (proposalId) {
      void queryClient.invalidateQueries({
        queryKey: decisionProposalOptions(item, proposalId).queryKey,
      })
      // An edit changes the claim the list row and search show.
      void queryClient.invalidateQueries({
        queryKey: inboxKeys.decisionSummaries(item.workspace_id),
        exact: true,
      })
      void refreshInboxAndCount(queryClient, item.workspace_id)
    }
  }
  const [draft, setDraft] = useState<{
    claim: string
    person: LinkChoice | null
    project: LinkChoice | null
    reviewVersion: number
  } | null>(null)
  const [saved, setSaved] =
    useState<Awaited<ReturnType<typeof api.editBrainProposal>>['proposal']>()
  const serverVersion =
    detail.data?.reviewVersion ?? Number(item.details?.review_version ?? '0')
  const latest =
    saved && saved.reviewVersion > serverVersion ? saved : undefined
  const claim =
    latest?.claim ??
    detail.data?.claim ??
    (proposalType === 'decision' ? '' : item.body) ??
    ''
  const decidedByItemId = latest
    ? (latest.links?.decidedByItemId ?? '')
    : (detail.data?.links.decidedByItemId ??
      (proposalType === 'decision' ? '' : item.details?.decided_by_item_id) ??
      '')
  const aboutProjectItemId = latest
    ? (latest.links?.aboutProjectItemId ?? '')
    : (detail.data?.links.aboutProjectItemId ??
      (proposalType === 'decision'
        ? ''
        : item.details?.about_project_item_id) ??
      '')
  const person = decidedByItemId
    ? {
        id: decidedByItemId,
        label:
          (latest?.decidedByLabel ??
            detail.data?.links.decidedByLabel ??
            (proposalType === 'decision'
              ? undefined
              : item.details?.decided_by_label)) ||
          'Unavailable person',
      }
    : null
  const project = aboutProjectItemId
    ? {
        id: aboutProjectItemId,
        label:
          (latest?.aboutProjectLabel ??
            detail.data?.links.aboutProjectLabel ??
            (proposalType === 'decision'
              ? undefined
              : item.details?.about_project_label)) ||
          'Unavailable project',
      }
    : null
  const reviewVersion = latest?.reviewVersion ?? serverVersion
  const beginEditing = () => setDraft({ claim, person, project, reviewVersion })
  const isPublishing =
    proposalType === 'decision' && detail.data?.publishStatus === 'pending'
  const publishFailed =
    proposalType === 'decision' && detail.data?.publishStatus === 'failed'
  const similarOutcome =
    isPublishing || publishFailed ? null : detail.data?.similarOutcome
  const approvedAt = detail.data?.approvedAt
  const approvedBy = detail.data?.approvedBy
  const editMutation = useMutation({
    mutationFn: (edit: NonNullable<typeof draft>) =>
      api.editBrainProposal({
        id: proposalId ?? '',
        claim: edit.claim,
        reviewVersion: edit.reviewVersion,
        links: {
          decidedByItemId: edit.person?.id ?? null,
          aboutProjectItemId: edit.project?.id ?? null,
        },
      }),
    onSuccess: ({ proposal }) => {
      setSaved(proposal)
      setDraft(null)
      invalidateDecision()
    },
    onError: () => invalidateDecision(),
  })
  const resolveMutation = useMutation({
    mutationFn: (action: 'approve' | 'reject') =>
      api.resolveBrainProposal({
        id: proposalId ?? '',
        action,
        ...(proposalType === 'decision' ? { reviewVersion } : {}),
      }),
    onSuccess: invalidateDecision,
    onError: (error) => {
      invalidateDecision()
      toast.error(
        error instanceof ApiError
          ? error.message
          : 'Could not update this proposal. Check the latest version and try again.',
      )
    },
  })

  if (!proposalId) return null

  if (proposalType === 'decision') {
    if (detail.isPending)
      return (
        <p
          role="status"
          className="rounded-lg border bg-card px-3 py-3 text-sm text-muted-foreground"
        >
          Loading decision…
        </p>
      )
    if (detail.error instanceof ApiError && detail.error.status === 409)
      return (
        <p role="alert" className="text-sm">
          This decision is no longer available to review.
        </p>
      )
    if (detail.isError)
      return (
        <div className="space-y-2 text-sm">
          <p role="alert">Could not load this decision.</p>
          <Button
            size="sm"
            variant="outline"
            disabled={detail.isFetching}
            onClick={() => void detail.refetch()}
          >
            Retry
          </Button>
        </div>
      )
  }

  return (
    <div className="space-y-3 rounded-lg border bg-card px-3 py-3">
      {(isPublishing || publishFailed) && approvedAt && approvedBy && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <Badge variant="secondary">Approved</Badge>
          <span className="break-words">by {approvedBy}</span>
          <time dateTime={approvedAt}>
            {new Date(approvedAt).toLocaleString(undefined, {
              dateStyle: 'medium',
              timeStyle: 'short',
            })}
          </time>
        </div>
      )}
      {isPublishing && (
        <p className="text-sm text-muted-foreground">Saving decision…</p>
      )}
      {publishFailed && (
        <p className="text-sm text-destructive">
          Couldn&apos;t save decision. Retry with the same approved version.
        </p>
      )}
      {similarOutcome && (
        <p className="text-sm text-muted-foreground">
          {similarOutcome === 'rejected'
            ? 'Similar to a decision that was declined earlier.'
            : similarOutcome === 'published'
              ? 'Similar to a decision that was already approved. Approving this saves another one.'
              : "Similar to a decision that was approved, but its save isn't confirmed."}
        </p>
      )}
      {proposalType === 'decision' && (
        <dl className="space-y-1 text-sm">
          <div>
            <dt className="inline font-medium">Meeting </dt>
            <dd className="inline">
              {detail.data?.sourceMeetingTitle ||
                detail.data?.sourceMeetingItemId}
            </dd>
          </div>
          <div>
            <dt className="inline font-medium">Visible to </dt>
            <dd className="inline">{detail.data?.visibility}</dd>
          </div>
          {!draft && person && (
            <div>
              <dt className="inline font-medium">Decision-maker </dt>
              <dd className="inline break-all">{person.label}</dd>
            </div>
          )}
          {!draft && project && (
            <div>
              <dt className="inline font-medium">Project </dt>
              <dd className="inline break-all">{project.label}</dd>
            </div>
          )}
        </dl>
      )}
      {(proposalType === 'decision'
        ? detail.data?.supportingPassage
        : item.details?.supporting_passage) && (
        <div className="rounded-md bg-muted/50 px-3 py-2 text-sm">
          <p className="mb-1 font-medium">Supporting passage</p>
          <p className="whitespace-pre-wrap text-muted-foreground">
            {proposalType === 'decision'
              ? detail.data?.supportingPassage
              : item.details?.supporting_passage}
          </p>
        </div>
      )}
      {draft ? (
        <div className="space-y-2">
          <Textarea
            aria-label="Decision text"
            maxLength={2000}
            disabled={editMutation.isPending}
            value={draft.claim}
            onChange={(event) =>
              setDraft({ ...draft, claim: event.target.value })
            }
          />
          <DecisionLinkPicker
            proposalId={proposalId}
            type="person"
            value={draft.person}
            onChange={(person) => setDraft({ ...draft, person })}
            disabled={editMutation.isPending}
          />
          <DecisionLinkPicker
            proposalId={proposalId}
            type="project"
            value={draft.project}
            onChange={(project) => setDraft({ ...draft, project })}
            disabled={editMutation.isPending}
          />
          {!draft.claim.trim() ? (
            <p className="text-sm text-destructive" role="alert">
              Enter a decision before saving.
            </p>
          ) : (
            editMutation.isError && (
              <p className="text-sm text-destructive" role="alert">
                {editMutation.error instanceof ApiError
                  ? editMutation.error.message
                  : "Couldn't save the edit. Try again."}
              </p>
            )
          )}
        </div>
      ) : (
        <p className="whitespace-pre-wrap text-sm text-foreground">{claim}</p>
      )}
      {!isPublishing && (
        <div className="flex flex-wrap items-center gap-2">
          {proposalType === 'decision' && !draft && !publishFailed && (
            <Button size="sm" variant="outline" onClick={beginEditing}>
              Edit
            </Button>
          )}
          {draft && (
            <>
              <Button
                size="sm"
                onClick={() => editMutation.mutate(draft)}
                disabled={editMutation.isPending || !draft.claim.trim()}
              >
                {editMutation.isPending ? 'Saving' : 'Save edit'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  editMutation.reset()
                  setDraft(null)
                }}
                disabled={editMutation.isPending}
              >
                Cancel
              </Button>
            </>
          )}
          <Button
            size="sm"
            onClick={() => resolveMutation.mutate('approve')}
            disabled={
              resolveMutation.isPending ||
              editMutation.isPending ||
              draft !== null
            }
          >
            {publishFailed ? 'Retry' : 'Approve'}
          </Button>
          {!publishFailed && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => resolveMutation.mutate('reject')}
              disabled={
                resolveMutation.isPending ||
                editMutation.isPending ||
                draft !== null
              }
            >
              Reject
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

const AUTHORIZATION_TIMEOUT_MS = 10 * 60_000

function isConnectorConnected(
  connections: { integrations: readonly ExecutorIntegrationItem[] } | undefined,
  connectorId: string,
) {
  return Boolean(
    connections?.integrations.some(
      (integration) =>
        Option.getOrNull(integration.gardenConnectorId) === connectorId &&
        integration.status === 'connected',
    ),
  )
}

function ConnectorNeededInboxAction({ item }: { item: InboxItem }) {
  const wsId = useWorkspaceId()
  const navigate = useNavigate()
  const invalidate = useIssueActionInvalidation(item.issue_id)
  const connectorId = item.details?.connector_id ?? ''
  const connectorLabel = item.details?.connector_label ?? connectorId
  const connector = getConnectorById(connectorId)
  const [awaiting, setAwaiting] = useState(false)
  const popupRef = useRef<Window | null>(null)
  const { data: connections, refetch: refetchConnections } = useQuery({
    ...connectionListOptions(wsId),
    enabled: awaiting,
    refetchInterval: (query) =>
      awaiting && !isConnectorConnected(query.state.data, connectorId)
        ? 1500
        : false,
  })
  const connected = isConnectorConnected(connections, connectorId)

  // Stop waiting once the popup is closed (or after ten minutes) without an
  // authorization. `awaiting` used to stay true for good: the Connect button
  // stayed disabled and the connection list was polled every 1.5 s forever.
  useEffect(() => {
    if (!awaiting || connected) return
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const popup = popupRef.current
      const timedOut = Date.now() - startedAt > AUTHORIZATION_TIMEOUT_MS
      if (!timedOut && popup && !popup.closed) return
      clearInterval(timer)
      // One last look, in case the authorization landed as the popup closed.
      void refetchConnections().finally(() => setAwaiting(false))
    }, 1000)
    return () => clearInterval(timer)
  }, [awaiting, connected, refetchConnections])

  const resumeMutation = useMutation({
    mutationFn: async () => {
      if (!item.issue_id) return
      await api.startIssueRun(item.issue_id)
      // The run has started. Failing to clear the inbox item must not report
      // the resume as failed, or a retry would start a second run.
      await api.archiveInbox(item.id).catch(() => {
        toast.info("Run started, but this item couldn't be cleared")
      })
    },
    onSuccess: invalidate,
    onError: () => toast.error('Failed to resume issue'),
  })

  const dismissMutation = useMutation({
    mutationFn: () => api.archiveInbox(item.id),
    onSuccess: invalidate,
    onError: () => toast.error('Failed to dismiss'),
  })

  const connect = () => {
    if (!connector) return
    if (!connector.executorSlug) {
      navigate({ to: '/connectors' })
      return
    }
    const popup = window.open(
      executorOAuthStartUrl(connector.executorSlug, 'user'),
      'connector-oauth',
      'popup=yes,width=620,height=760',
    )
    if (!popup) {
      toast.error('Allow popups to connect this connector')
      return
    }
    popupRef.current = popup
    setAwaiting(true)
  }

  return (
    <div className="space-y-3 rounded-lg border bg-card px-3 py-3">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{connectorLabel}</p>
        <p className="whitespace-pre-wrap text-sm text-foreground">
          {item.body}
        </p>
      </div>
      {awaiting && !connected && (
        <p className="text-sm text-muted-foreground">
          Waiting for authorization...
        </p>
      )}
      <div className="flex items-center gap-2">
        {connected ? (
          <Button
            size="sm"
            onClick={() => resumeMutation.mutate()}
            disabled={resumeMutation.isPending}
          >
            Resume issue
          </Button>
        ) : (
          <Button size="sm" onClick={connect} disabled={!connector || awaiting}>
            Connect {connectorLabel}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          onClick={() => dismissMutation.mutate()}
          disabled={dismissMutation.isPending}
        >
          Dismiss
        </Button>
      </div>
    </div>
  )
}

function WorkProductInboxAction({
  workProduct,
  connectorId,
  reviewMutation,
  canSaveFiles,
}: {
  canSaveFiles: boolean
  workProduct: IssueWorkProduct
  connectorId?: string | null
  reviewMutation: ReturnType<typeof useReviewWorkProduct>
}) {
  const review = (action: WorkProductReviewAction) =>
    reviewMutation.mutate({ id: workProduct.id, action })
  const pending =
    reviewMutation.isPending && reviewMutation.variables?.id === workProduct.id
      ? reviewMutation.variables.action
      : null

  return (
    <WorkProductCard
      workProduct={workProduct}
      onSaveFiles={canSaveFiles ? () => review('save_to_files') : undefined}
      connectorId={connectorId}
      pendingAction={pending}
      onApprove={() => review('approve')}
      onApproveAndClose={() => review('approve_and_close')}
      onRequestChanges={() => review('request_changes')}
      onApply={() =>
        reviewMutation.mutateAsync({ id: workProduct.id, action: 'apply' })
      }
      onApplyPr={() =>
        reviewMutation.mutateAsync({ id: workProduct.id, action: 'apply_pr' })
      }
    />
  )
}

function QuestionInboxAction({
  item,
  question,
}: {
  item: InboxItem
  question: StructuredQuestion
}) {
  const invalidate = useIssueActionInvalidation(item.issue_id)
  const answerMutation = useMutation({
    mutationFn: (answer: string | string[]) => {
      const content = Array.isArray(answer) ? answer.join('\n') : answer
      return api.createComment(item.issue_id!, content)
    },
    onSuccess: invalidate,
    onError: () => toast.error('Failed to answer question'),
  })

  if (!item.issue_id) return null

  return (
    <QuestionCard
      question={question}
      agentName="Garden"
      onSubmit={(answer) => answerMutation.mutate(answer)}
      submitting={answerMutation.isPending}
      pulseOnMount
    />
  )
}

function ApprovalInboxAction({
  item,
  fallback,
}: {
  item: InboxItem
  fallback: { title: string; body: string; targetLabel?: string } | null
}) {
  const invalidate = useIssueActionInvalidation(item.issue_id)
  const requestId = item.details?.request_id ?? item.details?.approval_id
  const resolveMutation = useMutation({
    mutationFn: (approved: boolean) =>
      api.resolvePermissionRequest({ id: requestId!, approved }),
    onSuccess: invalidate,
    onError: () => toast.error('Failed to resolve approval'),
  })

  if (!requestId && !fallback) return null

  return (
    <ApprovalCard
      kind={item.details?.kind ?? 'connector_write'}
      title={fallback?.title ?? item.title}
      targetLabel={fallback?.targetLabel}
      body={<ConnectorWriteBody text={fallback?.body ?? item.body ?? ''} />}
      onApprove={() => requestId && resolveMutation.mutate(true)}
      onDeny={() => requestId && resolveMutation.mutate(false)}
      pending={resolveMutation.isPending}
      standalone
    />
  )
}

export function InboxControlPlane({ item }: { item: InboxItem }) {
  const wsId = useWorkspaceId()
  const issueId = item.issue_id
  const { data } = useQuery({
    ...issueActiveRunOptions(issueId ?? ''),
    enabled: Boolean(issueId),
  })
  const { data: issue } = useQuery({
    ...issueDetailOptions(wsId, issueId ?? ''),
    enabled: Boolean(issueId),
  })

  const { data: issueWorkProducts } = useQuery({
    ...issueWorkProductsOptions(issueId ?? ''),
    enabled: Boolean(issueId),
  })
  const events = data?.events ?? []
  const run = data?.run ?? null
  const workProducts = issueWorkProducts ?? []
  const question = useMemo(() => pendingQuestionFromEvents(events), [events])
  const approval = useMemo(() => pendingApprovalFromEvents(events), [events])
  const selectedWorkProduct = workProductForItem(item, workProducts)
  const connectorId = issue?.source_summary?.connector_id ?? null
  const reviewMutation = useReviewWorkProduct(issueId)
  const saveFilesWorkProductId = latestDocumentWorkProductId(workProducts)
  const remainingWorkProducts = selectedWorkProduct
    ? workProducts.filter((wp) => wp.id !== selectedWorkProduct.id)
    : workProducts

  return (
    <div className="space-y-3">
      {item.type === 'waiting_for_input' && question && (
        <QuestionInboxAction item={item} question={question} />
      )}

      {item.type === 'review_requested' && (
        <ApprovalInboxAction item={item} fallback={approval} />
      )}

      {item.type === 'wp_review' && selectedWorkProduct && (
        <WorkProductInboxAction
          workProduct={selectedWorkProduct}
          canSaveFiles={
            issue?.team_id === null &&
            selectedWorkProduct.id === saveFilesWorkProductId
          }
          connectorId={connectorId}
          reviewMutation={reviewMutation}
        />
      )}

      {item.type === 'brain_proposal' && (
        <BrainProposalInboxAction
          key={`${item.id}:${item.details?.publish_status}`}
          item={item}
        />
      )}

      {item.type === 'connector_needed' && (
        <ConnectorNeededInboxAction item={item} />
      )}

      {(item.type === 'task_failed' || item.type === 'agent_blocked') &&
        run && (
          <div className="rounded-lg border bg-card px-3 py-2">
            <LastRunSummary
              lastRun={{
                status: run.status,
                finished_at: run.finished_at,
                usage: run.usage ?? null,
              }}
            />
            {run.failure && (
              <p className="mt-2 break-words text-xs text-destructive">
                {describeRunFailure(run.failure).title}{' '}
                {describeRunFailure(run.failure).nextStep}
              </p>
            )}
          </div>
        )}

      {remainingWorkProducts.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Work products
          </h3>
          <WorkProductList
            workProducts={remainingWorkProducts}
            saveFilesWorkProductId={saveFilesWorkProductId}
            onSaveFiles={
              issue?.team_id === null
                ? (id) => reviewMutation.mutate({ id, action: 'save_to_files' })
                : undefined
            }
            connectorId={connectorId}
            pending={reviewMutation.isPending ? reviewMutation.variables : null}
            onApprove={(id) => reviewMutation.mutate({ id, action: 'approve' })}
            onApproveAndClose={(id) =>
              reviewMutation.mutate({ id, action: 'approve_and_close' })
            }
            onRequestChanges={(id) =>
              reviewMutation.mutate({ id, action: 'request_changes' })
            }
            onApply={(id) =>
              reviewMutation.mutateAsync({ id, action: 'apply' })
            }
            onApplyPr={(id) =>
              reviewMutation.mutateAsync({ id, action: 'apply_pr' })
            }
          />
        </div>
      )}
    </div>
  )
}
