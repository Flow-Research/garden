import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

const serverSchema = {
  DATABASE_URL: z
    .string()
    .min(1)
    .refine(
      (value) =>
        value.startsWith('postgres://') || value.startsWith('postgresql://'),
      'DATABASE_URL must be a postgres connection string',
    ),
  BETTER_AUTH_SECRET: z.string().min(1),
  // Worker-to-Worker internal route credential. Optional in this shared schema
  // so Node tooling (migrations, Better Auth CLI) does not require it; the
  // deployed Worker binds it as a required secret and the internal routes
  // reject unset values.
  GARDEN_INTERNAL_SECRET: z.string().min(1).optional(),
  BETTER_AUTH_URL: z.string().url(),
  GITHUB_CLIENT_ID: z.string().min(1).optional(),
  GITHUB_CLIENT_SECRET: z.string().min(1).optional(),
  GITHUB_APP_ID: z.string().min(1).optional(),
  GITHUB_APP_SLUG: z.string().min(1).optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(1).optional(),
  GOOGLE_AUTH_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_AUTH_CLIENT_SECRET: z.string().min(1).optional(),
  WORKSTREAM_MCP_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  SLACK_CLIENT_ID: z.string().min(1).optional(),
  SLACK_CLIENT_SECRET: z.string().min(1).optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  // Comma-separated team addresses for operational alerts, such as the daily
  // model health check. Optional: without it the check still logs failures.
  GARDEN_ALERT_EMAIL: z
    .string()
    .refine(
      (value) =>
        value
          .split(',')
          .every((entry) => z.email().safeParse(entry.trim()).success),
      'GARDEN_ALERT_EMAIL must be a comma-separated list of email addresses',
    )
    .optional(),
  // Optional: absent in environments that don't need web search. The web tools
  // report an unconfigured error to the model rather than failing the turn.
  EXA_API_KEY: z.string().min(1).optional(),
  // Optional: absent in environments without an Org Brain HelixDB instance.
  // The brain routes/tools report an unconfigured error rather than failing the
  // turn when these are missing. Uses string().url() like BETTER_AUTH_URL, not
  // z.httpUrl(): zod's httpUrl rejects non-FQDN hostnames, so the local dev
  // value http://localhost:6968 (compose.dev.yaml, wrangler.containers.jsonc,
  // brain tests) would fail every parseServerEnv caller, e.g. db:migrate.
  HELIX_URL: z.string().url().optional(),
  HELIX_API_KEY: z.string().min(1).optional(),
  ENVIRONMENT: z
    .enum(['development', 'test', 'staging', 'production'])
    .default('development'),
} as const

type RuntimeEnv = Record<string, string | undefined>

function createServerEnv(runtimeEnv: RuntimeEnv) {
  return createEnv({
    server: serverSchema,
    runtimeEnv,
    emptyStringAsUndefined: true,
  })
}

export function parseServerEnv(runtimeEnv: RuntimeEnv) {
  return createServerEnv(runtimeEnv)
}

const nodeRuntimeEnv = ((globalThis as { process?: { env?: RuntimeEnv } })
  .process?.env ?? {}) as RuntimeEnv

let serverEnvCache: ReturnType<typeof createServerEnv> | undefined

/**
 * The server environment parsed from `process.env`, for Node tooling (drizzle
 * config, the Better Auth CLI). Parsed on first use rather than at import, so
 * importing this package (or @garden/db) never throws in a Worker or a test
 * that lacks these variables. Workers validate their bindings with
 * `parseServerEnv`.
 */
export function getServerEnv() {
  serverEnvCache ??= createServerEnv(nodeRuntimeEnv)
  return serverEnvCache
}
