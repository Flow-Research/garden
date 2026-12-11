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
    assert.equal(
      new Headers(options?.headers).get('cookie'),
      '__Secure-better-auth.session_token=synthetic',
    )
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
  assert.deepEqual(urls, ['/api/auth/sign-in/email', '/api/auth/sign-out'])
})

it('refuses to send credentials outside the eval allowlist', async () => {
  const login = await signIn({
    baseUrl: 'https://invalid.example',
    email: 'eval@example.test',
    password: 'synthetic',
    deadlineMs: 1000,
    fetch: async () => {
      assert.fail('authentication must not use a refused origin')
    },
  })
  assert.ok(login.isErr())
})
