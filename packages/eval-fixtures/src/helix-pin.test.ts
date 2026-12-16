import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  deploymentTargets,
  helixEnvForTarget,
  helixUrlRefusal,
} from '../../../deploy-targets.mjs'

const testHost = 'helix-pin.example.test'
const testHash = createHash('sha256').update(testHost).digest('hex')

describe('helixUrlRefusal', () => {
  it.each([
    `https://${testHost}`,
    `https://${testHost}/`,
    `https://${testHost}:443`,
    `https://${testHost.toUpperCase()}`,
    `https://${testHost}.`,
  ])('accepts %s', (url) => {
    expect(helixUrlRefusal(url, testHash)).toBeNull()
  })

  it.each([
    ['not a url', 'must be a valid URL'],
    [`http://${testHost}`, 'must use https'],
    [`https://user:secret@${testHost}`, 'must not carry credentials'],
    [`https://user@${testHost}`, 'must not carry credentials'],
    [`https://${testHost}:3000`, 'must use port 443'],
    [`https://${testHost}/v2`, 'must not have a path'],
    [`https://${testHost}/?a=1`, 'must not have a query'],
    [`https://${testHost}/#x`, 'must not have a fragment'],
    ['https://other.example.test', 'host is not the pinned eval Helix'],
    [`https://${testHost}.evil.test`, 'host is not the pinned eval Helix'],
  ])('refuses %s', (url, message) => {
    const refusal = helixUrlRefusal(url, testHash)
    expect(refusal).toBe(message)
    expect(refusal).not.toContain(testHost)
  })

  it('refuses everything when no hash is pinned', () => {
    expect(helixUrlRefusal(`https://${testHost}`, undefined)).toBe(
      'host is not the pinned eval Helix',
    )
  })
})

describe('helixEnvForTarget(eval)', () => {
  it('refuses a host that does not match the pinned hash without echoing it', () => {
    expect(() =>
      helixEnvForTarget(deploymentTargets.eval, {
        EVAL_HELIX_URL: `https://${testHost}`,
        EVAL_HELIX_API_KEY: 'x',
      }),
    ).toThrow(/^EVAL_HELIX_URL host is not the pinned eval Helix$/)
  })

  it('maps the values when the host matches the pin', () => {
    const target = { ...deploymentTargets.eval, helixHostSha256: testHash }
    const env = helixEnvForTarget(target, {
      EVAL_HELIX_URL: `https://${testHost}`,
      EVAL_HELIX_API_KEY: 'x',
    })
    expect(env.HELIX_URL).toBe(`https://${testHost}`)
    expect(env.HELIX_API_KEY).toBe('x')
  })
})
