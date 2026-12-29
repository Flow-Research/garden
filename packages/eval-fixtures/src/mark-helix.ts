import { Client } from '@helix-db/helix-db'
import { Result } from 'better-result'
import { helixUrlRefusal } from '../../../deploy-targets.mjs'
import { EvalTargetRefused } from './database-identity.ts'
import { evalTarget } from './eval-target.ts'
import { addHelixMarker, countHelix, readHelixMarkers } from './helix-wipe.ts'
import { describeResetError } from './reset-error.ts'
import { checkHelixMarker } from './reset-guards.ts'

const result = await Result.tryPromise({
  try: async () => {
    const url = process.env.EVAL_HELIX_URL
    const key = process.env.EVAL_HELIX_API_KEY
    if (!url || !key?.trim()) {
      throw new EvalTargetRefused({
        check: 'helix_credentials',
        message: 'Set EVAL_HELIX_URL and EVAL_HELIX_API_KEY.',
      })
    }
    const refusal = helixUrlRefusal(url, evalTarget.helixHostSha256)
    if (refusal) {
      throw new EvalTargetRefused({
        check: 'helix_url',
        message: 'EVAL_HELIX_URL ' + refusal + '.',
      })
    }

    const client = new Client(url).withApiKey(key)
    const markers = await readHelixMarkers(client)
    if (markers.length !== 0) return checkHelixMarker(markers)

    const counts = await countHelix(client)
    if (Object.values(counts).some((count) => count !== 0)) {
      throw new EvalTargetRefused({
        check: 'helix_empty',
        message: 'The eval Helix graph must be empty before adding its marker.',
      })
    }
    await addHelixMarker(client)
    return checkHelixMarker(await readHelixMarkers(client))
  },
  catch: (error) => error,
})
result
  .andThen((verdict) => verdict)
  .match({
    ok: () => {
      process.stdout.write('eval Helix marker verified\n')
    },
    err: (error) => {
      const reason =
        error instanceof EvalTargetRefused
          ? error.message
          : describeResetError(error).reason
      process.stderr.write('eval Helix marker refused: ' + reason + '\n')
      process.exitCode = 2
    },
  })
