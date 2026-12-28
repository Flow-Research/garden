import { useRef, type ReactNode } from 'react'
import {
  Outlet,
  createFileRoute,
  redirect,
  type ErrorComponentProps,
} from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import type { User } from '@garden/core/types'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { Button } from '@garden/ui/components/ui/button'
import { workspaceKeys } from '@/lib/workspace/queries'
import { sanitizeRedirectTarget } from '@/lib/redirect'
import { getAuthBootstrap } from '@/lib/server/auth-bootstrap'
import { synchronizePostHogContext } from '@/lib/posthog-browser'
import { initRealtime } from '@/lib/realtime/realtime-manager'

function scheduleClientStoreHydration(callback: () => void) {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(callback)
    return
  }
  void Promise.resolve().then(callback)
}

export const Route = createFileRoute('/_authenticated')({
  // Session and workspace bootstrap is the auth boundary, not page data. Keep
  // it cached while moving between authenticated surfaces; explicit auth and
  // workspace changes invalidate the route when the value must change.
  staleTime: Number.POSITIVE_INFINITY,
  preloadStaleTime: Number.POSITIVE_INFINITY,
  // Keep the active auth boundary warm, but discard inactive workspace variants.
  // Reusing the old no-workspace_id snapshot after create/invite otherwise
  // restored the previous selection when an ordinary navigation cleared search.
  gcTime: 0,
  preloadGcTime: 0,
  // Invite/create destinations must reload this snapshot even when the parent
  // stayed mounted. TanStack's loaderDeps changes bypass staleTime: Infinity.
  validateSearch: (search) => {
    const destination: { workspace_id?: string } = {}
    if (typeof search.workspace_id === 'string') {
      destination.workspace_id = search.workspace_id
    }
    return destination
  },
  loaderDeps: ({ search }) => ({ workspaceId: search.workspace_id }),
  loader: async ({ location, context, deps }) => {
    const bootstrap = await getAuthBootstrap(deps.workspaceId)
    if (!bootstrap) {
      throw redirect({
        to: '/login',
        search: {
          redirect: sanitizeRedirectTarget(location.href, '/home'),
          verified: undefined,
        },
      })
    }
    // A fresh loader response owns membership updates. Cached loader remounts
    // must not overwrite newer query data written by workspace mutations.
    context.queryClient.setQueryData(workspaceKeys.list(), bootstrap.workspaces)
    return bootstrap
  },
  component: AuthenticatedLayout,
  errorComponent: AuthenticatedRouteError,
})

/**
 * Replaces authenticated route failures with a local recovery panel. The root
 * PostHog boundary is still useful for capture, but relying on it made route
 * render failures look like a full-app 500. Keeping the fallback at the auth
 * boundary preserves the document and leaves users a retry path. References:
 * TanStack Router `errorComponent` and the observed create-issue workspace
 * provider failure.
 */
function AuthenticatedRouteError({ error, reset }: ErrorComponentProps) {
  return (
    <main className="grid h-svh place-items-center bg-background px-6 text-foreground">
      <section className="max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-sm">
        <p className="text-xs font-medium uppercase tracking-[0.3em] text-muted-foreground">
          Workspace paused
        </p>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">
          This view hit a local error
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          Garden could not load your workspace. Retry, or refresh if the session
          changed underneath it.
        </p>
        {import.meta.env.DEV ? (
          <p className="mt-3 rounded-lg bg-muted px-3 py-2 text-left text-xs text-muted-foreground">
            {error instanceof Error ? error.message : 'Unknown error'}
          </p>
        ) : null}
        <Button type="button" className="mt-5" onClick={reset}>
          Retry
        </Button>
      </section>
    </main>
  )
}

/**
 * Owns the global authenticated workspace context. Garden previously mounted
 * `WorkspaceIdProvider` inside individual route shells, so shared workspace
 * actions could render outside the provider and crash when they called
 * workspace-scoped hooks. Keeping one boundary here makes workspace-scoped
 * UI available to every authenticated route while the singleton workspace
 * store remains the active-org bridge from Better Auth.
 */
function AuthenticatedWorkspaceContext({ children }: { children: ReactNode }) {
  const activeWorkspaceId = useWorkspaceStore(
    (state) => state.workspace?.id ?? null,
  )

  return activeWorkspaceId ? (
    <WorkspaceIdProvider wsId={activeWorkspaceId}>
      {children}
    </WorkspaceIdProvider>
  ) : (
    children
  )
}

function PostHogIdentitySync({ user }: { user: User }) {
  const workspace = useWorkspaceStore((state) => state.workspace)
  const synchronizedKey = useRef('')

  if (typeof window !== 'undefined') {
    const nextKey = `${user.id}:${user.updated_at}:${workspace?.id ?? ''}:${workspace?.updated_at ?? ''}`
    if (synchronizedKey.current !== nextKey) {
      synchronizedKey.current = nextKey
      scheduleClientStoreHydration(() => {
        synchronizePostHogContext(user, workspace)
      })
    }
  }

  return null
}

function AuthenticatedLayout() {
  const { preferredWorkspaceId, user, workspaces } = Route.useLoaderData()
  const qc = useQueryClient()
  const hydratedKey = useRef('')

  // Hydrate singleton stores after the render that consumes loader data.
  // Updating them during render trips React's setState-in-render guard.
  if (typeof window !== 'undefined') {
    initRealtime(qc)
    const nextKey = `${user.id}:${preferredWorkspaceId ?? ''}:${workspaces.map((workspace) => `${workspace.id}:${workspace.updated_at}`).join(',')}`
    if (hydratedKey.current !== nextKey) {
      const wasHydrated = hydratedKey.current !== ''
      hydratedKey.current = nextKey
      scheduleClientStoreHydration(() => {
        // SSR loader data seeds the client once; later fresh loaders update
        // the cache themselves, preserving writes made since the snapshot.
        if (qc.getQueryData(workspaceKeys.list()) === undefined) {
          qc.setQueryData(workspaceKeys.list(), workspaces)
        }
        if (wasHydrated || !useAuthStore.getState().user) {
          useAuthStore.setState({ user })
        }
        const currentWorkspace = useWorkspaceStore.getState().workspace
        // Only a new snapshot on the mounted boundary changes an existing
        // selection. Cached remounts preserve user actions, and intent preloads
        // cannot activate a workspace before navigation commits.
        if (
          !currentWorkspace ||
          (wasHydrated &&
            preferredWorkspaceId &&
            currentWorkspace.id !== preferredWorkspaceId)
        ) {
          useWorkspaceStore
            .getState()
            .hydrateWorkspace(workspaces, preferredWorkspaceId)
        }
      })
    }
  }

  return (
    <>
      <PostHogIdentitySync user={user} />
      <AuthenticatedWorkspaceContext>
        <Outlet />
      </AuthenticatedWorkspaceContext>
    </>
  )
}
