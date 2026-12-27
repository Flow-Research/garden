import {
  useState,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useWorkspaceId } from '@garden/app-state/hooks'
import {
  inboxListOptions,
  meetingApprovalOptions,
  meetingApprovalSummariesOptions,
  decisionProposalSummariesOptions,
  needsYouCountsOptions,
  refreshInboxAndCount,
  groupInboxItems,
  type InboxThread,
} from '@/lib/inbox/queries'
import { gmailListOptions } from '@/lib/gmail/queries'
import type {
  GmailDraftSummary,
  GmailEmailSummary,
} from '@/lib/api/gmail-contract'
import { useMarkInboxRead, useArchiveInbox } from '@/lib/inbox/mutations'
import { api } from '@/lib/api'
import { issueKeys } from '@/lib/issues/queries'
import { useActorName } from '@/lib/workspace/hooks'
import { useNavigation } from '../../navigation'
import { useSurfaceNavigation } from '@/features/navigation/use-surface-navigation'
import { toast } from 'sonner'
import { ArrowLeft, MailOpen, X } from 'lucide-react'
import type { InboxItem } from '@garden/core/types'
import { LoadError } from '@garden/ui/components/common/load-error'
import { Sheet, SheetContent, SheetTitle } from '@garden/ui/components/ui/sheet'
import { Button } from '@garden/ui/components/ui/button'

import { useIsMobile } from '@garden/ui/hooks/use-mobile'
import { InboxListItemV2 } from './inbox-list-item'
import { typeLabels } from './inbox-detail-label'
import { InboxListHeaderV2 } from './inbox-headers/inbox-header-v2'
import {
  needsYouCount,
  needsYouSections,
  NEEDS_YOU_GROUPS,
  NEEDS_YOU_GROUP_LABELS,
  placeOfThread,
  updateThreads,
} from '@/lib/inbox/sections'
import {
  readInboxView,
  writeInboxView,
  type InboxTab,
  type InboxView,
} from '../inbox-view'
import { InboxFooter } from './inbox-footer'
import { InboxComposeDialog } from './inbox-compose-dialog'
import { GmailDetail, GmailErrorState, GmailListItem } from './gmail-views'
import { InboxNotificationDetailV2 } from './inbox-details/inbox-notification-detail'

const NO_INBOX_ITEMS: InboxItem[] = []

/** Subscribes to the viewport media query without leaking a render-time listener. */
function useIsDesktop(): boolean {
  const query = '(min-width: 1024px)'
  return useSyncExternalStore(
    (onStoreChange) => {
      const mql = window.matchMedia(query)
      const onChange = () => onStoreChange()
      mql.addEventListener('change', onChange)
      return () => mql.removeEventListener('change', onChange)
    },
    () => window.matchMedia(query).matches,
    () => false,
  )
}

// ---------------------------------------------------------------------------
// Empty state — centered full-pane
// ---------------------------------------------------------------------------
const InboxEmptyIcon = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      xmlnsXlink="http://www.w3.org/1999/xlink"
      width="32"
      height="32"
      viewBox="0 0 32 32"
      fill="none"
    >
      <g>
        <g style={{ display: 'none' }}>
          <g className="fills">
            <rect
              width="32"
              height="32"
              x="0"
              transform="matrix(1.000000, 0.000000, 0.000000, 1.000000, 0.000000, 0.000000)"
              style={{ fill: 'none' }}
              ry="0"
              fill="none"
              rx="0"
              y="0"
            />
          </g>
        </g>

        <g style={{ fill: 'rgb(0, 0, 0)' }}>
          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.4736328125,5.477294921875,31.999755859375,6.003662109375,31.999755859375,6.6484375L31.999755859375,25.3515625C31.999755859375,25.994873046875,31.4736328125,26.522705078125,30.828857421875,26.522705078125L1.171142578125,26.522705078125C0.5263671875,26.522705078125,0.000244140625,25.994873046875,0.000244140625,25.3515625L0.000244140625,6.6484375C0.000244140625,6.003662109375,0.5263671875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 178, 41)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.4736328125,5.477294921875,31.999755859375,6.003662109375,31.999755859375,6.6484375L31.999755859375,9.413818359375L18.804443359375,18.775390625C17.103759765625,19.981689453125,14.896240234375,19.981689453125,13.195556640625,18.775390625L0.000244140625,9.413818359375L0.000244140625,6.6484375C0.000244140625,6.003662109375,0.5263671875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 160, 37)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M0.000244140625,24.510009765625L11.99609375,15.9990234375L0.000244140625,7.48828125Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 152, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M31.999755859375,24.510009765625L20.00390625,15.9990234375L31.999755859375,7.48828125Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 152, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M21.361083984375,16.961181640625L20.00390625,15.9990234375L31.999755859375,7.48828125L31.999755859375,9.413818359375Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 137, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.4736328125,5.477294921875,31.999755859375,6.003662109375,31.999755859375,6.6484375L31.999755859375,7.48828125L17.895751953125,17.494384765625C16.740478515625,18.314697265625,15.259521484375,18.314697265625,14.1044921875,17.494384765625L0.000244140625,7.48828125L0.000244140625,6.6484375C0.000244140625,6.003662109375,0.5263671875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 213, 79)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M10.640869140625,16.961181640625L11.99609375,15.9990234375L0.000244140625,7.48828125L0.000244140625,9.413818359375Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 137, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.473876953125,5.477294921875,32,6.003662109375,32,6.648193359375L32,25.351806640625C32,25.9951171875,31.473876953125,26.522705078125,30.828857421875,26.522705078125L1.171142578125,26.522705078125C0.526123046875,26.522705078125,0,25.9951171875,0,25.351806640625L0,6.648193359375C0,6.003662109375,0.526123046875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 178, 41)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.473876953125,5.477294921875,32,6.003662109375,32,6.648193359375L32,9.413818359375L18.804443359375,18.775390625C17.103759765625,19.981689453125,14.896240234375,19.981689453125,13.195556640625,18.775390625L0,9.413818359375L0,6.648193359375C0,6.003662109375,0.526123046875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 160, 37)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M0,24.510498046875L11.99609375,15.9990234375L0,7.48828125Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 152, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M32,24.510498046875L20.00390625,15.9990234375L32,7.48828125Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 152, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M21.361083984375,16.961181640625L20.00390625,15.9990234375L32,7.48828125L32,9.413818359375Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 137, 0)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M1.171142578125,5.477294921875L30.828857421875,5.477294921875C31.473876953125,5.477294921875,32,6.003662109375,32,6.648193359375L32,7.488037109375L17.895751953125,17.494384765625C16.740478515625,18.314697265625,15.259521484375,18.314697265625,14.104248046875,17.494384765625L0,7.48828125L0,6.648193359375C0,6.003662109375,0.526123046875,5.477294921875,1.171142578125,5.477294921875Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(255, 213, 79)' }}
              />
            </g>
          </g>

          <g>
            <g className="fills">
              <path
                d="M10.640625,16.961181640625L11.99609375,15.9990234375L0,7.48828125L0,9.413818359375Z"
                fillRule="evenodd"
                clipRule="evenodd"
                style={{ fill: 'rgb(230, 137, 0)' }}
              />
            </g>
          </g>
        </g>
      </g>
    </svg>
  )
}

function InboxEmptyState({
  title,
  body,
  icon,
}: {
  title: string
  body: string
  icon?: React.ReactNode
}) {
  return (
    <div className="flex h-full w-full items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center text-center">
        {icon ? (
          <div className="flex size-14 items-center justify-center">{icon}</div>
        ) : (
          <InboxEmptyIcon />
        )}

        <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">
          {title}
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          {body}
        </p>
      </div>
    </div>
  )
}

function ListSection({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <section aria-label={label}>
      <h3 className="px-3 pt-3 pb-1.5 text-xs font-semibold text-muted-foreground">
        {label}
      </h3>
      <div className="divide-y divide-border border-t">{children}</div>
    </section>
  )
}

function focusForInboxItem(item: InboxItem): string | null {
  const details = item.details ?? {}

  if (
    (item.type === 'new_comment' ||
      item.type === 'mentioned' ||
      item.type === 'reaction_added') &&
    details.comment_id
  ) {
    return `comment:${details.comment_id}`
  }
  if (item.type === 'waiting_for_input') {
    return `question:${details.run_id ?? item.issue_id ?? item.id}`
  }
  if (item.type === 'wp_review') {
    return `wp_review:${details.work_product_id ?? item.id}`
  }
  if (item.type === 'review_requested') {
    return `approval:${details.approval_id ?? details.request_id ?? details.run_id ?? item.issue_id ?? item.id}`
  }
  if (item.type === 'task_failed') {
    return `failed_run:${details.run_id ?? item.issue_id ?? item.id}`
  }
  if (item.type === 'agent_blocked') {
    return `blocked:${details.run_id ?? item.issue_id ?? item.id}`
  }
  if (item.type === 'task_completed' && details.run_id) {
    return `run:${details.run_id}`
  }
  return null
}

// -------------------------
// Page
// ------------------------

export function InboxPage() {
  const { searchParams, replace, push, back } = useNavigation()
  const { openIssue } = useSurfaceNavigation()
  const selectedKey = searchParams.get('item') ?? ''
  // The tab lives in the URL, so it can be linked and survives a reload.
  const urlView = readInboxView(searchParams)
  const isMobile = useIsMobile()
  // On mobile, opening an item pushes a history entry, so Back returns to
  // the list instead of leaving the inbox.
  const pushedSelectionRef = useRef(false)

  const [search, setSearch] = useState('')
  const [composeOpen, setComposeOpen] = useState(false)
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null)
  const [moreItems, setMoreItems] = useState<
    readonly (GmailEmailSummary | GmailDraftSummary)[]
  >([])
  const [moreCursor, setMoreCursor] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  // Bumped on every view switch. A page that comes back for an older request
  // is dropped; it used to be appended to whichever view was showing by then.
  const loadMoreRequestRef = useRef(0)

  const setSelectedKey = useCallback(
    (key: string, item?: InboxItem | null, options?: { view?: InboxView }) => {
      if (typeof window === 'undefined') return
      const url = new URL(window.location.href)
      if (key) url.searchParams.set('item', key)
      else url.searchParams.delete('item')

      if (options?.view) writeInboxView(url, options.view)

      if (item?.issue_id) url.searchParams.set('issue', item.issue_id)
      else url.searchParams.delete('issue')

      const focus = item ? focusForInboxItem(item) : null
      if (focus) url.searchParams.set('focus', focus)
      else url.searchParams.delete('focus')
      const path = `${url.pathname}${url.search}`
      pushedSelectionRef.current = Boolean(key) && isMobile
      if (pushedSelectionRef.current) push(path)
      else replace(path)
    },
    [isMobile, push, replace],
  )

  const wsId = useWorkspaceId()
  const inboxQuery = useQuery(inboxListOptions(wsId))
  const queryItems = inboxQuery.data ?? NO_INBOX_ITEMS
  const allThreads = useMemo(() => groupInboxItems(queryItems), [queryItems])
  // An `?item=` link opens the tab that holds the item.
  const linkedThread = selectedKey
    ? (allThreads.find((thread) => thread.id === selectedKey) ??
      allThreads.find((thread) =>
        thread.items.some((item) => item.id === selectedKey),
      ))
    : undefined
  const tab: InboxTab = linkedThread
    ? placeOfThread(linkedThread) === 'updates'
      ? 'updates'
      : 'needs'
    : urlView.tab
  const view: InboxView = { ...urlView, tab }
  const gmailView = tab === 'email' ? view.mail : null
  const gmailQuery = useQuery(gmailListOptions(wsId, gmailView))
  const summariesQuery = useQuery(
    meetingApprovalSummariesOptions(
      wsId,
      queryItems.some((item) => item.type === 'meeting_approval'),
    ),
  )
  const meetingSummaries = useMemo(
    () =>
      new Map(
        (summariesQuery.data ?? []).map((summary) => [summary.id, summary]),
      ),
    [summariesQuery.data],
  )
  const decisionsQuery = useQuery(
    decisionProposalSummariesOptions(
      wsId,
      queryItems.some(
        (item) =>
          item.type === 'brain_proposal' &&
          item.details?.proposal_type === 'decision',
      ),
    ),
  )
  const decisionSummaries = useMemo(
    () =>
      new Map(
        (decisionsQuery.data ?? []).map((summary) => [summary.id, summary]),
      ),
    [decisionsQuery.data],
  )

  const { getActorName } = useActorName()

  const query = search.trim().toLowerCase()
  const items = useMemo(() => {
    return allThreads.filter((thread) => {
      if (view.unreadOnly && thread.read) return false
      if (!query) return true
      const haystack = thread.items
        .flatMap((item) => [
          item.title,
          meetingSummaries.get(item.details?.approval_id ?? '')?.title ?? '',
          decisionSummaries.get(item.details?.proposal_id ?? '')?.claim ?? '',
          decisionSummaries.get(item.details?.proposal_id ?? '')
            ?.meetingTitle ?? '',
          item.body ?? '',
          typeLabels[item.type] ?? '',
          getActorName(
            item.actor_type ?? item.recipient_type,
            item.actor_id ?? item.recipient_id,
          ) ?? '',
        ])
        .join(' ')
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [
    allThreads,
    query,
    view.unreadOnly,
    getActorName,
    meetingSummaries,
    decisionSummaries,
  ])
  const sections = useMemo(() => needsYouSections(items), [items])
  const updates = useMemo(() => updateThreads(items), [items])
  // Counts come from the server so they cover the whole Inbox; the loaded
  // list is only a fallback until they arrive.
  const countsQuery = useQuery(needsYouCountsOptions(wsId))
  const needsYou = countsQuery.data?.total ?? needsYouCount(allThreads)
  // A group is truncated when the server counts more than the list loaded,
  // whatever the Unread only toggle hides. A group with no loaded rows still
  // shows, so waiting work past the list's limit never reads as none.
  const loadedByGroup = useMemo(
    () =>
      new Map(
        needsYouSections(allThreads).map((section) => [
          section.group,
          section.threads.length,
        ]),
      ),
    [allThreads],
  )
  // The server places a thread by all its items, the list only by the ones it
  // loaded, so one thread can count in different groups. A group with no
  // loaded rows shows only when whole threads are missing from the list.
  const unloadedWaiting = needsYou - needsYouCount(allThreads)
  const needsYouGroups = NEEDS_YOU_GROUPS.map((group) => {
    const loaded = loadedByGroup.get(group) ?? 0
    return {
      group,
      label: NEEDS_YOU_GROUP_LABELS[group],
      threads:
        sections.find((section) => section.group === group)?.threads ?? [],
      loaded,
      total: Math.max(countsQuery.data?.groups[group] ?? 0, loaded),
    }
  }).filter(
    (group) =>
      group.threads.length > 0 ||
      (!view.unreadOnly && unloadedWaiting > 0 && group.total > group.loaded),
  )

  const isDesktop = useIsDesktop()

  const showDetailAsOverlay = !isDesktop

  const selectedThread =
    items.find((thread) => thread.id === selectedKey) ??
    allThreads.find((thread) => thread.id === selectedKey) ??
    allThreads.find((thread) =>
      thread.items.some((item) => item.id === selectedKey),
    ) ??
    null
  const selected = selectedThread?.summary ?? null

  const gmailItems = useMemo(() => {
    const seen = new Set<string>()
    const rows = [...(gmailQuery.data?.items ?? []), ...moreItems].filter(
      (item) => {
        if (seen.has(item.id)) return false
        seen.add(item.id)
        return true
      },
    )
    const query = search.trim().toLowerCase()
    if (!query) return rows
    return rows.filter((item) =>
      [item.subject, item.snippet, item.from, item.to]
        .join(' ')
        .toLowerCase()
        .includes(query),
    )
  }, [gmailQuery.data, moreItems, search])

  const activeCursor =
    moreItems.length > 0 ? moreCursor : (gmailQuery.data?.nextCursor ?? null)

  const selectedGmail =
    gmailView !== null
      ? (gmailItems.find((item) => item.id === selectedKey) ?? null)
      : null
  const hasSelection = selected !== null || selectedGmail !== null

  const handleViewChange = (next: InboxView) => {
    if (next.tab === 'email' || view.tab === 'email') {
      loadMoreRequestRef.current += 1
      setMoreItems([])
      setMoreCursor(null)
      setLoadingMore(false)
    }
    setSelectedKey('', null, { view: next })
  }

  const handleLoadMore = () => {
    if (!gmailView || loadingMore || !activeCursor) return
    const request = ++loadMoreRequestRef.current
    setLoadingMore(true)
    api
      .listGmail(gmailView, activeCursor)
      .then((page) => {
        if (request !== loadMoreRequestRef.current) return
        setMoreItems((current) => [...current, ...page.items])
        setMoreCursor(page.nextCursor)
        setLoadingMore(false)
      })
      .catch((error: unknown) => {
        if (request !== loadMoreRequestRef.current) return
        setLoadingMore(false)
        toast.error(
          error instanceof Error ? error.message : 'Could not load more email.',
        )
      })
  }

  const openComposer = (draftId: string | null) => {
    setEditingDraftId(draftId)
    setComposeOpen(true)
  }

  const handleComposeOpenChange = (open: boolean) => {
    setComposeOpen(open)
    if (!open) setEditingDraftId(null)
  }

  // Starting an email belongs to the Email tab. The composer stays mounted so
  // a draft survives a tab switch.
  const footer =
    gmailView !== null ? (
      <div className="bg-background/30 px-3 py-2">
        <InboxFooter onNewEmail={() => openComposer(null)} />
      </div>
    ) : null
  const composer = (
    <InboxComposeDialog
      open={composeOpen}
      onOpenChange={handleComposeOpenChange}
      draftId={editingDraftId}
    />
  )

  const markReadMutation = useMarkInboxRead()
  const archiveMutation = useArchiveInbox()
  const queryClient = useQueryClient()
  const replyMutation = useMutation({
    mutationFn: ({ issueId, content }: { issueId: string; content: string }) =>
      api.createComment(issueId, content),
    onSuccess: (_comment, variables) => {
      void refreshInboxAndCount(queryClient, wsId)
      queryClient.invalidateQueries({
        queryKey: issueKeys.detail(wsId, variables.issueId),
        exact: true,
      })
      queryClient.invalidateQueries({
        queryKey: issueKeys.timeline(variables.issueId),
        exact: true,
      })
    },
    onError: () => toast.error('Failed to send reply'),
  })

  const handleSelect = (thread: InboxThread) => {
    setSelectedKey(thread.id, thread.latest)
    if (!thread.read) {
      markReadMutation.mutate(thread.latest.id, {
        onError: () => toast.error('Failed to mark as read'),
      })
    }
  }

  const handleArchive = (thread: InboxThread) => {
    if (thread.id === selectedThread?.id) setSelectedKey('')
    archiveMutation.mutate(thread.latest.id, {
      onError: () => toast.error('Failed to archive'),
    })
  }

  const handleOpenIssue = useCallback(
    (item: InboxItem) => {
      if (!item.issue_id) return
      setSelectedKey(item.id, item)
      openIssue(
        { id: item.issue_id, title: item.title },
        { focus: focusForInboxItem(item) },
      )
    },
    [openIssue, setSelectedKey],
  )

  const handleReply = useCallback(
    (content: string) => {
      const issueId = selected?.issue_id
      if (!issueId) return Promise.resolve(false)

      return new Promise<boolean>((resolve) => {
        replyMutation.mutate(
          { issueId, content },
          {
            onSuccess: () => resolve(true),
            onError: () => resolve(false),
          },
        )
      })
    },
    [replyMutation, selected?.issue_id],
  )

  // -- Shared sub-components --------------------------------------------------

  const listHeader = (
    <InboxListHeaderV2
      search={search}
      onSearchChange={setSearch}
      view={view}
      needsYouCount={needsYou}
      onTabChange={(next) => handleViewChange({ ...view, tab: next })}
      onUnreadOnlyChange={(unreadOnly) =>
        handleViewChange({ ...view, unreadOnly })
      }
      onMailChange={(mail) => handleViewChange({ ...view, mail })}
      onPrefetchMail={(mail) =>
        void queryClient.prefetchQuery(gmailListOptions(wsId, mail))
      }
    />
  )

  const gmailListBody = gmailQuery.isPending ? (
    <div className="flex items-center justify-center px-6 py-16 text-sm text-muted-foreground">
      Loading email...
    </div>
  ) : gmailQuery.isError ? (
    <GmailErrorState
      error={gmailQuery.error}
      onRetry={() => gmailQuery.refetch()}
    />
  ) : gmailItems.length === 0 ? (
    <InboxEmptyState
      title={view.mail === 'drafts' ? 'No drafts' : 'No sent messages'}
      body={
        view.mail === 'drafts'
          ? 'Drafts you save from the composer will appear here.'
          : 'Messages you send will appear here.'
      }
    />
  ) : (
    <>
      <div className="divide-y divide-border">
        {gmailItems.map((item) => (
          <GmailListItem
            key={item.id}
            item={item}
            badge={view.mail === 'drafts' ? 'Draft' : undefined}
            isSelected={item.id === selectedKey}
            onClick={() => setSelectedKey(item.id)}
          />
        ))}
      </div>
      {activeCursor ? (
        <div className="flex justify-center px-3 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={handleLoadMore}
          >
            {loadingMore ? 'Loading...' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </>
  )

  const renderRow = (thread: InboxThread) => (
    <InboxListItemV2
      key={thread.id}
      item={thread.summary}
      eventCount={thread.items.length}
      meetingSummary={meetingSummaries.get(
        thread.summary.details?.approval_id ?? '',
      )}
      decisionSummary={decisionSummaries.get(
        thread.summary.details?.proposal_id ?? '',
      )}
      isSelected={thread.id === selectedThread?.id}
      onPreload={() => {
        const item = thread.summary
        const approvalId = item.details?.approval_id
        if (item.type === 'meeting_approval' && approvalId) {
          void queryClient.prefetchQuery(
            meetingApprovalOptions(item, approvalId),
          )
        }
      }}
      onClick={() => handleSelect(thread)}
      onArchive={() => handleArchive(thread)}
    />
  )

  const listBody =
    gmailView !== null ? (
      gmailListBody
    ) : inboxQuery.isPending ? (
      <div className="flex items-center justify-center px-6 py-16 text-sm text-muted-foreground">
        Loading inbox...
      </div>
    ) : inboxQuery.isError && allThreads.length === 0 ? (
      <LoadError
        className="justify-center px-6 py-16"
        message="Could not load your inbox."
        onRetry={() => void inboxQuery.refetch()}
        retrying={inboxQuery.isFetching}
      />
    ) : query ? (
      // Search looks across Needs you and Updates, so a match is never
      // hidden behind the other tab.
      sections.length === 0 && updates.length === 0 ? (
        <InboxEmptyState
          title="Nothing matches"
          body="No notifications match that search. Try a different query."
        />
      ) : (
        <>
          {sections.length > 0 && (
            <ListSection label="Needs you">
              {sections.flatMap((section) => section.threads).map(renderRow)}
            </ListSection>
          )}
          {updates.length > 0 && (
            <ListSection label="Updates">{updates.map(renderRow)}</ListSection>
          )}
        </>
      )
    ) : tab === 'needs' ? (
      needsYouGroups.length === 0 ? (
        view.unreadOnly && needsYou > 0 ? (
          <InboxEmptyState
            title="Nothing unread"
            body="Everything waiting for you has been read. Turn off Unread only to see it."
          />
        ) : (
          <InboxEmptyState
            title="Nothing needs you right now"
            body="New questions, approvals and decisions will show up here."
          />
        )
      ) : (
        needsYouGroups.map((section) => (
          <ListSection
            key={section.group}
            label={`${section.label} · ${section.total}`}
          >
            {section.threads.map(renderRow)}
            {section.total > section.loaded && (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                {view.unreadOnly
                  ? 'More waiting items are older than what the Inbox has loaded.'
                  : section.loaded === 0
                    ? `${section.total} waiting, older than what the Inbox has loaded.`
                    : `Showing the ${section.loaded} newest of ${section.total}.`}
              </p>
            )}
          </ListSection>
        ))
      )
    ) : updates.length === 0 ? (
      <InboxEmptyState
        title={view.unreadOnly ? 'Nothing unread' : 'No updates'}
        body={
          view.unreadOnly
            ? 'Turn off Unread only to see every update.'
            : 'Comments, mentions and run results will show up here.'
        }
      />
    ) : (
      <div className="divide-y divide-border">{updates.map(renderRow)}</div>
    )

  const detailContent =
    gmailView !== null ? (
      selectedGmail ? (
        <GmailDetail
          item={selectedGmail}
          onEditDraft={(draftId) => openComposer(draftId)}
        />
      ) : (
        <div className="flex min-h-[calc(100dvh-120px)] w-full items-center justify-center">
          <InboxEmptyState
            title="No messages"
            body="Select an email to read it here"
          />
        </div>
      )
    ) : selected ? (
      // Keyed by thread: the reply box is an uncontrolled contentEditable, so
      // reusing the instance carried a draft typed for one thread into the
      // next, where Send posted it to the wrong issue.
      <InboxNotificationDetailV2
        key={selectedThread?.id ?? selected.id}
        item={selected}
        items={selectedThread?.items ?? [selected]}
        onArchive={() => {
          if (selectedThread) handleArchive(selectedThread)
        }}
        onOpenIssue={() => handleOpenIssue(selected)}
        onReply={handleReply}
        submittingReply={replyMutation.isPending}
      />
    ) : (
      <div className="flex min-h-[calc(100dvh-120px)] w-full items-center justify-center">
        <InboxEmptyState
          title="Nothing open"
          body="Pick something from the list to see it here"
          icon={
            <div className="bg-muted size-20 flex items-center justify-center rounded-full text-muted-foreground shrink-0">
              <MailOpen strokeWidth={0.5} size={35} />
            </div>
          }
        />
      </div>
    )

  // -- Mobile

  if (isMobile) {
    return hasSelection ? (
      <div className="flex flex-1 flex-col min-h-0">
        <div className="flex h-12 shrink-0 items-center border-b px-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (pushedSelectionRef.current) back()
              else setSelectedKey('')
            }}
            className="gap-1.5 text-muted-foreground"
          >
            <ArrowLeft className="size-4" />
            Inbox
          </Button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">{detailContent}</div>
        {composer}
      </div>
    ) : (
      <div className="flex flex-1 flex-col min-h-0">
        {listHeader}
        <div className="flex-1 min-h-0 overflow-y-auto">{listBody}</div>
        {footer}
        {composer}
      </div>
    )
  }

  // -- Medium

  if (showDetailAsOverlay) {
    return (
      <div className="relative flex flex-1 min-h-0">
        <div className="flex min-w-0 flex-1 flex-col">
          {listHeader}
          <div className="flex-1 min-h-0 overflow-y-auto">{listBody}</div>
          {footer}
          {composer}
        </div>

        {/* Sheet, not a hand-built overlay: it traps focus, closes on
            Escape and locks page scroll, which the overlay did not. */}
        <Sheet
          open={hasSelection}
          onOpenChange={(open) => {
            if (!open) setSelectedKey('')
          }}
        >
          <SheetContent
            side="right"
            showCloseButton={false}
            className="w-full gap-0 p-0 data-[side=right]:sm:max-w-xl"
          >
            <SheetTitle className="sr-only">Notification detail</SheetTitle>
            <div className="flex h-12 shrink-0 items-center justify-end border-b px-2">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setSelectedKey('')}
                aria-label="Close"
                className="text-muted-foreground"
              >
                <X className="size-4" />
              </Button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
              {detailContent}
            </div>
          </SheetContent>
        </Sheet>
      </div>
    )
  }

  // -- Desktop

  const listWidth = 'w-[320px]'

  return (
    <div className="flex flex-1 min-h-0">
      <div
        className={`${listWidth} shrink-0 overflow-hidden border-r transition-[width] duration-200 ease-out`}
      >
        <div className="flex h-full w-full flex-col">
          {listHeader}
          <div className="flex-1 min-h-0 overflow-y-auto">{listBody}</div>
          {footer}
          {composer}
        </div>
      </div>
      <div className="flex flex-1 min-w-0 min-h-0 flex-col">
        {detailContent}
      </div>
    </div>
  )
}
