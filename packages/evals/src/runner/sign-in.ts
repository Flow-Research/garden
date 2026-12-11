import { Result } from 'better-result'
import { evalTargetUrlSchema } from '../index.ts'

const cookiePattern = /^(?:__Secure-)?better-auth\.session_token=[^\s;,]+$/

/** Exchanges the eval account credentials for an in-memory session cookie. */
export function signIn(input: {
  baseUrl: string
  email: string
  password: string
  deadlineMs: number
  fetch?: typeof fetch
}) {
  const target = evalTargetUrlSchema.safeParse(input.baseUrl)
  if (!target.success)
    return Promise.resolve(Result.err('Eval sign-in target was refused.'))

  return Result.gen(async function* () {
    const response = yield* Result.await(
      Result.tryPromise({
        try: () =>
          (input.fetch ?? fetch)(
            new URL('/api/auth/sign-in/email', target.data),
            {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(input.deadlineMs),
              headers: {
                'content-type': 'application/json',
                origin: new URL(target.data).origin,
              },
              body: JSON.stringify({
                email: input.email,
                password: input.password,
                rememberMe: false,
              }),
            },
          ),
        catch: () => 'Eval sign-in request failed or timed out.',
      }),
    )
    if (!response.ok) {
      return Result.err('Eval sign-in returned HTTP ' + response.status + '.')
    }
    const cookie = response.headers
      .getSetCookie()
      .map((entry) => entry.split(';', 1)[0])
      .find((entry) => entry !== undefined && cookiePattern.test(entry))
    return cookie
      ? Result.ok(cookie)
      : Result.err('Eval sign-in did not return a session cookie.')
  })
}

/** Ends the nightly session with its own deadline, including after a failed run. */
export function signOut(input: {
  baseUrl: string
  cookie: string
  deadlineMs: number
  fetch?: typeof fetch
}) {
  const target = evalTargetUrlSchema.safeParse(input.baseUrl)
  if (!target.success || !cookiePattern.test(input.cookie)) {
    return Promise.resolve(
      Result.err('Eval sign-out target or session was refused.'),
    )
  }
  return Result.tryPromise({
    try: () =>
      (input.fetch ?? fetch)(new URL('/api/auth/sign-out', target.data), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(input.deadlineMs),
        headers: { cookie: input.cookie, origin: new URL(target.data).origin },
      }),
    catch: () => 'Eval sign-out request failed or timed out.',
  }).then((result) =>
    result.andThen((response) =>
      response.ok
        ? Result.ok(undefined)
        : Result.err('Eval sign-out returned HTTP ' + response.status + '.'),
    ),
  )
}
