import { existsSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Result } from 'better-result'
import { chatEvalTasks } from '../examples/chat-tasks.ts'
import { issueRunEvalTasks } from '../examples/issue-run-task.ts'
import type { TaskDefinition } from '../index.ts'
import {
  nightlyBudgetSchema,
  nightlyTestVarsSchema,
  STEP_MARGIN_MS,
} from './nightly-config.ts'
import { runResetProcess } from './reset-process.ts'

type HookContext = { test: { vars?: Record<string, unknown> } }

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))

/** Builds the reset command, with the starting state the task asks for. */
export function resetCommand(input: {
  task: TaskDefinition
  runKey: string
  repeat: number
}) {
  const { seed } = input.task.fixture
  return [
    '--import',
    'tsx',
    'packages/eval-fixtures/src/reset.ts',
    '--run-key',
    input.runKey,
    '--task',
    input.task.taskId,
    '--repeat',
    String(input.repeat),
    ...(seed ? ['--seed', seed] : []),
  ]
}

/** Returns per-trial reset evidence or a reportable failure without throwing into Promptfoo. */
export async function beforeEach({ test }: HookContext) {
  const failure = (resetError: string) => ({
    test: { ...test, vars: { ...test.vars, resetError } },
  })
  const runDir = process.env.EVAL_NIGHTLY_RUN_DIRECTORY
  const runKey = process.env.EVAL_NIGHTLY_RUN_KEY
  const parsed = nightlyTestVarsSchema.safeParse(test.vars)
  const budget = nightlyBudgetSchema.safeParse(process.env)
  if (
    !runDir ||
    !runKey ||
    !parsed.success ||
    !budget.success ||
    Number(process.env.PROMPTFOO_EVAL_TIMEOUT_MS) !==
      budget.data.GARDEN_EVAL_DEADLINE_MS + STEP_MARGIN_MS
  ) {
    return failure('Nightly reset setup or deadlines are invalid.')
  }
  const taskId = parsed.data.taskId
  const task =
    chatEvalTasks.get(taskId)?.definition ?? issueRunEvalTasks.get(taskId)
  if (!task) return failure('Promptfoo named an unknown Garden task.')
  const lock = resolve(runDir, 'reset-active')
  const poison = resolve(runDir, 'reset-poisoned')
  const provider = resolve(runDir, 'provider-active')
  const result = await Result.tryPromise({
    try: async () => {
      if (existsSync(poison) || existsSync(lock) || existsSync(provider)) {
        await writeFile(
          poison,
          'Cleanup of earlier eval work could not be confirmed.\n',
        )
        return failure(
          'Run stopped because cleanup of earlier eval work could not be confirmed.',
        )
      }

      await writeFile(lock, taskId, { flag: 'wx' })
      if (existsSync(provider) || existsSync(poison)) {
        await writeFile(
          poison,
          'Earlier eval work was still active before reset.\n',
        )
        return failure(
          'Run stopped before reset because earlier eval work may still be active.',
        )
      }
      const repeatsFile = resolve(runDir, 'repeat-' + taskId)
      const repeat = existsSync(repeatsFile)
        ? Number(await readFile(repeatsFile, 'utf8')) + 1
        : 1
      if (!Number.isSafeInteger(repeat) || repeat < 1)
        return failure('Invalid trial repeat counter.')
      await writeFile(repeatsFile, String(repeat))
      const reset = await runResetProcess({
        cwd: repoRoot,
        args: resetCommand({ task, runKey, repeat }),
        deadlineMs: budget.data.EVAL_RESET_DEADLINE_MS,
      })
      if (reset.kind === 'unconfirmed') {
        await writeFile(poison, 'The reset process group did not exit.\n')
        return failure(
          'Run stopped because the reset process group did not exit.',
        )
      }
      await unlink(lock)
      if (reset.kind === 'failed') return failure(reset.message)
      return {
        test: { ...test, vars: { ...test.vars, ...reset.receipt, repeat } },
      }
    },
    catch: () => 'Could not prepare or confirm cleanup of the eval reset.',
  })

  return result.match({ ok: (outcome) => outcome, err: failure })
}
