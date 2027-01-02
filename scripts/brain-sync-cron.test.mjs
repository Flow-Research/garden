import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brainSyncCronProblems, isFiveFieldCron } from './brain-sync-cron.mjs'

const valid = {
  targets: {
    staging: { brainSyncCron: '* * * * *', brainSyncTickSeconds: 2 },
    dev: { brainSyncCron: '*/30 * * * *', brainSyncTickSeconds: 2 },
    preview: { brainSyncCron: null, brainSyncTickSeconds: null },
    eval: { brainSyncCron: null, brainSyncTickSeconds: null },
  },
  alchemySource: 'crons: [...(deployTarget.brainSyncCron === null ? [] : [x])]',
  serverSource:
    '...Object.fromEntries(brainSyncCrons.map((cron) => [cron, job])); await ensureBrainSyncTicker(env)',
  registeredCrons: ['* * * * *', '*/30 * * * *'],
}

test('accepts the configured targets', () => {
  assert.deepEqual(brainSyncCronProblems(valid), [])
})

test('requires every target to choose a value', () => {
  const targets = {
    ...valid.targets,
    dev: {},
    staging: { brainSyncCron: '* * * * *' },
  }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'staging has no brainSyncTickSeconds (use null for no ticker)',
    'dev has no brainSyncCron (use null for no drain cron)',
  ])
})

test('refuses a drain cron on preview or eval', () => {
  const targets = {
    ...valid.targets,
    preview: { brainSyncCron: '* * * * *', brainSyncTickSeconds: null },
    eval: { brainSyncCron: '*/30 * * * *', brainSyncTickSeconds: null },
  }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'preview must not have a brainSyncCron',
    'eval must not have a brainSyncCron',
  ])
})

test('refuses a ticker on preview or eval, a bad interval, or no cron to arm it', () => {
  const targets = {
    staging: { brainSyncCron: '* * * * *', brainSyncTickSeconds: 0.5 },
    dev: { brainSyncCron: null, brainSyncTickSeconds: 2 },
    preview: { brainSyncCron: null, brainSyncTickSeconds: 2 },
    eval: { brainSyncCron: null, brainSyncTickSeconds: null },
  }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'staging brainSyncTickSeconds is not a positive whole number: 0.5',
    'dev has a ticker but no brainSyncCron to arm it',
    'preview must not have a brainSyncTickSeconds',
    'preview has a ticker but no brainSyncCron to arm it',
  ])
})

test('refuses a value with no scheduled job or an invalid cron', () => {
  const targets = {
    ...valid.targets,
    staging: { brainSyncCron: '*/5 * * * *', brainSyncTickSeconds: 2 },
    dev: { brainSyncCron: 'every minute', brainSyncTickSeconds: 2 },
  }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'staging brainSyncCron */5 * * * * has no scheduled job',
    'dev brainSyncCron is not a five-field cron: every minute',
    'dev brainSyncCron every minute has no scheduled job',
  ])
})

test('refuses a deploy or Worker that ignores the target value', () => {
  assert.deepEqual(
    brainSyncCronProblems({
      ...valid,
      alchemySource: 'crons: []',
      serverSource: '',
    }),
    [
      'alchemy.run.ts does not deploy deployTarget.brainSyncCron',
      'apps/web/src/server.ts does not register a job for each brainSyncCron',
      'apps/web/src/server.ts does not arm the Brain sync ticker from the cron',
    ],
  )
})

test('reads five-field crons only', () => {
  assert.equal(isFiveFieldCron('0 */12 * * *'), true)
  assert.equal(isFiveFieldCron('0 8 * * 1-5'), true)
  assert.equal(isFiveFieldCron('* * * *'), false)
  assert.equal(isFiveFieldCron(null), false)
})
