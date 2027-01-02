import { describe, expect, it } from 'vitest'
import { isAuthorizedInternalRequest } from './internal-auth'

function requestWithSecret(secret?: string) {
  const headers = new Headers()
  if (secret !== undefined) headers.set('x-garden-internal-secret', secret)
  return new Request('http://localhost/api/internal/test', {
    method: 'POST',
    headers,
  })
}

describe('isAuthorizedInternalRequest', () => {
  it('accepts the configured internal secret', async () => {
    await expect(
      isAuthorizedInternalRequest(
        requestWithSecret('internal-a'),
        'internal-a',
      ),
    ).resolves.toBe(true)
  })

  it('rejects a missing header', async () => {
    await expect(
      isAuthorizedInternalRequest(requestWithSecret(), 'internal-a'),
    ).resolves.toBe(false)
  })

  it('rejects an unset or blank configured secret', async () => {
    await expect(
      isAuthorizedInternalRequest(requestWithSecret(''), ''),
    ).resolves.toBe(false)
    await expect(
      isAuthorizedInternalRequest(requestWithSecret('internal-a'), undefined),
    ).resolves.toBe(false)
    await expect(
      isAuthorizedInternalRequest(requestWithSecret('   '), '   '),
    ).resolves.toBe(false)
  })

  it('rejects a wrong secret, including a session secret', async () => {
    await expect(
      isAuthorizedInternalRequest(requestWithSecret('wrong'), 'internal-a'),
    ).resolves.toBe(false)
    await expect(
      isAuthorizedInternalRequest(
        requestWithSecret('session-signing-secret'),
        'internal-a',
      ),
    ).resolves.toBe(false)
  })

  it('rejects the old secret after rotation and accepts the new one', async () => {
    await expect(
      isAuthorizedInternalRequest(
        requestWithSecret('internal-old'),
        'internal-new',
      ),
    ).resolves.toBe(false)
    await expect(
      isAuthorizedInternalRequest(
        requestWithSecret('internal-new'),
        'internal-new',
      ),
    ).resolves.toBe(true)
  })
})
