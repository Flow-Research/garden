import { useCallback, useRef, useState, type ReactNode } from 'react'
import { Select } from '@base-ui/react/select'
import { Result } from 'better-result'
import { CheckIcon } from 'lucide-react'
import { toast } from 'sonner'
import { useQueryClient } from '@tanstack/react-query'
import { useAuthStore } from '@garden/app-state/auth'
import { useWorkspaceStore } from '@garden/app-state/workspace'
import { Spinner } from '@garden/ui/components/ui/spinner'
import { cn } from '@garden/ui/lib/utils'
import { api } from '@/lib/api'
import { useCreateWorkspace } from '@/lib/workspace/mutations'
import { workspaceKeys } from '@/lib/workspace/queries'
import { MAX_TEAMMATES } from '@/lib/workspace-seats'
import { ProviderLogoBitmap } from '@/features/connections/components/provider-icon'
import { useFeaturedAppConnect } from '@/features/connections/use-featured-app-connect'
import { useImmersiveMode } from '@/features/platform'
import {
  WORKSPACE_SLUG_CONFLICT_ERROR,
  WORKSPACE_SLUG_FORMAT_ERROR,
  WORKSPACE_SLUG_REGEX,
  isWorkspaceSlugConflict,
  nameToWorkspaceSlug,
} from '@/features/workspace/slug'
import {
  BuildingOfficeIcon,
  CaretDownIcon,
  ImageIcon,
  PlusIcon,
  UploadSimpleIcon,
  UserCircleCheckIcon,
  UserCircleIcon,
  UsersIcon,
  type OnboardingIcon,
} from './onboarding-icons'
import { useOnboardingIntroStore } from './onboarding-intro-store'
import {
  FIELD_INPUT,
  GoBackButton,
  LegalNotice,
  OnboardingField,
  OnboardingPage,
  OutlineButton,
  PrimaryButton,
  SetupCard,
  SetupStepCount,
  SubtleButton,
} from './onboarding-ui'
import {
  useWorkspaceSetupStore,
  type SetupMode,
  type SetupStep,
} from './workspace-setup-store'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_LOGO_BYTES = 10 * 1024 * 1024

type InviteRole = 'admin' | 'member'

const ROLE_OPTIONS: ReadonlyArray<{
  value: InviteRole
  label: string
  description: string
  icon: OnboardingIcon
}> = [
  {
    value: 'admin',
    label: 'Admin',
    description: 'Full platform access',
    icon: UserCircleCheckIcon,
  },
  {
    value: 'member',
    label: 'Team member',
    description: 'Limited platform access',
    icon: UsersIcon,
  },
]

/**
 * Mounts the workspace setup flow (Penpot "Onboarding" page) over the app
 * shell. It shows while a run is under way, and always while the account has
 * no workspace yet, since there is nothing else to show then.
 */
export function WorkspaceSetupHost({
  hasWorkspace,
  restoring,
}: {
  hasWorkspace: boolean
  restoring: boolean
}) {
  const open = useWorkspaceSetupStore((state) => state.open)
  if (!open && (hasWorkspace || restoring)) return null
  return <WorkspaceSetupFlow hasWorkspace={hasWorkspace} />
}

/**
 * Full-screen setup run: how to start (personal or enterprise), create the
 * workspace, connect apps, then (enterprise only) the admin and the team
 * invites. It ends by opening the onboarding intro.
 */
function WorkspaceSetupFlow({ hasWorkspace }: { hasWorkspace: boolean }) {
  // Full-screen, so it covers the desktop titlebar: hide the macOS traffic
  // lights so they don't take clicks from "Go back". No-op elsewhere.
  useImmersiveMode()
  const step = useWorkspaceSetupStore((state) => state.step)
  const mode = useWorkspaceSetupStore((state) => state.mode)
  const goTo = useWorkspaceSetupStore((state) => state.goTo)
  const close = useWorkspaceSetupStore((state) => state.close)
  const enterprise = mode === 'enterprise'

  const finish = () => {
    close()
    useOnboardingIntroStore.getState().start()
  }
  const afterConnect = () => (enterprise ? goTo('admin') : finish())

  // No way back past the created workspace, and no way out of the first run.
  const back: Partial<Record<SetupStep, () => void>> = {
    start: hasWorkspace ? close : undefined,
    create: () => goTo('start'),
    admin: () => goTo('connect'),
    invite: () => goTo('admin'),
  }
  const skip: Partial<Record<SetupStep, () => void>> = {
    connect: afterConnect,
    admin: () => goTo('invite'),
    invite: finish,
  }
  const onBack = back[step]
  const onSkip = skip[step]

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto">
      <OnboardingPage className="flex flex-col px-6 pt-10 pb-14 lg:px-10">
        <div className="flex min-h-10 items-start justify-between">
          {onBack ? <GoBackButton onClick={onBack} /> : <span />}
          {onSkip ? <SubtleButton onClick={onSkip}>Skip</SubtleButton> : null}
        </div>
        <main className="flex flex-1 items-center justify-center py-10">
          {step === 'start' ? (
            <StartScreen />
          ) : step === 'create' ? (
            <CreateScreen enterprise={enterprise} />
          ) : step === 'connect' ? (
            <ConnectScreen onContinue={afterConnect} />
          ) : step === 'admin' ? (
            <AdminScreen onContinue={() => goTo('invite')} />
          ) : (
            <InviteScreen onContinue={finish} />
          )}
        </main>
        <LegalNotice />
      </OnboardingPage>
    </div>
  )
}

/** Screen heading: heading-medium title over a body-main line. */
function ScreenHeader({
  title,
  subtitle,
}: {
  title: string
  subtitle: string
}) {
  return (
    <div className="flex flex-col gap-(--space-2)">
      <h1 className="heading-medium text-text-default">{title}</h1>
      <p className="body-main text-text-secondary">{subtitle}</p>
    </div>
  )
}

function Screen({
  width,
  title,
  subtitle,
  children,
}: {
  width: number
  title: string
  subtitle: string
  children: ReactNode
}) {
  return (
    <div
      className="flex w-full flex-col gap-(--space-9)"
      style={{ maxWidth: width }}
    >
      <ScreenHeader title={title} subtitle={subtitle} />
      {children}
    </div>
  )
}

function StartScreen() {
  const chooseMode = useWorkspaceSetupStore((state) => state.chooseMode)
  const [selected, setSelected] = useState<SetupMode | null>(null)
  const options: Array<{
    value: SetupMode
    label: string
    icon: OnboardingIcon
  }> = [
    { value: 'personal', label: 'Personal', icon: UserCircleIcon },
    { value: 'enterprise', label: 'Enterprise', icon: BuildingOfficeIcon },
  ]
  return (
    <Screen
      width={599}
      title="How do you want to start?"
      subtitle="Select how you intend beginning"
    >
      <SetupCard>
        <div
          role="radiogroup"
          aria-label="How do you want to start?"
          className="flex flex-col gap-(--space-4)"
        >
          {options.map((option) => {
            const checked = selected === option.value
            const Icon = option.icon
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={checked}
                onClick={() => setSelected(option.value)}
                className={cn(
                  'flex h-24 cursor-pointer items-center justify-between gap-(--space-4) rounded-lg border bg-(--ob-field) px-(--space-6) py-(--space-4) text-left outline-none transition-colors focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30',
                  checked ? 'border-(--ob-brand)' : 'border-transparent',
                )}
              >
                <span className="flex items-center gap-(--space-4)">
                  <Icon className="size-16 text-icon-default" />
                  <span className="body-large text-text-default">
                    {option.label}
                  </span>
                </span>
                <CheckBox checked={checked} />
              </button>
            )
          })}
        </div>
        {selected ? (
          <PrimaryButton onClick={() => chooseMode(selected)}>
            Continue
          </PrimaryButton>
        ) : null}
      </SetupCard>
    </Screen>
  )
}

/** Penpot CheckboxNoSelect / CheckboxSelect, display only. */
function CheckBox({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-[18px] shrink-0 items-center justify-center rounded-sm',
        checked
          ? 'bg-(--ob-brand) text-(--ob-on-brand)'
          : 'border border-border-default bg-(--ob-field)',
      )}
    >
      {checked ? <CheckIcon className="size-3.5" strokeWidth={3} /> : null}
    </span>
  )
}

function CreateScreen({ enterprise }: { enterprise: boolean }) {
  const workspaceCreated = useWorkspaceSetupStore(
    (state) => state.workspaceCreated,
  )
  const createWorkspace = useCreateWorkspace()
  const userName = useAuthStore((state) => state.user?.name ?? '')
  const firstName = userName.trim().split(/\s+/)[0] ?? ''
  const [name, setName] = useState(
    enterprise || !firstName ? '' : `${firstName}'s workspace`,
  )
  const [slug, setSlug] = useState(() => slugFor(name))
  const [slugTouched, setSlugTouched] = useState(false)
  const [slugError, setSlugError] = useState<string | null>(null)

  const slugFormatError =
    slug.trim().length > 0 && !WORKSPACE_SLUG_REGEX.test(slug)
      ? WORKSPACE_SLUG_FORMAT_ERROR
      : null
  const shownSlugError = slugError ?? slugFormatError
  const canSubmit =
    name.trim().length > 0 &&
    slug.trim().length > 0 &&
    !slugFormatError &&
    !createWorkspace.isPending

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setSlugError(null)
    // The mutation switches to the new workspace and lands on /home.
    const result = await Result.tryPromise(() =>
      createWorkspace.mutateAsync({ name: name.trim(), slug: slug.trim() }),
    )
    result.match({
      ok: (workspace) => workspaceCreated(workspace.id),
      err: (error) => {
        if (isWorkspaceSlugConflict(error)) {
          setSlugError(WORKSPACE_SLUG_CONFLICT_ERROR)
          return
        }
        toast.error(
          error instanceof Error ? error.message : 'Failed to create workspace',
        )
      },
    })
  }

  const label = enterprise ? 'Enterprise' : 'Workspace'
  return (
    <Screen
      width={530}
      title={enterprise ? 'Create your enterprise' : 'Create your workspace'}
      subtitle={
        enterprise
          ? 'Set up your organization identity and admin controls.'
          : 'Name the workspace where your chats, agents and files live.'
      }
    >
      <SetupCard>
        <form
          className="flex flex-col gap-(--space-8)"
          onSubmit={(event) => void submit(event)}
        >
          <div className="flex flex-col gap-(--space-4)">
            {enterprise ? (
              <div className="flex flex-col gap-(--space-6)">
                <SetupStepCount step={1} total={3} />
                <LogoPicker />
              </div>
            ) : null}
            <OnboardingField
              label={`${label} Name`}
              htmlFor="setup-name"
              required
            >
              <input
                id="setup-name"
                className={FIELD_INPUT}
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  if (!slugTouched) {
                    setSlug(slugFor(event.target.value))
                    setSlugError(null)
                  }
                }}
                placeholder={
                  enterprise
                    ? 'Enter the name of your enterprise e.g. ABC LLC'
                    : 'Enter the name of your workspace'
                }
                autoFocus
                required
              />
            </OnboardingField>
            <OnboardingField
              label={`${label} URL`}
              htmlFor="setup-url"
              required
            >
              <input
                id="setup-url"
                className={FIELD_INPUT}
                value={slug}
                onChange={(event) => {
                  setSlugTouched(true)
                  setSlugError(null)
                  setSlug(event.target.value)
                }}
                placeholder="e.g., abc-llc"
                aria-invalid={shownSlugError ? true : undefined}
                aria-describedby={
                  shownSlugError ? 'setup-url-error' : undefined
                }
                required
              />
              {shownSlugError ? (
                <p
                  id="setup-url-error"
                  className="mt-1 body-tiny text-text-danger-default"
                >
                  {shownSlugError}
                </p>
              ) : null}
            </OnboardingField>
          </div>
          <PrimaryButton type="submit" disabled={!canSubmit}>
            {createWorkspace.isPending ? <Spinner aria-hidden="true" /> : null}
            {createWorkspace.isPending ? 'Creating...' : 'Continue'}
          </PrimaryButton>
        </form>
      </SetupCard>
    </Screen>
  )
}

/** URL slug for a name; empty while the name is, so the placeholder shows. */
function slugFor(name: string) {
  return name.trim() ? nameToWorkspaceSlug(name) : ''
}

/**
 * Company logo with preview. Workspaces have no logo field in the API yet, so
 * the chosen file is only previewed here and is not uploaded.
 */
function LogoPicker() {
  const inputRef = useRef<HTMLInputElement>(null)
  const [logo, setLogo] = useState<File | null>(null)
  // Each mounted preview owns its URL, including when React remounts the image.
  const previewRef = useCallback(
    (image: HTMLImageElement | null) => {
      if (!image || !logo) return
      const url = URL.createObjectURL(logo)
      image.src = url
      return () => URL.revokeObjectURL(url)
    },
    [logo],
  )
  const choose = () => inputRef.current?.click()

  return (
    <div className="flex flex-col gap-(--space-3)">
      <p className="body-small text-text-default">Enterprise Logo</p>
      <div className="flex items-end gap-(--space-6)">
        <div className="flex size-24 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-(--ob-surface)">
          {logo ? (
            <img ref={previewRef} alt="" className="size-full object-contain" />
          ) : (
            <ImageIcon className="size-20 text-icon-tertiary" />
          )}
        </div>
        <div className="flex flex-col gap-(--space-1)">
          {logo ? (
            <div className="flex gap-(--space-2)">
              <OutlineButton
                className="px-(--space-3) shadow-1"
                onClick={() => setLogo(null)}
              >
                Remove logo
              </OutlineButton>
              <OutlineButton
                className="px-(--space-3) shadow-1"
                onClick={choose}
              >
                Change company logo
              </OutlineButton>
            </div>
          ) : (
            <>
              <OutlineButton
                className="self-start px-(--space-3) shadow-1"
                onClick={choose}
              >
                <UploadSimpleIcon className="size-[18px] text-icon-default" />
                Upload company logo
              </OutlineButton>
              <p className="body-tiny text-text-secondary">
                Image size must be less than 10 MB e.g. JPG, PNG, SVG.
              </p>
            </>
          )}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/svg+xml"
        className="hidden"
        aria-label="Company logo file"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file) return
          if (file.size > MAX_LOGO_BYTES) {
            toast.error('Image size must be less than 10 MB')
            return
          }
          setLogo(file)
        }}
      />
    </div>
  )
}

function ConnectScreen({ onContinue }: { onContinue: () => void }) {
  const createdId = useWorkspaceSetupStore((state) => state.workspaceId)
  const activeId = useWorkspaceStore((state) => state.workspace?.id ?? '')
  const { featured, loadFailed, connect, busyProviderId, endOAuthAttempt } =
    useFeaturedAppConnect({
      workspaceId: createdId ?? activeId,
      onNeedsSetup: () =>
        toast.info(
          'This app needs a few more details. Finish it from Connectors once you are in.',
        ),
    })
  // Stop listening for a popup reply once this screen is gone.
  const continueRef = useCallback(
    (node: HTMLButtonElement | null) => {
      if (!node) return
      return endOAuthAttempt
    },
    [endOAuthAttempt],
  )

  return (
    <Screen
      width={530}
      title="Connect your apps"
      subtitle="Add the tools your team already uses so your agents can work with them from day one."
    >
      <SetupCard>
        {featured === null ? (
          <div className="flex min-h-40 items-center justify-center">
            {loadFailed ? (
              <p className="body-small text-text-secondary">
                Apps could not be loaded. You can connect them later from
                Connectors.
              </p>
            ) : (
              <Spinner className="size-5 text-icon-secondary" />
            )}
          </div>
        ) : (
          <ul
            aria-label="Apps to connect"
            className="flex flex-col gap-(--space-2)"
          >
            {featured.map((app) => {
              const busy = busyProviderId === app.entry.providerId
              return (
                <li
                  key={app.entry.providerId}
                  className="flex h-14 items-center gap-(--space-3) rounded-lg bg-(--ob-field) px-(--space-4)"
                >
                  <ProviderLogoBitmap
                    icon={app.entry.icon}
                    size={24}
                    className="shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate body-main text-text-default">
                    {app.entry.name}
                  </span>
                  {app.connected ? (
                    <span className="flex items-center gap-(--space-1) body-small text-text-brand-secondary">
                      <CheckIcon className="size-4" />
                      Connected
                    </span>
                  ) : (
                    <OutlineButton
                      className="h-8 px-(--space-3)"
                      disabled={busyProviderId !== null}
                      aria-label={`${app.pending ? 'Finish setting up' : 'Connect'} ${app.entry.name}`}
                      onClick={() => connect(app)}
                    >
                      {busy ? <Spinner className="size-3" /> : null}
                      {app.pending ? 'Finish setup' : 'Connect'}
                    </OutlineButton>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        <PrimaryButton ref={continueRef} onClick={onContinue}>
          Continue
        </PrimaryButton>
      </SetupCard>
    </Screen>
  )
}

/** Field-styled role dropdown with the design's icon + description rows. */
function RoleSelect({
  id,
  value,
  onChange,
  placeholder,
}: {
  id: string
  value: InviteRole | null
  onChange: (role: InviteRole) => void
  placeholder: string
}) {
  return (
    <Select.Root
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next)
      }}
      items={Object.fromEntries(
        ROLE_OPTIONS.map((option) => [option.value, option.label]),
      )}
    >
      <Select.Trigger
        id={id}
        className={cn(
          FIELD_INPUT,
          'group flex cursor-pointer items-center justify-between gap-(--space-2) text-left data-placeholder:text-text-secondary',
        )}
      >
        <Select.Value placeholder={placeholder} className="truncate" />
        <CaretDownIcon className="size-4 shrink-0 text-icon-default transition-transform group-data-popup-open:rotate-180" />
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner
          sideOffset={4}
          alignItemWithTrigger={false}
          className="z-[60]"
        >
          <Select.Popup className="onboarding-theme w-(--anchor-width) overflow-hidden rounded-md border-[0.5px] border-border-default bg-(--ob-surface) px-(--space-4) py-(--space-2) shadow-5 outline-none">
            <Select.List>
              {ROLE_OPTIONS.map((option, index) => {
                const Icon = option.icon
                return (
                  <Select.Item
                    key={option.value}
                    value={option.value}
                    className={cn(
                      'flex cursor-pointer items-center gap-(--space-3) rounded-sm py-(--space-1) outline-none data-highlighted:bg-(--ob-field)',
                      index > 0 &&
                        'mt-(--space-2) border-t border-border-default pt-(--space-3)',
                    )}
                  >
                    <Icon className="size-6 shrink-0 text-icon-default" />
                    <span className="flex flex-col gap-(--space-1)">
                      <Select.ItemText className="body-small text-text-default">
                        {option.label}
                      </Select.ItemText>
                      <span className="body-small text-text-secondary">
                        {option.description}
                      </span>
                    </span>
                  </Select.Item>
                )
              })}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  )
}

/**
 * Invites the workspace's admin. Invitations carry an email and a role only,
 * so the contact name is asked for (as in the design) but not stored. Entering
 * your own email skips the invite: you are already the workspace owner.
 */
function AdminScreen({ onContinue }: { onContinue: () => void }) {
  const workspaceId = useSetupWorkspaceId()
  const ownEmail = useAuthStore((state) => state.user?.email ?? '')
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<InviteRole | null>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const emailValid = EMAIL_PATTERN.test(email.trim())
  const canSubmit =
    name.trim().length > 0 && emailValid && role !== null && !sending

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSubmit || !role) return
    const address = email.trim()
    if (address.toLowerCase() === ownEmail.toLowerCase()) {
      onContinue()
      return
    }
    setSending(true)
    setError(null)
    const result = await Result.tryPromise(() =>
      api.createMember(workspaceId, { email: address, role }),
    )
    setSending(false)
    result.match({
      ok: () => {
        void qc.invalidateQueries({
          queryKey: workspaceKeys.invitations(workspaceId),
        })
        toast.success(`Invitation sent to ${address}`)
        onContinue()
      },
      err: (cause) =>
        setError(
          cause instanceof Error ? cause.message : 'Failed to send invitation',
        ),
    })
  }

  return (
    <Screen
      width={530}
      title="Admin personnel"
      subtitle="Define who gets to be your admin"
    >
      <SetupCard>
        <form
          className="flex flex-col gap-(--space-8)"
          onSubmit={(event) => void submit(event)}
        >
          <div className="flex flex-col gap-(--space-4)">
            <SetupStepCount step={2} total={3} />
            <OnboardingField label="Contact Name" htmlFor="admin-name" required>
              <input
                id="admin-name"
                className={FIELD_INPUT}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Enter contact personnel's full name"
                autoComplete="off"
                autoFocus
                required
              />
            </OnboardingField>
            <OnboardingField
              label="Contact Email"
              htmlFor="admin-email"
              required
            >
              <input
                id="admin-email"
                type="email"
                className={FIELD_INPUT}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="e.g., you@company.com"
                autoComplete="off"
                required
              />
            </OnboardingField>
            <OnboardingField label="Role" htmlFor="admin-role" required>
              <RoleSelect
                id="admin-role"
                value={role}
                onChange={setRole}
                placeholder="Select contact personnel's role"
              />
            </OnboardingField>
            {error ? (
              <p role="alert" className="body-small text-text-danger-default">
                {error}
              </p>
            ) : null}
          </div>
          <PrimaryButton type="submit" disabled={!canSubmit}>
            {sending ? <Spinner aria-hidden="true" /> : null}
            Continue
          </PrimaryButton>
        </form>
      </SetupCard>
    </Screen>
  )
}

type InviteRow = {
  key: number
  email: string
  role: InviteRole | null
  error: string | null
}

const blankRow = (key: number): InviteRow => ({
  key,
  email: '',
  role: null,
  error: null,
})

/**
 * Team invites: one row per person. Filled rows are checked before anything is
 * sent; rows that fail stay with the server's message, the rest are cleared.
 * With nothing filled in, Continue just moves on.
 *
 * The design's "Copy invite link" is left out: Garden invitations are made per
 * email, so there is no shareable workspace link to copy.
 */
function InviteScreen({ onContinue }: { onContinue: () => void }) {
  const workspaceId = useSetupWorkspaceId()
  const qc = useQueryClient()
  const nextKey = useRef(2)
  const [rows, setRows] = useState<InviteRow[]>(() => [
    blankRow(0),
    blankRow(1),
  ])
  const [sending, setSending] = useState(false)

  const update = (key: number, patch: Partial<InviteRow>) =>
    setRows((current) =>
      current.map((row) =>
        row.key === key ? { ...row, ...patch, error: null } : row,
      ),
    )

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (sending) return
    const seen = new Set<string>()
    const checked = rows.map((row) => {
      const email = row.email.trim().toLowerCase()
      if (!email) return { ...row, error: null }
      if (!EMAIL_PATTERN.test(email))
        return { ...row, error: 'Enter a valid email address' }
      if (!row.role) return { ...row, error: 'Select a role' }
      if (seen.has(email)) return { ...row, error: 'Already in this list' }
      seen.add(email)
      return { ...row, error: null }
    })
    const filled = checked.filter((row) => row.email.trim())
    if (filled.length === 0) {
      onContinue()
      return
    }
    if (filled.some((row) => row.error)) {
      setRows(checked)
      return
    }

    setSending(true)
    // One at a time: the server checks free seats per invite, and parallel
    // requests could all pass that check before any of them is saved.
    const outcomes = []
    for (const row of filled) {
      const result = await Result.tryPromise({
        try: () =>
          api.createMember(workspaceId, {
            email: row.email.trim(),
            role: row.role ?? 'member',
          }),
        catch: (cause) =>
          cause instanceof Error ? cause.message : 'Failed to send invitation',
      })
      outcomes.push({ row, result })
    }
    setSending(false)
    const failed = outcomes.flatMap(({ row, result }) =>
      result.isErr() ? [{ ...row, error: result.error }] : [],
    )
    const sent = outcomes.length - failed.length
    if (sent > 0) {
      void qc.invalidateQueries({
        queryKey: workspaceKeys.invitations(workspaceId),
      })
      toast.success(sent === 1 ? 'Invitation sent' : `${sent} invitations sent`)
    }
    if (failed.length === 0) onContinue()
    else setRows(failed)
  }

  return (
    <Screen
      width={660}
      title="Invite team members"
      subtitle="Bring your team on board to collaborate on projects"
    >
      <SetupCard>
        <form
          className="flex flex-col gap-(--space-8)"
          onSubmit={(event) => void submit(event)}
        >
          <div className="flex flex-col gap-(--space-6)">
            <SetupStepCount step={3} total={3} />
            <div className="flex flex-col gap-(--space-1)">
              <div className="flex flex-col gap-(--space-0)">
                <p className="body-small text-text-default">Team Member</p>
                <div className="flex flex-col gap-(--space-3)">
                  {rows.map((row, index) => (
                    <div
                      key={row.key}
                      className="flex flex-col gap-(--space-1)"
                    >
                      <div className="flex gap-(--space-2)">
                        <input
                          type="email"
                          aria-label={`Team member ${index + 1} email`}
                          className={FIELD_INPUT}
                          value={row.email}
                          onChange={(event) =>
                            update(row.key, { email: event.target.value })
                          }
                          placeholder="Team member email"
                          autoComplete="off"
                          aria-invalid={row.error ? true : undefined}
                        />
                        <div className="w-full min-w-0">
                          <RoleSelect
                            id={`invite-role-${row.key}`}
                            value={row.role}
                            onChange={(role) => update(row.key, { role })}
                            placeholder="Select a role"
                          />
                        </div>
                      </div>
                      {row.error ? (
                        <p className="body-tiny text-text-danger-default">
                          {row.error}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
              {rows.length < MAX_TEAMMATES ? (
                <button
                  type="button"
                  onClick={() =>
                    setRows((current) => [
                      ...current,
                      blankRow(nextKey.current++),
                    ])
                  }
                  className="inline-flex h-10 cursor-pointer items-center gap-(--space-1) self-start rounded-md px-(--space-2) body-small text-text-secondary outline-none transition-colors hover:bg-(--ob-field) hover:text-text-default focus-visible:ring-3 focus-visible:ring-border-brand-secondary/30"
                >
                  <PlusIcon className="size-4" />
                  Add a team member
                </button>
              ) : (
                <p className="px-(--space-2) py-(--space-2) body-small text-text-secondary">
                  Up to {MAX_TEAMMATES} teammates per workspace
                </p>
              )}
            </div>
          </div>
          <PrimaryButton type="submit" disabled={sending}>
            {sending ? <Spinner aria-hidden="true" /> : null}
            Continue
          </PrimaryButton>
        </form>
      </SetupCard>
    </Screen>
  )
}

/** The workspace this run created, else the active one. */
function useSetupWorkspaceId() {
  const createdId = useWorkspaceSetupStore((state) => state.workspaceId)
  const activeId = useWorkspaceStore((state) => state.workspace?.id ?? '')
  return createdId ?? activeId
}
