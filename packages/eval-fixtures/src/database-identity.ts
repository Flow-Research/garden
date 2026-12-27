import { Result, TaggedError } from 'better-result'

/**
 * A refusal to touch a database or store that is not provably the eval one.
 * Messages name the failed rule only and never echo the connection string.
 */
export class EvalTargetRefused extends TaggedError('EvalTargetRefused')<{
  check: string
  message: string
}>() {}

/** The eval database identity pinned in `deploymentTargets.eval`. */
export type EvalDatabaseIdentity = {
  readonly hosts: readonly string[]
  readonly databaseName: string
}

const ALLOWED_PROTOCOLS = new Set(['postgres:', 'postgresql:'])
const ALLOWED_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full'])
const ALLOWED_QUERY_PARAMETERS = new Set(['sslmode', 'channel_binding'])
const POSTGRES_PORT = '5432'

/**
 * libpq reads these when a connection string leaves a field out, and
 * `PGOPTIONS`/`PGSERVICE` can change the session or the target outright.
 * Reference: https://www.postgresql.org/docs/current/libpq-envars.html
 */
export const TARGET_CHANGING_ENVIRONMENT = [
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGSERVICE',
  'PGOPTIONS',
] as const

function refuse(check: string, message: string) {
  return Result.err(new EvalTargetRefused({ check, message }))
}

/**
 * Accepts `url` only if it provably names the pinned eval database: one
 * pinned Neon host, the pinned database, TLS required, and no query option
 * or environment variable that could redirect the connection. The deploy
 * script and the reset both call this before they connect.
 */
export function checkEvalDatabaseUrl(input: {
  url: string | undefined
  identity: EvalDatabaseIdentity
  env: Readonly<Record<string, string | undefined>>
}): Result<string, EvalTargetRefused> {
  const { url, identity, env } = input
  if (!url) return refuse('database_url_set', 'EVAL_DATABASE_URL is not set.')

  const setVariables = TARGET_CHANGING_ENVIRONMENT.filter(
    (name) => env[name] !== undefined && env[name] !== '',
  )
  if (setVariables.length > 0) {
    return refuse(
      'pg_environment',
      `Unset ${setVariables.join(', ')}: they can change the database a connection reaches.`,
    )
  }

  if (!URL.canParse(url)) {
    return refuse('database_url_parse', 'EVAL_DATABASE_URL is not a URL.')
  }
  const parsed = new URL(url)
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return refuse(
      'database_url_protocol',
      'EVAL_DATABASE_URL must use postgres:// or postgresql://.',
    )
  }

  const host = parsed.hostname.toLowerCase()
  const pinnedHosts = identity.hosts.map((pinned) => pinned.toLowerCase())
  if (!pinnedHosts.includes(host)) {
    return refuse(
      'database_host',
      'EVAL_DATABASE_URL must name exactly one of the pinned eval Neon hosts.',
    )
  }
  if (parsed.port !== '' && parsed.port !== POSTGRES_PORT) {
    return refuse(
      'database_port',
      `EVAL_DATABASE_URL must use port ${POSTGRES_PORT} or none.`,
    )
  }
  if (parsed.pathname !== `/${identity.databaseName}`) {
    return refuse(
      'database_name',
      `EVAL_DATABASE_URL must name the database ${identity.databaseName}.`,
    )
  }
  if (parsed.hash !== '') {
    return refuse(
      'database_url_fragment',
      'EVAL_DATABASE_URL must not have a fragment.',
    )
  }

  const keys = [...parsed.searchParams.keys()]
  const unexpected = keys.filter((key) => !ALLOWED_QUERY_PARAMETERS.has(key))
  if (unexpected.length > 0) {
    return refuse(
      'database_url_options',
      'EVAL_DATABASE_URL may only set sslmode and channel_binding.',
    )
  }
  const sslModes = parsed.searchParams.getAll('sslmode')
  const sslMode = sslModes[0]
  if (
    sslModes.length !== 1 ||
    sslMode === undefined ||
    !ALLOWED_SSL_MODES.has(sslMode)
  ) {
    return refuse(
      'database_tls',
      'EVAL_DATABASE_URL must set sslmode to require, verify-ca or verify-full, once.',
    )
  }
  if (parsed.searchParams.getAll('channel_binding').length > 1) {
    return refuse(
      'database_url_options',
      'EVAL_DATABASE_URL may set channel_binding at most once.',
    )
  }

  return Result.ok(url)
}
