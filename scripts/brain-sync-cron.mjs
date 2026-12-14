/** Targets that must never run the Brain sync drain on a cron or ticker. */
const NO_DRAIN_TARGETS = ['preview', 'eval']

const CRON_FIELD = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/

/** True for a five-field cron expression of numbers, ranges, steps and `*`. */
export function isFiveFieldCron(value) {
  if (typeof value !== 'string') return false
  const fields = value.trim().split(/\s+/)
  return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field))
}

/**
 * Lists why the per-target Brain sync drain cron or ticker is misconfigured.
 * Every target must choose both values deliberately (null for none), preview
 * and eval must not drain, a ticker needs a cron to re-arm it, alchemy.run.ts
 * must deploy the cron, and the Worker must register the drain job under each
 * cron and arm the ticker from it.
 */
export function brainSyncCronProblems({
  targets,
  alchemySource,
  serverSource,
  registeredCrons,
}) {
  const problems = []
  for (const [key, target] of Object.entries(targets)) {
    if (!Object.hasOwn(target, 'brainSyncCron')) {
      problems.push(`${key} has no brainSyncCron (use null for no drain cron)`)
      continue
    }
    const cron = target.brainSyncCron
    if (cron !== null && !isFiveFieldCron(cron)) {
      problems.push(`${key} brainSyncCron is not a five-field cron: ${cron}`)
    }
    if (NO_DRAIN_TARGETS.includes(key) && cron !== null) {
      problems.push(`${key} must not have a brainSyncCron`)
    }
    if (cron !== null && !registeredCrons.includes(cron)) {
      problems.push(`${key} brainSyncCron ${cron} has no scheduled job`)
    }
    if (!Object.hasOwn(target, 'brainSyncTickSeconds')) {
      problems.push(
        `${key} has no brainSyncTickSeconds (use null for no ticker)`,
      )
      continue
    }
    const tick = target.brainSyncTickSeconds
    if (tick !== null && !(Number.isInteger(tick) && tick > 0)) {
      problems.push(
        `${key} brainSyncTickSeconds is not a positive whole number: ${tick}`,
      )
    }
    if (NO_DRAIN_TARGETS.includes(key) && tick !== null) {
      problems.push(`${key} must not have a brainSyncTickSeconds`)
    }
    if (tick !== null && cron === null) {
      problems.push(`${key} has a ticker but no brainSyncCron to arm it`)
    }
  }
  if (!alchemySource.includes('deployTarget.brainSyncCron')) {
    problems.push('alchemy.run.ts does not deploy deployTarget.brainSyncCron')
  }
  if (!/\bbrainSyncCrons\.map\(/.test(serverSource)) {
    problems.push(
      'apps/web/src/server.ts does not register a job for each brainSyncCron',
    )
  }
  if (!/\bensureBrainSyncTicker\(/.test(serverSource)) {
    problems.push(
      'apps/web/src/server.ts does not arm the Brain sync ticker from the cron',
    )
  }
  return problems
}
