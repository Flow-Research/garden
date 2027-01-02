import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import * as schema from '@garden/db/schema'
import type { TestDb } from '@garden/db/testing'
import { createBetterAuth } from '@/lib/auth/instance'
import { createAppRequestContext } from '@/lib/server/context'
import type { AppEnv } from '@/lib/server/env'
import { apiEndpoints } from '@/test/api-endpoints'
import { invokeRouteHandler } from '@/test/route-handler'

const ORIGIN = 'https://garden.test'

type Role = 'owner' | 'admin' | 'member'

/** A signed-up user with the cookies Better Auth set for their session. */
export type Person = { userId: string; cookie: string }

/** Who sends a request, and which workspace its `X-Workspace-ID` names. */
export type Caller = { person: Person | null; workspaceId: string }

export type EndpointCall = {
  /** A key of `apiEndpoints`, such as `GET /api/teams/$teamId`. */
  endpoint: string
  params?: Record<string, string>
  body?: unknown
}

/** Signs a person up through Better Auth, so their session is a real one. */
export async function signUp(
  testDb: TestDb,
  env: AppEnv,
  name: string,
): Promise<Person> {
  const email = `${randomUUID()}@example.com`
  const request = new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email, name, password: randomUUID() }),
  })
  const response = await createBetterAuth(testDb.db, {
    ...env,
    request,
  }).handler(request)
  const [user] = await testDb.db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email))
  if (!response.ok || !user) {
    throw new Error(`Sign-up failed with status ${response.status}`)
  }
  return {
    userId: user.id,
    cookie: response.headers
      .getSetCookie()
      .map((cookie) => cookie.split(';')[0])
      .join('; '),
  }
}

export async function seedWorkspace(testDb: TestDb): Promise<string> {
  const id = randomUUID()
  await testDb.db
    .insert(schema.organization)
    .values({ id, name: `Workspace ${id}`, slug: id })
  return id
}

/** Returns the `member` row ID, which the member routes take. */
export async function joinWorkspace(
  testDb: TestDb,
  workspaceId: string,
  person: Person,
  role: Role,
): Promise<string> {
  const id = randomUUID()
  await testDb.db
    .insert(schema.member)
    .values({ id, organizationId: workspaceId, userId: person.userId, role })
  return id
}

/**
 * Calls an endpoint with the request context the Worker builds, so the session,
 * the workspace role, and the role's permissions all come from Better Auth and
 * the database. Nothing about the caller's authority is stubbed.
 */
export async function callEndpoint(
  env: AppEnv,
  caller: Caller,
  call: EndpointCall,
): Promise<Response> {
  const endpoint = apiEndpoints.get(call.endpoint)
  if (!endpoint) throw new Error(`No such endpoint: ${call.endpoint}`)
  const { route, method } = endpoint
  const path = call.endpoint
    .slice(method.length + 1)
    .replace(/\$(\w+)/g, (_, name: string) => {
      const value = call.params?.[name]
      if (!value) throw new Error(`${call.endpoint} needs the ${name} param`)
      return value
    })
  const request = new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      'X-Workspace-ID': caller.workspaceId,
      origin: ORIGIN,
      ...(caller.person ? { cookie: caller.person.cookie } : {}),
      ...(call.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
    },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  })
  const background: Promise<unknown>[] = []
  const context = createAppRequestContext(env, request, (promise) => {
    background.push(promise)
  })
  return invokeRouteHandler(route, method, {
    context,
    request,
    params: call.params,
  }).finally(async () => {
    await Promise.allSettled(background)
    await context.close()
  })
}
