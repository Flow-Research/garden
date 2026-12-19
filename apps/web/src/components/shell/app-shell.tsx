import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  Outlet,
  useNavigate,
  useRouter,
  useRouterState,
} from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Result } from 'better-result'
import { toast } from 'sonner'
import { AppSidebar } from '@garden/ui/components/shell/app-sidebar'
import { AppTopBar } from '@garden/ui/components/shell/app-topbar'
import { Button } from '@garden/ui/components/ui/button'
import { Skeleton } from '@garden/ui/components/ui/skeleton'
import { useIsMobile } from '@garden/ui/hooks/use-mobile'
import { cn } from '@garden/ui/lib/utils'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { deduplicateInboxItems, inboxListOptions } from '@/lib/inbox/queries'
import { subscribeInboxToasts } from '@/features/inbox/inbox-toast'
import { workspaceListOptions } from '@/lib/workspace/queries'
import {
  agentListOptions,
  connectionListOptions,
  memberListOptions,
  skillListOptions,
} from '@/lib/workspace/queries'
import { InviteMembersDialog } from '@/features/settings/components/invite-members-dialog'
import { SearchCommand } from '@/features/search'
import { ChatRuntimeProvider } from '@/features/chat/chat-runtime-provider'
import { CreateWorkspaceModal } from '@/features/modals/create-workspace'
import { ProductTour } from '@/features/product-tour/product-tour'
import { OnboardingIntro } from '@/features/onboarding/onboarding-intro'
import { useOnboardingIntroStore } from '@/features/onboarding/onboarding-intro-store'
import {
  EMPTY_SURFACE_TABS,
  useSurfaceTabsStore,
  withActiveTab,
} from '@garden/app-state/surface-tabs'
import {
  NAV_ITEMS,
  TEAM_NAV_CHILDREN,
  navItemForPathname,
  teamNavChildForPathname,
} from '@/features/navigation/nav-items'
import { useSurfaceNavigation } from '@/features/navigation/use-surface-navigation'
import { ChatTabsStrip } from './chat-tabs'
import { TaskTabsStrip } from './task-tabs'
import { UserCard } from './user-card'
import { WorkspaceMenu } from './workspace-menu'
import { workspaceSwitchTarget } from './workspace-switch-target'

/**
 * Mount-only prefetch for workspace-wide caches (agents, members, skills,
 * connections) so dialogs/pickers read warm caches instead of cold-fetching on
 * open. Moved unchanged from the retired workspace-layout; still renders null.
 */
function WorkspaceWarmCaches({ wsId }: { wsId: string }) {
  useQuery(agentListOptions(wsId))
  useQuery(memberListOptions(wsId))
  useQuery(skillListOptions(wsId))
  useQuery(connectionListOptions(wsId))
  return null
}

function WorkspaceLoadingSkeleton() {
  return (
    <section
      className="flex h-full flex-1 flex-col gap-3 p-4"
      aria-label="Loading workspace"
      aria-busy="true"
    >
      <div className="flex items-center gap-3">
        <Skeleton className="size-7 rounded-md" />
        <Skeleton className="h-3 w-40" />
      </div>
      <Skeleton className="h-9 w-full rounded-md" />
      <div className="flex flex-1 flex-col gap-2">
        <Skeleton className="h-4 w-full rounded-md" />
        <Skeleton className="h-4 w-11/12 rounded-md" />
        <Skeleton className="h-4 w-10/12 rounded-md" />
        <Skeleton className="h-4 w-9/12 rounded-md" />
      </div>
    </section>
  )
}

function WorkspaceSetupState({ onCreate }: { onCreate: () => void }) {
  return (
    <section className="flex h-full flex-1 items-center justify-center px-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <div className="space-y-1.5">
          <h2 className="text-sm font-medium text-text-neutral-default">
            Create a workspace
          </h2>
          <p className="text-sm text-text-secondary">
            Your account is ready. Create a workspace or open an invitation link
            to join one.
          </p>
        </div>
        <Button size="sm" onClick={onCreate}>
          New workspace
        </Button>
      </div>
    </section>
  )
}

const getInboxToastSnapshot = () => 0

/**
 * The redesigned app shell: flat labeled sidebar + 40px top bar + routed
 * content pane (Penpot "Garden" file, 2026-09). Replaces the icon rail +
 * context rail + FlexLayout dock. All authenticated surfaces render as routes
 * inside the Outlet; chat runtime, search, settings dialog, and workspace
 * cache warming mount once here.
 */
export function AppShell() {
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const queryClient = useQueryClient()
  const router = useRouter()

  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const workspace = useWorkspaceStore((state) => state.workspace)
  const switchWorkspace = useWorkspaceStore((state) => state.switchWorkspace)
  const clearWorkspace = useWorkspaceStore((state) => state.clearWorkspace)

  const { openIssue, openChatSession } = useSurfaceNavigation()
  const [collapsed, setCollapsed] = useState(false)
  // Below md the sidebar is a drawer over the content: a fixed 240px column
  // left a phone almost no room for the page.
  const isMobile = useIsMobile()
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const sidebarCollapsed = isMobile ? false : collapsed
  const drawerOpen = isMobile && mobileNavOpen
  useEffect(() => {
    if (!drawerOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileNavOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [drawerOpen])
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false)
  const onboardingOpen = useOnboardingIntroStore((state) => state.open)
  const [inviteOpening, setInviteOpening] = useState<{
    workspaceId: string
  } | null>(null)
  const [expandedNavIds, setExpandedNavIds] = useState<string[]>(() =>
    pathname.startsWith('/teams/') ? ['teams'] : [],
  )

  const workspaceId = workspace?.id ?? ''
  const workspaceListQuery = useQuery(workspaceListOptions())
  const { data: rawInboxItems = [] } = useQuery({
    ...inboxListOptions(workspaceId),
    enabled: !!workspaceId,
  })
  const memberListQuery = useQuery({
    ...memberListOptions(workspaceId),
    enabled: !!workspaceId,
  })
  const currentMemberRole = useMemo(
    () =>
      memberListQuery.data?.find((member) => member.user_id === user?.id)
        ?.role ?? null,
    [memberListQuery.data, user?.id],
  )
  const canManageTeams =
    currentMemberRole === 'owner' || currentMemberRole === 'admin'
  const inviteOpen =
    inviteOpening !== null &&
    inviteOpening.workspaceId === workspaceId &&
    canManageTeams
  if (inviteOpening !== null && !inviteOpen) setInviteOpening(null)
  const openInviteMembers = canManageTeams
    ? () => {
        setMobileNavOpen(false)
        setInviteOpening({ workspaceId })
      }
    : undefined

  const unreadInboxItems = useMemo(
    () => deduplicateInboxItems(rawInboxItems).filter((item) => !item.read),
    [rawInboxItems],
  )
  const unreadCount = unreadInboxItems.length

  const openInbox = useCallback(() => navigate({ to: '/inbox' }), [navigate])
  const openMembersSettings = useCallback(() => {
    setMobileNavOpen(false)
    void navigate({ to: '/settings/user-management/members' })
  }, [navigate])
  const subscribeInbox = useCallback(
    () =>
      subscribeInboxToasts({
        queryClient,
        workspaceId,
        onOpen: openInbox,
      }),
    [queryClient, workspaceId, openInbox],
  )
  useSyncExternalStore(
    subscribeInbox,
    getInboxToastSnapshot,
    getInboxToastSnapshot,
  )

  const activeNavId = navItemForPathname(pathname)?.id ?? null

  // Tab arrows (tabbable surfaces only): step the active selection through the
  // surface's open tabs. Active id comes from the route param when present.
  const tabbedNav =
    activeNavId === 'chats' || activeNavId === 'tasks' ? activeNavId : null
  const storedSurfaceTabs = useSurfaceTabsStore((s) =>
    tabbedNav
      ? (s.bySurface[tabbedNav] ?? EMPTY_SURFACE_TABS)
      : EMPTY_SURFACE_TABS,
  )
  const activeTabId = useRouterState({
    select: (s) => {
      const params = s.matches[s.matches.length - 1]?.params as
        | { threadId?: string; issueId?: string }
        | undefined
      return params?.threadId ?? params?.issueId ?? null
    },
  })
  const surfaceTabs = useMemo(
    () => withActiveTab(storedSurfaceTabs, tabbedNav ? activeTabId : null),
    [storedSurfaceTabs, tabbedNav, activeTabId],
  )
  const tabStep = useMemo(() => {
    const current = surfaceTabs.findIndex((tab) => tab.id === activeTabId)
    return { current, count: surfaceTabs.length }
  }, [surfaceTabs, activeTabId])

  const stepTab = useCallback(
    (direction: -1 | 1) => {
      if (!tabbedNav) return
      const next = surfaceTabs[tabStep.current + direction]
      if (!next) return
      if (tabbedNav === 'chats') openChatSession(next)
      else openIssue(next)
    },
    [tabbedNav, surfaceTabs, tabStep.current, openChatSession, openIssue],
  )

  const activeTeamChildId = teamNavChildForPathname(pathname)?.id ?? null

  const navItems = useMemo(
    () =>
      NAV_ITEMS.map((item) => ({
        ...item,
        // Real links, so a nav item can be opened in a new tab.
        href: item.to,
        badge: item.id === 'inbox' && unreadCount > 0 ? unreadCount : undefined,
        children:
          item.id === 'teams' && canManageTeams
            ? TEAM_NAV_CHILDREN.map((child) => ({ ...child, href: child.to }))
            : undefined,
      })),
    [unreadCount, canManageTeams],
  )

  const handleSelectNav = useCallback(
    (id: string) => {
      setMobileNavOpen(false)
      const child = TEAM_NAV_CHILDREN.find((entry) => entry.id === id)
      if (child) {
        void navigate({ to: child.to })
        return
      }
      const item = NAV_ITEMS.find((entry) => entry.id === id)
      if (item) void navigate({ to: item.to })
    },
    [navigate],
  )

  const handleToggleNav = useCallback((id: string) => {
    setExpandedNavIds((previous) =>
      previous.includes(id)
        ? previous.filter((entry) => entry !== id)
        : [...previous, id],
    )
  }, [])

  const handleSwitchWorkspace = useCallback(
    (nextWorkspace: NonNullable<typeof workspace>) => {
      if (nextWorkspace.id === workspace?.id) return
      // Navigate first: a mounted entity route must never re-render against
      // the new workspace with foreign ids (doomed detail queries).
      const leaf = router.state.matches.at(-1)
      void Result.tryPromise(async () => {
        await navigate({
          href: leaf ? workspaceSwitchTarget(leaf.fullPath, pathname) : '/home',
        })
        await switchWorkspace(nextWorkspace)
      }).then((result) =>
        result.tapBoth({
          ok: () => {
            queryClient.invalidateQueries()
            void router.invalidate()
            toast.success(`Switched to ${nextWorkspace.name}`)
          },
          err: (error) => {
            toast.error(
              error instanceof Error
                ? error.message
                : 'Failed to switch workspace',
            )
          },
        }),
      )
    },
    [navigate, pathname, queryClient, router, switchWorkspace, workspace?.id],
  )

  const handleLogout = useCallback(async () => {
    const result = await Result.tryPromise(() => logout())
    if (Result.isError(result)) {
      toast.error(
        result.error instanceof Error
          ? result.error.message
          : 'Failed to sign out',
      )
      return
    }
    queryClient.clear()
    router.clearCache()
    clearWorkspace()
    toast.success('Signed out')
    void navigate({ to: '/login', search: { redirect: undefined } })
  }, [clearWorkspace, logout, queryClient, navigate, router])

  const hasSession = Boolean(user)
  const activeWorkspaceId = workspace?.id ?? null
  // Store hydration lands in a microtask after the first client frame; show a
  // neutral skeleton rather than the setup prompt while it resolves.
  const isRestoringWorkspace = !hasSession && !activeWorkspaceId

  // No fill on the shell root: the body already paints the page ground, and a
  // fill here would hide the root GardenBackdrop foliage on every app screen.
  return (
    <div className="flex h-svh">
      {activeWorkspaceId ? (
        <>
          <WorkspaceWarmCaches wsId={activeWorkspaceId} />
          <ChatRuntimeProvider>
            <div
              className={
                isMobile
                  ? cn(
                      'fixed inset-y-0 left-0 z-40 shadow-lg transition-transform duration-150',
                      mobileNavOpen ? 'translate-x-0' : '-translate-x-full',
                    )
                  : 'contents'
              }
              inert={isMobile && !mobileNavOpen ? true : undefined}
            >
              <AppSidebar
                header={
                  <WorkspaceMenu
                    collapsed={sidebarCollapsed}
                    onInviteMembers={openInviteMembers}
                    onOpenSettings={() => {
                      setMobileNavOpen(false)
                      void navigate({ to: '/settings/general' })
                    }}
                    onOpenMembers={openMembersSettings}
                  />
                }
                items={navItems}
                activeId={activeNavId}
                activeChildId={activeTeamChildId}
                expandedIds={expandedNavIds}
                onToggleExpand={handleToggleNav}
                onSelect={handleSelectNav}
                collapsed={sidebarCollapsed}
                userCard={
                  <UserCard
                    user={{
                      id: user?.id ?? '',
                      name: user?.name ?? 'Account',
                      email: user?.email ?? 'Signed out',
                      avatar: user?.avatar_url ?? null,
                    }}
                    role={currentMemberRole}
                    workspaces={workspaceListQuery.data ?? []}
                    currentWorkspaceId={workspace?.id ?? null}
                    collapsed={sidebarCollapsed}
                    onAccount={() => {
                      setMobileNavOpen(false)
                      void navigate({ to: '/settings' })
                    }}
                    onInviteMembers={openInviteMembers}
                    onLogout={() => void handleLogout()}
                    onSwitchWorkspace={handleSwitchWorkspace}
                    onCreateWorkspace={() => setCreateWorkspaceOpen(true)}
                    onRefreshWorkspaces={() =>
                      void workspaceListQuery.refetch()
                    }
                  />
                }
              />
            </div>
            {isMobile && mobileNavOpen ? (
              <button
                type="button"
                aria-label="Close navigation"
                className="fixed inset-0 z-30 bg-black/40"
                onClick={() => setMobileNavOpen(false)}
              />
            ) : null}
            <div className="flex min-w-0 flex-1 flex-col">
              <AppTopBar
                onToggleSidebar={() =>
                  isMobile
                    ? setMobileNavOpen((value) => !value)
                    : setCollapsed((value) => !value)
                }
                onPrevious={() => stepTab(-1)}
                onNext={() => stepTab(1)}
                canGoPrevious={tabStep.current > 0}
                canGoNext={tabStep.current < tabStep.count - 1}
                showTabArrows={tabbedNav !== null}
                tabs={
                  tabbedNav === 'chats' ? (
                    <ChatTabsStrip activeId={activeTabId} />
                  ) : tabbedNav === 'tasks' ? (
                    <TaskTabsStrip activeId={activeTabId} />
                  ) : null
                }
              />
              <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <Outlet key={workspaceId} />
              </main>
            </div>
            <SearchCommand />
            {/* The tour waits until onboarding closes so the two don't stack. */}
            {onboardingOpen ? null : <ProductTour />}
            {inviteOpen ? (
              <InviteMembersDialog
                workspaceId={inviteOpening.workspaceId}
                onClose={() =>
                  setInviteOpening((current) =>
                    current === inviteOpening ? null : current,
                  )
                }
              />
            ) : null}
          </ChatRuntimeProvider>
        </>
      ) : (
        <main className="flex min-h-0 flex-1 flex-col">
          {isRestoringWorkspace ? (
            <WorkspaceLoadingSkeleton />
          ) : (
            <WorkspaceSetupState
              onCreate={() => setCreateWorkspaceOpen(true)}
            />
          )}
        </main>
      )}
      {createWorkspaceOpen ? (
        <CreateWorkspaceModal onClose={() => setCreateWorkspaceOpen(false)} />
      ) : null}
      <OnboardingIntro />
    </div>
  )
}
