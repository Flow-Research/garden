import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { Result } from 'better-result'
import {
  RESET_EXIT_WAIT_MS,
  RESET_TERM_GRACE_MS,
  resetReceiptSchema,
} from './nightly-config.ts'

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  return Result.try({
    try: () => {
      process.kill(-pid, signal)
      return 'present' as const
    },
    catch: (error) => error,
  }).match({
    ok: (status) => status,
    err: (error) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ESRCH'
        ? ('gone' as const)
        : ('unknown' as const),
  })
}

async function waitForGroup(pid: number, deadlineMs: number) {
  const until = Date.now() + deadlineMs
  while (signalGroup(pid, 0) === 'present' && Date.now() < until) {
    await sleep(Math.min(50, Math.max(0, until - Date.now())))
  }
  return signalGroup(pid, 0) === 'gone'
}

const parseReceipt = (stdout: string) =>
  Result.try(() => JSON.parse(stdout) as unknown).andThen((data) => {
    const parsed = resetReceiptSchema.safeParse(data)
    return parsed.success
      ? Result.ok(parsed.data)
      : Result.err('Invalid reset receipt.')
  })

/** Runs a reset in its own process group and proves that the group has exited. */
export async function runResetProcess(input: {
  args: string[]
  cwd: string
  deadlineMs: number
  termGraceMs?: number
  exitWaitMs?: number
}) {
  const env = { ...process.env }
  delete env.GARDEN_EVAL_PASSWORD
  delete env.GARDEN_EVAL_SESSION_COOKIE
  const child = spawn(process.execPath, input.args, {
    cwd: input.cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-4096)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096)
  })
  const closed = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', resolve)
  })
  const timer = new AbortController()
  const outcome = await Promise.race([
    closed.then((status) => ({ kind: 'exited' as const, status })),
    sleep(
      input.deadlineMs,
      { kind: 'timed_out' as const },
      { signal: timer.signal },
    ),
  ]).finally(() => timer.abort())

  const pid = child.pid
  if (pid === undefined)
    return {
      kind: 'failed' as const,
      message: 'Could not start the eval reset.',
    }
  if (outcome.kind === 'timed_out' || signalGroup(pid, 0) !== 'gone') {
    signalGroup(pid, 'SIGTERM')
    if (!(await waitForGroup(pid, input.termGraceMs ?? RESET_TERM_GRACE_MS))) {
      signalGroup(pid, 'SIGKILL')
      if (!(await waitForGroup(pid, input.exitWaitMs ?? RESET_EXIT_WAIT_MS))) {
        return { kind: 'unconfirmed' as const }
      }
    }
    return {
      kind: 'failed' as const,
      message:
        'The eval reset exceeded its deadline or left a child process running.',
    }
  }

  if (outcome.status !== 0) {
    // Only the reset's classified diagnostic is safe to surface to Promptfoo.
    const message = stderr
      .split('\n')
      .find(
        (line) =>
          line ===
            'eval reset stopped (target checks): EVAL_DATABASE_URL must use postgres:// or postgresql://.' ||
          /^eval reset stopped \((?:target checks|trial arguments and credentials|read reset plan|lock and recheck target|wipe Postgres|wipe Helix|wipe R2|seed Postgres|close Postgres connection)\): [\w .,+:()-]{1,220}$/.test(
            line,
          ),
      )
    return {
      kind: 'failed' as const,
      message: message ?? 'Eval reset exited unsuccessfully.',
    }
  }

  const receipt = parseReceipt(stdout)
  if (receipt.isErr()) {
    return {
      kind: 'failed' as const,
      message: 'Eval reset did not return a valid receipt.',
    }
  }
  return { kind: 'completed' as const, receipt: receipt.value }
}
