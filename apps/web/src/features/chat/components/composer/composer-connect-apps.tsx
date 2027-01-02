import { useCallback, useState, type ReactElement } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useWorkspaceId } from '@garden/app-state/hooks'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@garden/ui/components/ui/popover'
import { Spinner } from '@garden/ui/components/ui/spinner'
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@garden/ui/components/ui/drawer'
import { useIsMobile } from '@garden/ui/hooks/use-mobile'
import { cn } from '@garden/ui/lib/utils'
import {
  ProviderIcon,
  ProviderLogoBitmap,
} from '@/features/connections/components/provider-icon'
import {
  useFeaturedAppConnect,
  type UnconnectedApp,
} from '@/features/connections/use-featured-app-connect'

const TRAY_ICON_LIMIT = 4

/**
 * Tray under the chat composer pill: "Connect your apps" plus the icons of
 * featured integrations that are not connected yet. Clicking opens a popover
 * that connects an app without leaving chat. It renders nothing once every
 * featured app is connected, or until both lists are in the query cache.
 *
 * Connecting is shared with workspace setup (`useFeaturedAppConnect`).
 * Anything that needs more than one click (credentials, a half-finished setup)
 * hands off to the Connections page drawer through `?connector_id=`.
 */
export function ComposerConnectApps(): ReactElement | null {
  const wsId = useWorkspaceId()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const isMobile = useIsMobile()

  const finishOnConnectionsPage = (slug: string) => {
    setOpen(false)
    void navigate({ to: '/connectors', search: { connector_id: slug } })
  }

  const {
    unconnected: apps,
    connect,
    busyProviderId,
    endOAuthAttempt,
  } = useFeaturedAppConnect({
    workspaceId: wsId,
    onNeedsSetup: finishOnConnectionsPage,
  })

  // Unmounting ends the attempt too, so a reply to a popup started elsewhere
  // (the Connections page uses the same message) is not handled here.
  const trayRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node === null) return
      return endOAuthAttempt
    },
    [endOAuthAttempt],
  )

  if (apps.length === 0) return null

  const triggerClassName =
    'flex items-center gap-3 rounded-md px-1.5 py-1 text-sm text-text-secondary transition-colors hover:text-text-default'
  const triggerContent = (
    <>
      Connect your apps
      <span className="flex items-center gap-1.5" aria-hidden="true">
        {apps.slice(0, TRAY_ICON_LIMIT).map((app) => (
          <ProviderIcon
            key={app.entry.providerId}
            icon={app.entry.icon}
            className="size-4 object-contain"
          />
        ))}
      </span>
    </>
  )
  const list = (
    <AppList
      apps={apps}
      comfortable={isMobile}
      busyProviderId={busyProviderId}
      onConnect={connect}
      onBrowseAll={() => {
        setOpen(false)
        void navigate({ to: '/connectors' })
      }}
    />
  )

  /*
    The tray is the pill extended downward, the mirror of the queued-message
    slab above it: `-mt-8` slides it up behind the pill far enough that its
    square top corners never show, and `pt-10` pushes the row back below the
    pill's edge. It shares the pill's horizontal margins so their sides line
    up, and depends on the pill's `z-10` to paint above it.

    Phones get a bottom sheet instead of the popover: a popover anchored to
    the tray covers the composer and leaves too little room for the list.
  */
  return (
    <div
      ref={trayRef}
      data-tour="chat-connect-apps"
      className="mx-3 -mt-8 flex justify-end rounded-b-2xl bg-background-main-secondary px-4 pt-10 pb-2.5 md:mx-10 lg:mx-3"
    >
      {isMobile ? (
        <Drawer open={open} onOpenChange={setOpen} showSwipeHandle>
          <DrawerTrigger
            render={<button type="button" className={triggerClassName} />}
          >
            {triggerContent}
          </DrawerTrigger>
          <DrawerContent className="max-h-[70dvh] pb-[env(safe-area-inset-bottom)]">
            <DrawerTitle className="px-5 pt-2 pb-1 text-base font-medium text-text-default">
              Connect your apps
            </DrawerTitle>
            {list}
          </DrawerContent>
        </Drawer>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={<button type="button" className={triggerClassName} />}
          >
            {triggerContent}
          </PopoverTrigger>
          {/*
            Capped by Base UI's `--available-height` so it never runs off a
            short viewport; the list scrolls inside while the footer stays put.
          */}
          <PopoverContent
            side="top"
            align="end"
            className="max-h-[min(22rem,var(--available-height))] w-72 gap-0 overflow-hidden p-0"
          >
            {list}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

function AppList(props: {
  apps: UnconnectedApp[]
  /** Taller rows and padding for touch, used in the phone sheet. */
  comfortable: boolean
  busyProviderId: string | null
  onConnect: (app: UnconnectedApp) => void
  onBrowseAll: () => void
}): ReactElement {
  const { apps, comfortable, busyProviderId, onConnect, onBrowseAll } = props
  return (
    <>
      <p
        className={cn(
          'shrink-0 text-xs text-text-secondary',
          comfortable ? 'px-5 pb-2' : 'px-3 pt-2.5 pb-1',
        )}
      >
        Give your agents access to your tools
      </p>
      <ul
        aria-label="Apps to connect"
        className={cn(
          // No `transform-gpu` / `will-change` here: inside the sheet's
          // `will-change-transform` popup, an extra layer made Chrome paint
          // the whole list blank mid-scroll.
          'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain',
          comfortable ? 'px-2' : 'px-1',
        )}
      >
        {apps.map((app) => {
          const busy = busyProviderId === app.entry.providerId
          return (
            <li key={app.entry.providerId}>
              <button
                type="button"
                disabled={busyProviderId !== null}
                aria-label={`${app.pending ? 'Finish setting up' : 'Connect'} ${app.entry.name}`}
                onClick={() => onConnect(app)}
                className={cn(
                  'group/app flex w-full items-center rounded-md text-left transition-colors hover:bg-background-main-secondary focus-visible:bg-background-main-secondary focus-visible:outline-none disabled:opacity-60',
                  comfortable ? 'gap-3 px-3 py-3' : 'gap-2 px-2 py-1.5',
                )}
              >
                <ProviderLogoBitmap
                  icon={app.entry.icon}
                  size={comfortable ? 20 : 16}
                  className="shrink-0"
                />
                <span className="min-w-0 flex-1 truncate text-sm text-text-default">
                  {app.entry.name}
                </span>
                {busy ? (
                  <Spinner className="size-3 text-text-secondary" />
                ) : (
                  <span className="shrink-0 text-xs text-text-secondary group-hover/app:text-text-default">
                    {app.pending ? 'Finish setup' : 'Connect'}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      <div
        className={cn(
          'shrink-0 border-t border-border-default',
          comfortable ? 'px-2 py-2' : 'p-1',
        )}
      >
        <button
          type="button"
          onClick={onBrowseAll}
          className={cn(
            'w-full rounded-md text-left text-xs text-text-secondary transition-colors hover:bg-background-main-secondary hover:text-text-default',
            comfortable ? 'px-3 py-3' : 'px-2 py-1.5',
          )}
        >
          Browse all apps
        </button>
      </div>
    </>
  )
}
