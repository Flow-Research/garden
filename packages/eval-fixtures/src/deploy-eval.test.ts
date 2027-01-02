import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TARGET_CHANGING_ENVIRONMENT } from './database-identity.ts'

const root = resolve(import.meta.dirname, '../../..')
const pooled = 'ep-billowing-mode-abiagx2w-pooler.eu-west-2.aws.neon.tech'
const password = 'not-a-real-password'
const evalHelix = {
  EVAL_HELIX_URL: 'https://helix.example.test',
  EVAL_HELIX_API_KEY: 'not-a-real-key',
}

/** Runs scripts/deploy-eval.mjs with only the given variables set. */
function deployEval(env: Record<string, string>) {
  const result = spawnSync(
    process.execPath,
    [resolve(root, 'scripts/deploy-eval.mjs')],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        // deploy-eval.mjs loads the root .env but keeps values already set.
        // Empty strings stop that file from filling in what a case leaves out.
        ...Object.fromEntries(
          [
            'EVAL_DATABASE_URL',
            'EVAL_HELIX_URL',
            'EVAL_HELIX_API_KEY',
            ...TARGET_CHANGING_ENVIRONMENT,
          ].map((name) => [name, '']),
        ),
        ...env,
      },
    },
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function expectRefusedBeforeMigrate(result: ReturnType<typeof deployEval>) {
  expect(result.status).not.toBe(0)
  expect(result.output).not.toContain('running deploy:migrate')
  expect(result.output).not.toContain(password)
}

describe('scripts/deploy-eval.mjs', () => {
  it('refuses when EVAL_DATABASE_URL is unset', () => {
    const result = deployEval(evalHelix)
    expectRefusedBeforeMigrate(result)
    expect(result.output).toContain('EVAL_DATABASE_URL must be set')
  })

  it('refuses when the eval Helix values are unset', () => {
    const result = deployEval({
      EVAL_DATABASE_URL: `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require`,
    })
    expectRefusedBeforeMigrate(result)
    expect(result.output).toContain('EVAL_HELIX_URL must be set')
  })

  it.each([
    [
      'dev-like endpoint',
      `postgresql://dev:${password}@ep-other-endpoint-123456.eu-west-2.aws.neon.tech/garden?sslmode=require`,
    ],
    [
      'wrong database',
      `postgresql://eval:${password}@${pooled}/neondb?sslmode=require`,
    ],
    ['missing sslmode', `postgresql://eval:${password}@${pooled}/garden-eval`],
    [
      'host option',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&host=evil.example`,
    ],
  ])(
    'starts the shared check with node --import tsx and refuses a %s',
    (_, url) => {
      const result = deployEval({ ...evalHelix, EVAL_DATABASE_URL: url })
      expectRefusedBeforeMigrate(result)
      expect(result.output).toContain('eval database check refused')
      expect(result.status).toBe(2)
    },
  )

  it('refuses when PGHOST is set, even with a pinned URL', () => {
    const result = deployEval({
      ...evalHelix,
      EVAL_DATABASE_URL: `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require`,
      PGHOST: 'evil.example',
    })
    expectRefusedBeforeMigrate(result)
    expect(result.output).toContain('PGHOST')
  })
})
