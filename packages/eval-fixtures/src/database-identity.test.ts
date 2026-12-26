import { describe, expect, it } from 'vitest'
import { checkEvalDatabaseUrl } from './database-identity.ts'
import { evalDatabaseIdentity } from './eval-target.ts'

const identity = evalDatabaseIdentity()
const direct = 'ep-billowing-mode-abiagx2w.eu-west-2.aws.neon.tech'
const pooled = 'ep-billowing-mode-abiagx2w-pooler.eu-west-2.aws.neon.tech'
const password = 'not-a-real-password'

function check(url: string | undefined, env: Record<string, string> = {}) {
  return checkEvalDatabaseUrl({ url, identity, env })
}

function refusal(url: string | undefined, env: Record<string, string> = {}) {
  const result = check(url, env)
  if (result.isOk()) throw new Error('expected a refusal')
  return result.error
}

describe('checkEvalDatabaseUrl', () => {
  it('pins the eval endpoint hosts and database', () => {
    expect(identity).toEqual({
      hosts: [direct, pooled],
      databaseName: 'garden-eval',
    })
  })

  it.each([
    [
      'pooled host',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require`,
    ],
    [
      'direct host',
      `postgresql://eval:${password}@${direct}/garden-eval?sslmode=require`,
    ],
    [
      'port 5432',
      `postgres://eval:${password}@${direct}:5432/garden-eval?sslmode=verify-full`,
    ],
    [
      'upper-case host',
      `postgresql://eval:${password}@${pooled.toUpperCase()}/garden-eval?sslmode=require`,
    ],
    [
      'channel binding',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&channel_binding=require`,
    ],
    [
      'verify-ca',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=verify-ca`,
    ],
  ])('accepts the %s', (_, url) => {
    expect(check(url).isOk()).toBe(true)
  })

  it.each([
    ['an unset URL', undefined, 'database_url_set'],
    ['a non-URL', 'not a url', 'database_url_parse'],
    [
      'another protocol',
      `mysql://eval:${password}@${pooled}/garden-eval?sslmode=require`,
      'database_url_protocol',
    ],
    [
      "dev's endpoint",
      `postgresql://dev:${password}@ep-other-endpoint-123456.eu-west-2.aws.neon.tech/garden?sslmode=require`,
      'database_host',
    ],
    [
      'a host that only starts with the endpoint ID',
      `postgresql://eval:${password}@ep-billowing-mode-abiagx2w.attacker.example/garden-eval?sslmode=require`,
      'database_host',
    ],
    [
      'a pinned host as a subdomain',
      `postgresql://eval:${password}@${pooled}.attacker.example/garden-eval?sslmode=require`,
      'database_host',
    ],
    [
      'two hosts',
      `postgresql://eval:${password}@${pooled},${direct}/garden-eval?sslmode=require`,
      'database_host',
    ],
    [
      'another port',
      `postgresql://eval:${password}@${pooled}:6543/garden-eval?sslmode=require`,
      'database_port',
    ],
    [
      'another database',
      `postgresql://eval:${password}@${pooled}/neondb?sslmode=require`,
      'database_name',
    ],
    [
      'a database path with a suffix',
      `postgresql://eval:${password}@${pooled}/garden-eval/x?sslmode=require`,
      'database_name',
    ],
    [
      'an encoded database name',
      `postgresql://eval:${password}@${pooled}/garden%2Deval?sslmode=require`,
      'database_name',
    ],
    [
      'no sslmode',
      `postgresql://eval:${password}@${pooled}/garden-eval`,
      'database_tls',
    ],
    [
      'sslmode=prefer',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=prefer`,
      'database_tls',
    ],
    [
      'sslmode=disable',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=disable`,
      'database_tls',
    ],
    [
      'sslmode twice',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&sslmode=disable`,
      'database_tls',
    ],
    [
      'a host parameter',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&host=evil.example`,
      'database_url_options',
    ],
    [
      'a hostaddr parameter',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&hostaddr=10.0.0.1`,
      'database_url_options',
    ],
    [
      'an options parameter',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&options=-csearch_path%3Dx`,
      'database_url_options',
    ],
    [
      'a dbname parameter',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&dbname=neondb`,
      'database_url_options',
    ],
    [
      'a service parameter',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require&service=prod`,
      'database_url_options',
    ],
    [
      'a fragment',
      `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require#x`,
      'database_url_fragment',
    ],
  ])('refuses %s', (_, url, checkName) => {
    const error = refusal(url)
    expect(error.check).toBe(checkName)
    expect(error.message).not.toContain(password)
  })

  it.each([
    'PGHOST',
    'PGHOSTADDR',
    'PGPORT',
    'PGDATABASE',
    'PGSERVICE',
    'PGOPTIONS',
  ])('refuses when %s is set', (name) => {
    const url = `postgresql://eval:${password}@${pooled}/garden-eval?sslmode=require`
    expect(refusal(url, { [name]: 'x' }).check).toBe('pg_environment')
  })
})
