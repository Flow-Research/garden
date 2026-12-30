import { useState } from 'react'
import type { ReactNode } from 'react'
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import { MailQuestion } from 'lucide-react'
import { Result, TaggedError } from 'better-result'
import { toast } from 'sonner'
import { z } from 'zod'
import { Badge } from '@garden/ui/components/ui/badge'
import { Button } from '@garden/ui/components/ui/button'
import { authClient } from '@/lib/auth/client'
import { invitationUnavailableMessages } from '@/lib/invitation-flow'
import { acceptInvitationForCurrentUser } from '@/lib/server/invitations'

class ConfirmationLinkError extends TaggedError('ConfirmationLinkError')<{
  message: string
}>() {}

/**
 * Sends a fresh confirmation link for the signed-in address. Better Auth
 * rejects a mismatched or already-verified session with its own code, so the
 * server stays the authority; this only normalizes the transport and response
 * error into one result. Source: better-auth 1.7.16 `sendVerificationEmail`
 * route.
 */
async function requestConfirmationLink(args: {
  email: string
  invitationId: string
}) {
  const response = await Result.tryPromise({
    try: () =>
      authClient.sendVerificationEmail({
        email: args.email,
        callbackURL: `/invitations/${args.invitationId}`,
      }),
    catch: (cause) =>
      new ConfirmationLinkError({
        message:
          cause instanceof Error
            ? cause.message
            : 'Could not send a confirmation link.',
      }),
  })

  return response.andThen((value) =>
    value.error
      ? Result.err(
          new ConfirmationLinkError({
            message:
              value.error.message || 'Could not send a confirmation link.',
          }),
        )
      : Result.ok(undefined),
  )
}

export const Route = createFileRoute('/_authenticated/invitations/$id')({
  loader: async ({ params }) => {
    // Guard malformed ids here so the page renders the unavailable state
    // instead of surfacing a server-fn validation throw.
    if (!z.string().uuid().safeParse(params.id).success) {
      return {
        status: 'unavailable' as const,
        reason: 'malformed' as const,
        message: invitationUnavailableMessages.malformed,
      }
    }

    const result = await acceptInvitationForCurrentUser({
      data: { invitationId: params.id },
    })

    if (result.status === 'accepted') {
      throw redirect({
        to: '/home',
        search: {
          workspace_id: result.workspaceId,
        },
      })
    }

    return result
  },
  component: InvitationRoute,
})

/**
 * Shows only exception states for invitation links. The normal email-link path
 * auto-accepts in the route loader and redirects to the workspace, so users do
 * not see a second consent screen or a "go to workspace" interstitial. This
 * page remains for safety cases like account/email mismatch, an unconfirmed
 * address, or used invites.
 */
function InvitationRoute() {
  const result = Route.useLoaderData()
  const { id: invitationId } = Route.useParams()
  const navigate = useNavigate()

  if (result.status === 'email_mismatch') {
    return (
      <InvitationShell
        eyebrow="Wrong account"
        title="This invite is for a different email"
        description={
          result.organizationName
            ? `${result.organizationName} invited ${result.invitationEmail}, but you are signed in as ${result.sessionEmail}. Sign out and create or use the invited account to join.`
            : `This invite is for ${result.invitationEmail}, but you are signed in as ${result.sessionEmail}. Sign out and create or use the invited account to join.`
        }
      >
        <div className="mt-8 flex flex-wrap items-center gap-3">
          <SignOutAndContinueButton invitationId={invitationId} />
          <Button
            variant="outline"
            onClick={() =>
              void navigate({
                to: '/home',
                search: {},
              })
            }
          >
            Back to workspace
          </Button>
        </div>
      </InvitationShell>
    )
  }

  if (result.status === 'unavailable' && result.reason === 'email_unverified') {
    return (
      <InvitationShell
        eyebrow="Confirm your email"
        title="Confirm your address to join"
        description={result.message}
      >
        <div className="mt-8 flex flex-wrap items-center gap-3">
          <ResendVerificationButton invitationId={invitationId} />
          <Button
            variant="outline"
            onClick={() =>
              void navigate({
                to: '/home',
                search: {},
              })
            }
          >
            Back to workspace
          </Button>
        </div>
      </InvitationShell>
    )
  }

  return (
    <InvitationShell
      eyebrow="Invitation unavailable"
      title="We could not open this invite"
      description={result.message}
    >
      <Button
        className="mt-8"
        onClick={() =>
          void navigate({
            to: '/home',
            search: {},
          })
        }
      >
        Back to workspace
      </Button>
    </InvitationShell>
  )
}

/**
 * Re-sends the confirmation link for the signed-in address. Better Auth
 * rejects a mismatched or already-verified session with its own code, so the
 * server stays the authority; this button only surfaces the result. A failed
 * send (missing Resend key, provider rejection) is reported rather than
 * silently swallowed because the person cannot join until the address is
 * confirmed.
 */
function ResendVerificationButton({ invitationId }: { invitationId: string }) {
  const [pending, setPending] = useState(false)
  const [sent, setSent] = useState(false)

  return (
    <Button
      disabled={pending || sent}
      onClick={async () => {
        setPending(true)
        const sessionResult = await Result.tryPromise({
          try: () => authClient.getSession(),
          catch: (cause) => cause,
        })
        const email =
          sessionResult.isOk() && !sessionResult.value.error
            ? sessionResult.value.data?.user.email
            : undefined
        if (!email) {
          setPending(false)
          toast.error('Sign in again to send a confirmation link.')
          return
        }

        const sendResult = await requestConfirmationLink({
          email,
          invitationId,
        })

        await sendResult.match({
          ok: () => {
            setSent(true)
            setPending(false)
            toast.success('Confirmation link sent. Check your inbox.')
          },
          err: (error) => {
            setPending(false)
            toast.error(error.message)
          },
        })
      }}
    >
      {pending ? 'Sending...' : sent ? 'Link sent' : 'Send confirmation link'}
    </Button>
  )
}

/**
 * One-click escape for the wrong-account state: signs the current session out
 * and bounces to sign-in with the invite link preserved, so the user lands
 * back in the locked invitation flow instead of a bare auth page. Deliberately
 * bypasses the app-state auth store �?" its global onLogout callback hard-
 * navigates to bare `/login` (web-providers.tsx), which would drop the invite
 * redirect �?" and `@/lib/api/auth`, whose transport module chain hangs this
 * route's SSR.
 */
function SignOutAndContinueButton({ invitationId }: { invitationId: string }) {
  const navigate = useNavigate()
  const [pending, setPending] = useState(false)

  return (
    <Button
      disabled={pending}
      onClick={async () => {
        setPending(true)
        const requestResult = await Result.tryPromise({
          try: () => authClient.signOut(),
          catch: (cause) => cause,
        })
        const signOutResult = requestResult.andThen((response) =>
          response.error ? Result.err(response.error) : Result.ok(undefined),
        )

        await signOutResult.match({
          ok: () =>
            navigate({
              to: '/login',
              search: {
                redirect: `/invitations/${invitationId}`,
                verified: undefined,
              },
            }),
          err: async () => {
            setPending(false)
            toast.error('Could not sign out. Please try again.')
          },
        })
      }}
    >
      {pending ? 'Signing out...' : 'Sign out and continue'}
    </Button>
  )
}

function InvitationShell({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow: string
  title: string
  description?: string
  children?: ReactNode
}) {
  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top_left,var(--muted)_0,transparent_32rem)] px-6 py-12 text-foreground">
      <section className="mx-auto flex min-h-[calc(100vh-6rem)] w-full max-w-3xl flex-col justify-center border-l pl-8 sm:pl-12">
        <Badge variant="outline" className="mb-6 w-fit gap-1.5 rounded-full">
          <MailQuestion className="size-3.5" />
          {eyebrow}
        </Badge>
        <h1 className="max-w-2xl text-4xl font-semibold tracking-[-0.05em] text-balance sm:text-6xl">
          {title}
        </h1>
        {description && (
          <p className="mt-6 max-w-xl text-base leading-7 text-muted-foreground">
            {description}
          </p>
        )}
        {children}
      </section>
    </main>
  )
}
