import { z } from 'zod'
import { evalTargetUrlSchema } from '../src/index.ts'
import { millisecondsSchema } from '../src/promptfoo/nightly-config.ts'
import { signIn, signOut } from '../src/runner/sign-in.ts'

const timeoutMilliseconds = z
  .string()
  .optional()
  .transform((value) => value ?? '15000')
  .pipe(millisecondsSchema)

const checkSignOutEnvironmentSchema = z.object({
  GARDEN_EVAL_BASE_URL: evalTargetUrlSchema,
  GARDEN_EVAL_EMAIL: z.email(),
  GARDEN_EVAL_PASSWORD: z.string().min(1),
  EVAL_SIGN_IN_DEADLINE_MS: timeoutMilliseconds,
  EVAL_SIGN_OUT_DEADLINE_MS: timeoutMilliseconds,
})

let signInStatus: number | undefined
let signOutStatus: number | undefined

const trackedFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init)
  const requestUrl = input instanceof Request ? input.url : String(input)
  const pathname = new URL(requestUrl).pathname
  if (pathname === '/api/auth/sign-in/email') signInStatus = response.status
  if (pathname === '/api/auth/sign-out') signOutStatus = response.status
  return response
}

function report(sessionGone: boolean) {
  process.stdout.write(
    [
      'sign-in ' + (signInStatus ?? 'unavailable'),
      'sign-out ' + (signOutStatus ?? 'unavailable'),
      'session gone: ' + (sessionGone ? 'yes' : 'no'),
    ].join('\n') + '\n',
  )
}

const env = checkSignOutEnvironmentSchema.safeParse(process.env)
if (!env.success) {
  const invalidVariables = [
    ...new Set(
      env.error.issues
        .map((issue) => issue.path[0])
        .filter((path): path is string => typeof path === 'string'),
    ),
  ]
  process.stderr.write(
    `check-sign-out: missing or invalid ${invalidVariables.join(', ')}\n`,
  )
  process.exitCode = 2
} else {
  const login = await signIn({
    baseUrl: env.data.GARDEN_EVAL_BASE_URL,
    email: env.data.GARDEN_EVAL_EMAIL,
    password: env.data.GARDEN_EVAL_PASSWORD,
    deadlineMs: env.data.EVAL_SIGN_IN_DEADLINE_MS,
    fetch: trackedFetch,
  })

  if (login.isErr()) {
    report(false)
    process.exitCode = 2
  } else {
    const logout = await signOut({
      baseUrl: env.data.GARDEN_EVAL_BASE_URL,
      cookie: login.value,
      deadlineMs: env.data.EVAL_SIGN_OUT_DEADLINE_MS,
      fetch: trackedFetch,
    })
    report(logout.isOk())
    if (logout.isErr()) process.exitCode = 2
  }
}
