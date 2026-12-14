import assert from 'node:assert/strict'
import { test } from 'node:test'
import { brainSyncCronProblems, isFiveFieldCron } from './brain-sync-cron.mjs'

const valid = {
  targets: {
    staging: { brainSyncCron: '* * * * *' },
    dev: { brainSyncCron: '*/30 * * * *' },
    preview: { brainSyncCron: null },
    eval: { brainSyncCron: null },
  },
  alchemySource: 'crons: [...(deployTarget.brainSyncCron === null ? [] : [x])]',
  serverSource:
    '...Object.fromEntries(brainSyncCrons.map((cron) => [cron, job]))',
  registeredCrons: ['* * * * *', '*/30 * * * *'],
}

test('accepts the configured targets', () => {
  assert.deepEqual(brainSyncCronProblems(valid), [])
})

test('requires every target to choose a value', () => {
  const targets = { ...valid.targets, dev: {} }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'dev has no brainSyncCron (use null for no drain cron)',
  ])
})

test('refuses a drain cron on preview or eval', () => {
  const targets = {
    ...valid.targets,
    preview: { brainSyncCron: '* * * * *' },
    eval: { brainSyncCron: '*/30 * * * *' },
  }
  assert.deepEqual(brainSyncCronProblems({ ...valid, targets }), [
    'preview must not have a brainSyncCron',
    'eval must not have a brainSyncCron',
  ])
})

test('refuses a value with no scheduled job or an invalid cron', () => {
  const targets = {
    ...valid.targets,
    staging: { brainSyncCron: '*/5 * * * *' },
    dev: { brainSyncCron: 'every minute' },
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
    ],
  )
})

test('reads five-field crons only', () => {
  assert.equal(isFiveFieldCron('0 */12 * * *'), true)
  assert.equal(isFiveFieldCron('0 8 * * 1-5'), true)
  assert.equal(isFiveFieldCron('* * * *'), false)
  assert.equal(isFiveFieldCron(null), false)
})
