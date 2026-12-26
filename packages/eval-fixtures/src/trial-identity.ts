import { createHash, randomBytes } from 'node:crypto'
import { EVAL_WORKSPACE_SLUG_PREFIX } from '../../../deploy-targets.mjs'

const NAMESPACE = Buffer.from('612dbdaf166642cd82d21124165e179b', 'hex')

function uuidV5(name: string) {
  const hash = createHash('sha1').update(NAMESPACE).update(name).digest('hex')
  const variant = (Number.parseInt(hash[16] ?? '0', 16) & 0x3) | 0x8
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '5' + hash.slice(13, 16),
    variant.toString(16) + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-')
}

/** Gives a run attempt its own trial IDs while allowing explicit reproduction. */
export function trialIdentity(runKey: string, taskId: string, repeat: number) {
  const trialKey = [runKey, taskId, repeat].join(':')
  const workspaceId = uuidV5('workspace:' + trialKey)
  return {
    trialKey,
    workspaceId,
    agentId: uuidV5('agent:' + trialKey),
    workspaceSlug: EVAL_WORKSPACE_SLUG_PREFIX + workspaceId.slice(0, 8),
  }
}

/** Separates local runs and each GitHub Actions run attempt. */
export function defaultRunKey(env: NodeJS.ProcessEnv) {
  const { GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = env
  if (GITHUB_RUN_ID && GITHUB_RUN_ATTEMPT) {
    return GITHUB_RUN_ID + '-' + GITHUB_RUN_ATTEMPT
  }
  return (
    'local-' + new Date().toISOString() + '-' + randomBytes(4).toString('hex')
  )
}
