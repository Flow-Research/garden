import assert from 'node:assert/strict'
import { it } from 'node:test'
import { signIn, signOut } from './sign-in.ts'

it('sends only the eval session cookie when signing out', async () => {
  const urls: string[] = []
  const fetcher: typeof fetch = async (url, options) => {
    urls.push(new URL(String(url)).pathname)
    assert.equal(options?.redirect, 'error')
    assert.ok(options?.signal)
    if (urls.length === 1) {
      assert.equal(options?.method, 'POST')
      assert.equal(
        new Headers(options.headers).get('origin'),
        'http://localhost',
      )
      const headers = new Headers()
      headers.append('set-cookie', 'unrelated=value; Path=/')
      headers.append(
        'set-cookie',
        '__Secure-better-auth.session_token=synthetic; Path=/; HttpOnly',
      )
      return new Response(null, { headers })
    }
    if (urls.length === 2) {
      assert.equal(options?.method, 'POST')
      assert.equal(
        new Headers(options.headers).get('content-type'),
        'application/json',
      )
      assert.equal(options.body, '{}')
      return Response.json({ success: true })
    }
    assert.equal(
      new Headers(options?.headers).get('cookie'),
      '__Secure-better-auth.session_token=synthetic',
    )
    if (urls.length === 3) {
      const status = new URL(String(url))
      assert.equal(status.searchParams.get('disableCookieCache'), 'true')
      assert.equal(status.searchParams.get('disableRefresh'), 'true')
      return Response.json(null)
    }
    return new Response(null, { status: 200 })
  }
  const baseUrl = 'http://localhost'
  const login = await signIn({
    baseUrl,
    email: 'eval@example.test',
    password: 'synthetic',
    deadlineMs: 1000,
    fetch: fetcher,
  })
  assert.ok(login.isOk())
  const logout = await signOut({
    baseUrl,
    cookie: login.value,
    deadlineMs: 1000,
    fetch: fetcher,
  })
  assert.ok(logout.isOk())
  assert.deepEqual(urls, [
    '/api/auth/sign-in/email',
    '/api/auth/sign-out',
    '/api/auth/get-session',
  ])
})

it('refuses to send credentials outside the eval allowlist', async () => {
  let transportCalls = 0
  const login = await signIn({
    baseUrl: 'https://invalid.example',
    email: 'eval@example.test',
    password: 'synthetic',
    deadlineMs: 1000,
    fetch: async () => {
      transportCalls += 1
      return new Response(null, { status: 403 })
    },
  })
  assert.ok(login.isErr())
  assert.equal(transportCalls, 0)
})

it('does not report success if the old session remains valid after HTTP 200', async () => {
  const result = await signOut({
    baseUrl: 'http://localhost',
    cookie: 'better-auth.session_token=synthetic',
    deadlineMs: 1000,
    fetch: async (_url, options) =>
      options?.method === 'POST'
        ? Response.json({ success: true })
        : Response.json({ session: {} }),
  })
  assert.ok(result.isErr())
})
