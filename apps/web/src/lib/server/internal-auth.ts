const INTERNAL_SECRET_HEADER = 'x-garden-internal-secret'

async function sha256(value: string) {
  return new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
  )
}

/**
 * Authorizes Worker-to-Worker internal route calls with the dedicated
 * `GARDEN_INTERNAL_SECRET` credential. Session signing uses
 * `BETTER_AUTH_SECRET`, so a session-secret disclosure or rotation no longer
 * reaches internal operations.
 *
 * Compares digests rather than the raw strings so the check takes the same time
 * whatever the header holds. Missing, blank, or unset values never authorize.
 */
export async function isAuthorizedInternalRequest(
  request: Request,
  expectedSecret: string | undefined,
) {
  const expected = expectedSecret?.trim()
  const provided = request.headers.get(INTERNAL_SECRET_HEADER)
  if (!expected || !provided) return false

  const [expectedDigest, providedDigest] = await Promise.all([
    sha256(expected),
    sha256(provided),
  ])
  let difference = 0
  expectedDigest.forEach((byte, index) => {
    difference |= byte ^ (providedDigest.at(index) ?? 0)
  })
  return difference === 0
}
