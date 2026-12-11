import { createHash } from 'node:crypto'
import { Result } from 'better-result'
import { describe, expect, it, vi } from 'vitest'
import { EvalTargetRefused } from './database-identity.ts'
import { checkHelixMarker, checkResetTarget } from './reset-guards.ts'

vi.mock(import('../../../deploy-targets.mjs'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    deploymentTargets: {
      ...actual.deploymentTargets,
      eval: {
        ...actual.deploymentTargets.eval,
        neonHosts: ['neon.example.test'],
        helixHostSha256: createHash('sha256')
          .update('helix.example.test')
          .digest('hex'),
      },
    },
  }
})

const env = {
  GARDEN_DEPLOY_TARGET: 'eval',
  EVAL_DATABASE_URL:
    'postgresql://neon.example.test/garden-eval?sslmode=require',
  EVAL_HELIX_URL: 'https://helix.example.test',
}
const marker = { target: 'eval', marker_id: 'garden-eval-helix-v1' }

function makeReaders() {
  return {
    checkWorkspaces: vi.fn<() => Promise<Result<void, EvalTargetRefused>>>(
      async () => Result.ok(undefined),
    ),
    readHelixMarkers: vi.fn(async () => [marker]),
  }
}

describe('checkResetTarget', () => {
  it.each([
    [{ GARDEN_DEPLOY_TARGET: 'dev' }, 'deploy_target'],
    [{ GARDEN_DEPLOY_TARGET: 'staging' }, 'deploy_target'],
    [{ GARDEN_DEPLOY_TARGET: 'preview' }, 'deploy_target'],
    [{ GARDEN_DEPLOY_TARGET: undefined }, 'deploy_target'],
    [{ EVAL_DATABASE_URL: undefined }, 'database_url_set'],
    [
      { EVAL_DATABASE_URL: env.EVAL_DATABASE_URL.replace('neon.', 'other.') },
      'database_host',
    ],
    [{ EVAL_HELIX_URL: 'https://other.example.test' }, 'helix_url'],
    // Done-when check 14, through the reset's own guard.
    [
      {
        EVAL_DATABASE_URL:
          'postgresql://dev.example.test/garden?sslmode=require',
      },
      'database_host',
    ],
    [
      {
        EVAL_DATABASE_URL:
          'postgresql://neon.example.test.evil.test/garden-eval?sslmode=require',
      },
      'database_host',
    ],
    [
      {
        EVAL_DATABASE_URL:
          'postgresql://neon.example.test,other.example.test/garden-eval?sslmode=require',
      },
      'database_host',
    ],
    [
      {
        EVAL_DATABASE_URL: env.EVAL_DATABASE_URL.replace(
          'garden-eval',
          'neondb',
        ),
      },
      'database_name',
    ],
    [
      { EVAL_DATABASE_URL: 'postgresql://neon.example.test/garden-eval' },
      'database_tls',
    ],
    [
      { EVAL_DATABASE_URL: env.EVAL_DATABASE_URL.replace('require', 'prefer') },
      'database_tls',
    ],
    ...(
      ['host=evil.test', 'hostaddr=evil.test', 'options=-c%20x%3Dy'] as const
    ).map(
      (option) =>
        [
          { EVAL_DATABASE_URL: env.EVAL_DATABASE_URL + '&' + option },
          'database_url_options',
        ] as const,
    ),
    [{ PGHOST: 'other.example.test' }, 'pg_environment'],
    [{ PGOPTIONS: '-c default_transaction_read_only=on' }, 'pg_environment'],
  ] as const)(
    'refuses configuration %j before contacting stores',
    async (patch, check) => {
      const readers = makeReaders()
      const result = await checkResetTarget({ ...env, ...patch }, readers)

      expect(result).toMatchObject({ error: { check } })
      expect(readers.checkWorkspaces).not.toHaveBeenCalled()
      expect(readers.readHelixMarkers).not.toHaveBeenCalled()
    },
  )

  it('retries the Neon read twice before continuing to the Helix guard', async () => {
    const readers = makeReaders()
    const unavailable = Object.assign(new Error('hidden connection details'), {
      code: 'ECONNRESET',
    })
    readers.checkWorkspaces
      .mockRejectedValueOnce(
        new Error('wrapped database error', { cause: unavailable }),
      )
      .mockRejectedValueOnce(unavailable)

    expect((await checkResetTarget(env, readers)).isOk()).toBe(true)
    expect(readers.checkWorkspaces).toHaveBeenCalledTimes(3)
    expect(readers.readHelixMarkers).toHaveBeenCalledTimes(1)
  })

  it.each([
    { code: 'ETIMEDOUT', calls: 3, cause: 'connection timed out' },
    { code: '28P01', calls: 1, cause: 'database authentication failed' },
  ])(
    'reports $cause without exposing the raw message',
    async ({ code, calls, cause }) => {
      const readers = makeReaders()
      readers.checkWorkspaces.mockRejectedValue(
        Object.assign(new Error('secret@example.test'), { code }),
      )
      const result = await checkResetTarget(env, readers)
      expect(result).toMatchObject({
        error: {
          check: 'database_reachable',
          message: 'Could not read the eval database: ' + cause + '.',
        },
      })
      expect(readers.checkWorkspaces).toHaveBeenCalledTimes(calls)
      expect(readers.readHelixMarkers).not.toHaveBeenCalled()
    },
  )

  it('refuses a database with non-eval workspaces before checking Helix', async () => {
    const readers = makeReaders()
    readers.checkWorkspaces.mockResolvedValue(
      Result.err(
        new EvalTargetRefused({
          check: 'only_eval_workspaces',
          message: 'Found a non-eval workspace.',
        }),
      ),
    )

    const result = await checkResetTarget(env, readers)

    expect(result).toMatchObject({ error: { check: 'only_eval_workspaces' } })
    expect(readers.readHelixMarkers).not.toHaveBeenCalled()
  })

  it('refuses the reset when the pinned Helix has no eval marker', async () => {
    const readers = makeReaders()
    readers.readHelixMarkers.mockResolvedValue([])

    expect(await checkResetTarget(env, readers)).toMatchObject({
      error: { check: 'helix_marker' },
    })
  })

  it('uses the pinned eval buckets after both stores pass their checks', async () => {
    const readers = makeReaders()
    const result = await checkResetTarget(env, readers)

    expect(readers.checkWorkspaces).toHaveBeenCalledWith(env.EVAL_DATABASE_URL)
    expect(readers.readHelixMarkers).toHaveBeenCalledWith(env.EVAL_HELIX_URL)
    expect(result).toMatchObject({
      value: {
        buckets: [
          'garden-files-eval',
          'org-brain-eval',
          'harnessy-connectors-blobs-eval',
        ],
      },
    })
  })
})

describe('checkHelixMarker', () => {
  it.each([
    { markers: [] },
    { markers: [marker, marker] },
    { markers: [{ ...marker, target: 'dev' }] },
    { markers: [{ ...marker, marker_id: 'unknown' }] },
  ])('refuses $markers', ({ markers }) => {
    expect(checkHelixMarker(markers)).toMatchObject({
      error: { check: 'helix_marker' },
    })
  })
})
