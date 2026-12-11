import assert from 'node:assert/strict'
import { it } from 'node:test'
import { runResetProcess } from './reset-process.ts'

const fakeReceipt = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  agentId: '00000000-0000-4000-8000-000000000002',
  resetStartedAt: '2026-01-01T00:00:00.000Z',
  resetMs: 21,
}

it('accepts validated stdout only after a reset exits successfully', async () => {
  const result = await runResetProcess({
    cwd: process.cwd(),
    args: [
      '-e',
      'console.log(' + JSON.stringify(JSON.stringify(fakeReceipt)) + ')',
    ],
    deadlineMs: 2000,
  })
  assert.deepEqual(result, { kind: 'completed', receipt: fakeReceipt })
})

it('cleans up a reset and its child process before returning a timeout', async () => {
  const result = await runResetProcess({
    cwd: process.cwd(),
    args: [
      '-e',
      [
        "const { spawn } = require('node:child_process')",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])",
        "process.on('SIGTERM', () => child.once('exit', () => process.exit(0)))",
        'setInterval(() => {}, 1000)',
      ].join(';'),
    ],
    deadlineMs: 350,
    termGraceMs: 1000,
    exitWaitMs: 500,
  })
  assert.equal(result.kind, 'failed')
})

it('reports unconfirmed cleanup if the group cannot be confirmed gone', async (t) => {
  const kill = process.kill.bind(process)
  t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | 0) =>
    signal === 0 ? true : kill(pid, signal),
  )
  const result = await runResetProcess({
    cwd: process.cwd(),
    args: ['-e', 'setInterval(() => {}, 1000)'],
    deadlineMs: 100,
    termGraceMs: 10,
    exitWaitMs: 10,
  })
  assert.equal(result.kind, 'unconfirmed')
})

it('reports the reset producer’s classified mixed-case stage without forwarding other stderr', async () => {
  const result = await runResetProcess({
    cwd: process.cwd(),
    args: [
      '-e',
      "console.error('unclassified output'); console.error('eval reset stopped (target checks): error at postgresql://secret.example.test'); console.error('eval reset stopped (wipe R2): storage access denied.'); process.exitCode = 2",
    ],
    deadlineMs: 2000,
  })
  assert.deepEqual(result, {
    kind: 'failed',
    message: 'eval reset stopped (wipe R2): storage access denied.',
  })
})
