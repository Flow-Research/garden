import type { GardenDatabase } from '@garden/db'
import { eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'

const TEST_PASSWORD = 'isolated-test-password'

type TestAuth = {
  api: {
    signUpEmail: (args: {
      body: { email: string; name: string; password: string }
      asResponse: true
    }) => Promise<Response>
    signInEmail: (args: {
      body: { email: string; password: string }
      asResponse: true
    }) => Promise<Response>
  }
}

/**
 * Confirms a test account's address without sending mail. Better Auth gates
 * sign-in on `emailVerification` (G-05), so integration fixtures must mark the
 * seeded row verified before asking for a session cookie.
 */
export async function markEmailVerified(db: GardenDatabase, email: string) {
  await db
    .update(schema.user)
    .set({ emailVerified: true })
    .where(eq(schema.user.email, email))
}

/** Joins the session cookies from a Better Auth `asResponse` response. */
export function sessionCookieFrom(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
}

/**
 * Creates a verified test account and returns a signed-in cookie header.
 * Better Auth's sign-up returns `{ token: null }` under `requireEmailVerification`,
 * so this verifies the row, then signs in for the cookie.
 */
export async function createVerifiedTestUser(args: {
  auth: TestAuth
  db: GardenDatabase
  email: string
  name?: string
  password?: string
}) {
  const password = args.password ?? TEST_PASSWORD
  const signUp = await args.auth.api.signUpEmail({
    body: { email: args.email, name: args.name ?? 'Test Person', password },
    asResponse: true,
  })
  if (signUp.status !== 200) {
    throw new Error(`test sign-up failed with HTTP ${signUp.status}`)
  }
  await markEmailVerified(args.db, args.email)
  const signIn = await args.auth.api.signInEmail({
    body: { email: args.email, password },
    asResponse: true,
  })
  if (signIn.status !== 200) {
    throw new Error(`test sign-in failed with HTTP ${signIn.status}`)
  }
  return { cookie: sessionCookieFrom(signIn) }
}

/**
 * Gives an existing Better Auth user a session cookie after marking the row
 * verified. Used by invite flows, where sign-up happens before the invite.
 */
export async function signInVerifiedTestUser(args: {
  auth: TestAuth
  db: GardenDatabase
  email: string
  password?: string
}) {
  await markEmailVerified(args.db, args.email)
  const response = await args.auth.api.signInEmail({
    body: { email: args.email, password: args.password ?? TEST_PASSWORD },
    asResponse: true,
  })
  if (response.status !== 200) {
    throw new Error(`test sign-in failed with HTTP ${response.status}`)
  }
  return { cookie: sessionCookieFrom(response) }
}
