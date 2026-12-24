import { spawn } from 'node:child_process'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Result } from 'better-result'
import {
  checkNightlyBudget,
  nightlyBudgetSchema,
  nightlyEnvironmentSchema,
  readNightlyPlan,
  STEP_MARGIN_MS,
} from '../src/promptfoo/nightly-config.ts'
import { renderNightlySummary } from '../src/promptfoo/nightly-summary.ts'
import { signIn, signOut } from '../src/runner/sign-in.ts'

function runPromptfoo(
  runDir: string,
  cookie: string,
  timeoutMs: number,
  runKey: string,
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    EVAL_NIGHTLY_RUN_DIRECTORY: runDir,
    EVAL_NIGHTLY_RUN_KEY: runKey,
    GARDEN_EVAL_SESSION_COOKIE: cookie,
    PROMPTFOO_CONFIG_DIR: resolve(runDir, 'promptfoo-state'),
    PROMPTFOO_DISABLE_TELEMETRY: '1',
    PROMPTFOO_DISABLE_REMOTE_GENERATION: '1',
    PROMPTFOO_DISABLE_UPDATE: '1',
    PROMPTFOO_EVAL_TIMEOUT_MS: String(timeoutMs),
  }
  delete env.GARDEN_EVAL_PASSWORD
  return new Promise<number>((result) => {
    const child = spawn(
      'promptfoo',
      [
        'eval',
        '--config',
        'promptfooconfig.yaml',
        '--output',
        resolve(runDir, 'promptfoo.json'),
        '--output',
        resolve(runDir, 'promptfoo.html'),
      ],
      {
        cwd: fileURLToPath(new URL('../', import.meta.url)),
        env,
        stdio: 'inherit',
      },
    )
    child.once('error', () => result(2))
    child.once('close', (status) => result(status ?? 2))
  })
}

/** Prints the trial counts and adds them to the GitHub run page. */
async function writeSummary(runDir: string) {
  const report = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      JSON.parse(await readFile(resolve(runDir, 'promptfoo.json'), 'utf8')),
    catch: () => 'Promptfoo did not write a readable report.',
  })
  const summary = report.andThen(renderNightlySummary)
  if (summary.isErr()) return summary
  process.stdout.write(summary.value + '\n')
  const page = process.env.GITHUB_STEP_SUMMARY
  if (!page) return Result.ok()
  return Result.tryPromise({
    try: () => appendFile(page, summary.value),
    catch: () => 'The GitHub run summary could not be written.',
  })
}

async function main() {
  const budget = nightlyBudgetSchema.safeParse(process.env)
  const env = nightlyEnvironmentSchema.safeParse(process.env)
  if (!budget.success || !env.success) {
    process.stderr.write(
      'Nightly eval target, credentials, or deadline configuration was refused.\n',
    )
    return 2
  }
  const fits = (
    await readNightlyPlan({
      workflowPath: fileURLToPath(
        new URL('../../../.github/workflows/evals.yml', import.meta.url),
      ),
      promptfooConfigPath: fileURLToPath(
        new URL('../promptfooconfig.yaml', import.meta.url),
      ),
    })
  ).andThen((plan) => checkNightlyBudget(plan, budget.data))
  if (fits.isErr()) {
    process.stderr.write(fits.error + '\n')
    return 2
  }
  const runDir = fileURLToPath(
    new URL('../../../.artifacts/evals/' + randomUUID() + '/', import.meta.url),
  )
  await mkdir(runDir, { recursive: true, mode: 0o700 })
  const baseUrl = env.data.GARDEN_EVAL_BASE_URL
  const login = await signIn({
    baseUrl,
    email: env.data.GARDEN_EVAL_EMAIL,
    password: env.data.GARDEN_EVAL_PASSWORD,
    deadlineMs: budget.data.EVAL_SIGN_IN_DEADLINE_MS,
  })
  if (login.isErr()) {
    await writeFile(
      resolve(runDir, 'run-error.json'),
      JSON.stringify({
        outcome: 'invalid',
        stage: 'sign-in',
        reason: login.error,
      }),
    )
    process.stderr.write(login.error + '\n')
    return 2
  }

  const runKey =
    process.env.GITHUB_RUN_ID && process.env.GITHUB_RUN_ATTEMPT
      ? process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT
      : 'local-' + randomUUID()
  const evaluation = await Result.tryPromise(() =>
    runPromptfoo(
      runDir,
      login.value,
      budget.data.GARDEN_EVAL_DEADLINE_MS + STEP_MARGIN_MS,
      runKey,
    ),
  )
  // The summary only repeats the report, so a problem here is not a verdict.
  const summary = await writeSummary(runDir)
  if (summary.isErr()) process.stderr.write(summary.error + '\n')
  const logout = await signOut({
    baseUrl,
    cookie: login.value,
    deadlineMs: budget.data.EVAL_SIGN_OUT_DEADLINE_MS,
  })
  if (logout.isErr()) {
    await writeFile(
      resolve(runDir, 'run-error.json'),
      JSON.stringify({
        outcome: 'invalid',
        stage: 'sign-out',
        reason: logout.error,
      }),
    )
    process.stderr.write(logout.error + '\n')
    return 2
  }
  return evaluation.unwrapOr(2)
}

const result = await Result.tryPromise(main)
process.exitCode = result.unwrapOr(2)
if (result.isErr())
  process.stderr.write('The nightly eval runner could not finish.\n')
