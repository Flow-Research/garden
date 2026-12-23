import { parseArgs } from 'node:util'
import { S3Client } from '@aws-sdk/client-s3'
import { schema } from '@garden/db'
import { Client } from '@helix-db/helix-db'
import { Result } from 'better-result'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { describeResetError } from './reset-error.ts'
import { EvalTargetRefused } from './database-identity.ts'
import { countHelix, dropAllHelix, readHelixMarkers } from './helix-wipe.ts'
import { checkHelixMarker, checkResetTarget } from './reset-guards.ts'
import {
  countPostgres,
  evalOwnerId,
  isEvalSeed,
  lockReset,
  seedPostgres,
  wipePostgres,
} from './reset-postgres.ts'
import { countObjects, emptyBucket } from './reset-r2.ts'
import { defaultRunKey, trialIdentity } from './trial-identity.ts'
import { checkOnlyEvalWorkspaces } from './workspace-guard.ts'

const start = Date.now()
const env = process.env

function resetArguments() {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean' },
      'run-key': { type: 'string' },
      task: { type: 'string' },
      repeat: { type: 'string' },
      seed: { type: 'string', default: 'default' },
    },
  })
  const repeat = Number(values.repeat)
  const runKey = values['run-key'] ?? defaultRunKey(env)
  if (
    !values.task ||
    values.task.includes(':') ||
    !runKey ||
    !/^[1-9][0-9]*$/.test(values.repeat ?? '') ||
    !Number.isSafeInteger(repeat)
  ) {
    throw new EvalTargetRefused({
      check: 'trial_arguments',
      message:
        'Pass --task <task-id> and --repeat <positive integer>, with an optional nonempty --run-key.',
    })
  }
  if (!isEvalSeed(values.seed)) {
    throw new EvalTargetRefused({
      check: 'trial_seed',
      message: '--seed does not name a known eval seed.',
    })
  }
  return {
    dryRun: values['dry-run'] === true,
    seed: values.seed,
    trial: trialIdentity(runKey, values.task, repeat),
  }
}

function requiredEnv(name: string) {
  const value = env[name]
  if (!value?.trim())
    throw new EvalTargetRefused({
      check: name,
      message: name + ' is required.',
    })
  return value
}

function requireAccepted<T>(result: Result<T, EvalTargetRefused>): T {
  if (result.isErr()) throw result.error
  return result.value
}

function stop(error: unknown, stage: string) {
  const reason =
    error instanceof EvalTargetRefused
      ? error.message
      : describeResetError(error).reason + '.'
  process.stderr.write('eval reset stopped (' + stage + '): ' + reason + '\n')
  process.exitCode = 2
}

async function main() {
  let stage = 'target checks'
  let pool: Pool | undefined
  let r2: S3Client | undefined

  const execution = await Result.tryPromise({
    try: async () => {
      const target = requireAccepted(
        await checkResetTarget(env, {
          checkWorkspaces: async (url) => {
            pool ??= new Pool({ connectionString: url })
            return checkOnlyEvalWorkspaces(drizzle(pool, { schema }))
          },
          readHelixMarkers: (url) =>
            readHelixMarkers(
              new Client(url).withApiKey(requiredEnv('EVAL_HELIX_API_KEY')),
            ),
        }),
      )
      stage = 'trial arguments and credentials'
      const { trial, dryRun, seed } = resetArguments()
      if (!pool) throw new Error('Eval database was not opened.')
      const db = drizzle(pool, { schema })
      const helix = new Client(target.helixUrl).withApiKey(
        requiredEnv('EVAL_HELIX_API_KEY'),
      )
      const account = requiredEnv('CLOUDFLARE_ACCOUNT_ID')
      if (!/^[a-f0-9]{32}$/i.test(account)) {
        throw new EvalTargetRefused({
          check: 'r2_account',
          message: 'CLOUDFLARE_ACCOUNT_ID must be a Cloudflare account ID.',
        })
      }
      const storage = new S3Client({
        region: 'auto',
        endpoint: 'https://' + account + '.r2.cloudflarestorage.com',
        forcePathStyle: true,
        credentials: {
          accessKeyId: requiredEnv('EVAL_R2_ACCESS_KEY_ID'),
          secretAccessKey: requiredEnv('EVAL_R2_SECRET_ACCESS_KEY'),
        },
      })
      r2 = storage
      const email = requiredEnv('GARDEN_EVAL_EMAIL')

      stage = 'read reset plan'
      await evalOwnerId(db, email)
      const postgres = await countPostgres(db)
      const graph = await countHelix(helix)
      const buckets = Object.fromEntries(
        await Promise.all(
          target.buckets.map(async (bucket) => [
            bucket,
            await countObjects(storage, bucket),
          ]),
        ),
      )
      if (dryRun) {
        process.stdout.write(
          JSON.stringify({
            mode: 'dry-run',
            trialKey: trial.trialKey,
            wouldDelete: { postgres, helix: graph, r2: buckets },
            wouldSeed: {
              workspaceId: trial.workspaceId,
              slug: trial.workspaceSlug,
              agentId: trial.agentId,
              ownerMembership: 1,
              seed,
            },
          }) + '\n',
        )
        return
      }

      await db.transaction(async (tx) => {
        stage = 'lock and recheck target'
        await lockReset(tx)
        requireAccepted(await checkOnlyEvalWorkspaces(tx))
        requireAccepted(checkHelixMarker(await readHelixMarkers(helix)))
        const owner = await evalOwnerId(tx, email)

        stage = 'wipe Postgres'
        await wipePostgres(tx)

        stage = 'wipe Helix'
        const counts = await dropAllHelix(helix)
        if (Object.values(counts).some((count) => count !== 0))
          throw new Error('Helix wipe left data behind.')
        requireAccepted(checkHelixMarker(await readHelixMarkers(helix)))

        stage = 'wipe R2'
        for (const bucket of target.buckets) {
          await emptyBucket(storage, bucket)
        }

        stage = 'seed Postgres'
        await seedPostgres(tx, trial, owner, seed)
      })

      process.stdout.write(
        JSON.stringify({
          agentId: trial.agentId,
          workspaceId: trial.workspaceId,
          resetStartedAt: new Date(start).toISOString(),
          resetMs: Date.now() - start,
        }) + '\n',
      )
    },
    catch: (error) => error,
  })

  r2?.destroy()
  if (pool) {
    const connection = pool
    const closed = await Result.tryPromise(() => connection.end())
    closed.tapError((error) => stop(error, 'close Postgres connection'))
  }
  execution.tapError((error) => stop(error, stage))
}

await main()
