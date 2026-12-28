import { Result, TaggedError } from 'better-result'

export class AuthClientOperationError extends TaggedError(
  'AuthClientOperationError',
)<{
  cause: unknown
  message: string
  operation: string
  code?: string
}>() {}

type AuthClientResponse = {
  error?: {
    message?: string | null
    code?: string | null
    status?: number | null
    statusCode?: number | null
  } | null
}

/**
 * Normalizes Better Auth client calls into one typed result. Better Auth can
 * report an operation failure either by rejecting the promise or by resolving
 * it with an `error` property. Handling only one path previously left OAuth
 * buttons busy forever. `code` carries Better Auth's machine code (for example
 * `EMAIL_NOT_VERIFIED`) so callers can branch without matching message text.
 * Reference: Better Auth 1.7.16 client endpoint types and better-result 2.9.2
 * `Result.tryPromise` and `andThen` source.
 */
export async function authClientOperation<
  TResponse extends AuthClientResponse,
>(args: {
  fallbackMessage: string
  operation: string
  request: () => Promise<TResponse>
}) {
  const transportResult = await Result.tryPromise({
    try: args.request,
    catch: (cause) =>
      new AuthClientOperationError({
        cause,
        message: cause instanceof Error ? cause.message : args.fallbackMessage,
        operation: args.operation,
        code: readResponseCode(cause),
      }),
  })

  return transportResult.andThen((response) =>
    response.error
      ? Result.err(
          new AuthClientOperationError({
            cause: response.error,
            message: response.error.message || args.fallbackMessage,
            operation: args.operation,
            code: response.error.code ?? undefined,
          }),
        )
      : Result.ok(response),
  )
}

/** Better Fetch rejects with `BetterFetchError`, which stores the parsed error body. */
function readResponseCode(cause: unknown) {
  if (!cause || typeof cause !== 'object' || !('error' in cause)) {
    return undefined
  }
  const body = (cause as { error?: { code?: unknown } }).error
  return body && typeof body.code === 'string' ? body.code : undefined
}
