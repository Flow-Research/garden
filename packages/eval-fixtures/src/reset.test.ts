import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultRunKey, trialIdentity } from './trial-identity.ts'

const root = resolve(import.meta.dirname, '../../..')

describe('reset entry point', () => {
  it.each([
    {
      env: { GARDEN_DEPLOY_TARGET: 'dev' },
      reason: 'GARDEN_DEPLOY_TARGET must be eval',
    },
    {
      env: { GARDEN_DEPLOY_TARGET: 'eval' },
      reason: 'EVAL_DATABASE_URL is not set',
    },
    {
      env: {
        GARDEN_DEPLOY_TARGET: 'eval',
        EVAL_DATABASE_URL:
          'postgresql://user:secret-test-password@untrusted.example/garden-eval?sslmode=require',
      },
      reason: 'pinned eval Neon hosts',
    },
  ])('exits with a safe refusal when $reason', ({ env, reason }) => {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'packages/eval-fixtures/src/reset.ts', '--dry-run'],
      { cwd: root, encoding: 'utf8', env },
    )
    expect(result.status).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain(reason)
    expect(result.stderr).not.toContain('secret-test-password')
    // reset.ts statically imports @garden/db and, through helix-wipe.ts,
    // @garden/brain. ESM resolves every static import before any code runs,
    // so a guard refusal proves both loaded under this exact command.
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND')
  })
})

describe('trial identity', () => {
  it('reproduces IDs and gives each changed trial dimension fresh state', () => {
    const first = trialIdentity('42-1', 'answers.brief', 1)
    expect(trialIdentity('42-1', 'answers.brief', 1)).toEqual(first)
    expect(first.agentId).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
    )
    expect(first.workspaceSlug).toBe(
      'garden-eval-' + first.workspaceId.slice(0, 8),
    )
    expect(first.workspaceId).not.toBe(first.agentId)
    for (const next of [
      trialIdentity('42-2', 'answers.brief', 1),
      trialIdentity('42-1', 'durability.issue', 1),
      trialIdentity('42-1', 'answers.brief', 2),
    ]) {
      expect(next.workspaceId).not.toBe(first.workspaceId)
      expect(next.agentId).not.toBe(first.agentId)
    }
    expect(
      defaultRunKey({ GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1' }),
    ).toBe('42-1')
    expect(defaultRunKey({})).not.toBe(defaultRunKey({}))
  })
})
