import { existsSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Result } from 'better-result'
import { z } from 'zod'
import { chatEvalTasks } from '../examples/chat-tasks.ts'
import {
  cancelledIssueRunTask,
  issueRunEvalTasks,
} from '../examples/issue-run-task.ts'
import { runStatusAnswerTask } from '../examples/run-status-answer-task.ts'
import { evalConfigurationSchema } from '../index.ts'
import { runCancelledIssueRunTask } from '../runner/cancelled-issue-run.ts'
import {
  createInvalidChatTrialReport,
  runChatTask,
} from '../runner/chat-task.ts'
import {
  createInvalidTrialReport,
  createTrialIdentity,
  runIssueRunTask,
} from '../runner/issue-run.ts'
import { runRunStatusAnswerTask } from '../runner/run-status-answer.ts'
import { nightlyBudgetSchema, resetReceiptSchema } from './nightly-config.ts'

const contextSchema = z.object({ vars: z.record(z.string(), z.unknown()) })

function invalid(message: string, taskId?: string) {
  return {
    output: '',
    metadata: {
      garden: {
        taskId,
        outcome: 'invalid',
        invalidReason: 'fixture_setup_failed',
        diagnostic: { message },
        checks: [],
      },
    },
  }
}

/** Exercises each Garden task with the setup created by its own reset. */
export default class GardenProvider {
  id() {
    return 'garden'
  }

  async callApi(
    _prompt: string,
    context: unknown,
    options?: { abortSignal?: AbortSignal },
  ) {
    const parsed = contextSchema.safeParse(context)
    if (!parsed.success)
      return invalid('Promptfoo did not supply Garden trial variables.')
    const vars = parsed.data.vars
    const taskId = typeof vars.taskId === 'string' ? vars.taskId : undefined
    if (typeof vars.resetError === 'string')
      return invalid(vars.resetError, taskId)
    const chat = taskId ? chatEvalTasks.get(taskId) : undefined
    const issue = taskId ? issueRunEvalTasks.get(taskId) : undefined
    const statusAnswer =
      taskId === runStatusAnswerTask.taskId ? runStatusAnswerTask : undefined
    const chatTask = chat?.definition ?? statusAnswer
    const task = chatTask ?? issue
    if (!task) return invalid('Promptfoo named an unknown Garden task.')
    const receipt = resetReceiptSchema.safeParse({
      agentId: vars.agentId,
      workspaceId: vars.workspaceId,
      resetStartedAt: vars.resetStartedAt,
      resetMs: vars.resetMs,
    })
    const repeat = z.number().int().positive().safeParse(vars.repeat)
    const budget = nightlyBudgetSchema.safeParse(process.env)
    const runDir = process.env.EVAL_NIGHTLY_RUN_DIRECTORY
    const sessionCookie = process.env.GARDEN_EVAL_SESSION_COOKIE
    const signal = options?.abortSignal
    if (
      !receipt.success ||
      !repeat.success ||
      !budget.success ||
      !runDir ||
      !sessionCookie ||
      /[\r\n]/.test(sessionCookie) ||
      signal?.aborted
    ) {
      return invalid(
        'Nightly provider setup, reset receipt, or step signal is invalid.',
        taskId,
      )
    }
    const configuration = evalConfigurationSchema.safeParse({
      baseUrl: process.env.GARDEN_EVAL_BASE_URL,
      workspaceId: receipt.data.workspaceId,
      agentId: receipt.data.agentId,
      deadlineMs: Math.min(
        task.deadlineMs ?? Number.POSITIVE_INFINITY,
        budget.data.GARDEN_EVAL_DEADLINE_MS,
      ),
      pollIntervalMs: budget.data.GARDEN_EVAL_POLL_INTERVAL_MS,
    })
    if (!configuration.success)
      return invalid('Garden provider configuration was refused.', taskId)
    const runIssue =
      task.taskId === cancelledIssueRunTask.taskId
        ? runCancelledIssueRunTask
        : runIssueRunTask
    const config = { ...configuration.data, sessionCookie, signal }
    const identity = createTrialIdentity({
      taskId: task.taskId,
      taskVersion: task.version,
      repetition: repeat.data,
    })

    const active = resolve(runDir, 'provider-active')
    const poison = resolve(runDir, 'reset-poisoned')
    const resetActive = resolve(runDir, 'reset-active')
    const result = await Result.tryPromise({
      try: async () => {
        if (existsSync(poison) || existsSync(resetActive)) {
          return invalid('Earlier eval work was not confirmed stopped.', taskId)
        }
        await writeFile(active, task.taskId, { flag: 'wx' })
        if (signal?.aborted || existsSync(poison) || existsSync(resetActive)) {
          await unlink(active)
          return invalid(
            'The step was aborted or earlier eval work is active.',
            taskId,
          )
        }
        const outcome = chatTask
          ? (
              await (chat
                ? runChatTask({ task: chat, identity, config })
                : runRunStatusAnswerTask({ task: chatTask, identity, config }))
            ).match({
              ok: ({ report, response }) => ({
                report,
                output: response,
                unconfirmed: false,
              }),
              err: (error) => ({
                report: createInvalidChatTrialReport({
                  task: chatTask,
                  identity,
                  configuration: configuration.data,
                  error,
                }),
                output: '',
                unconfirmed: error.cleanupUnconfirmed === true,
              }),
            })
          : (await runIssue({ task, identity, config })).match({
              ok: ({ report, cleanupUnconfirmed }) => ({
                report,
                output: '',
                unconfirmed: cleanupUnconfirmed,
              }),
              err: (error) => ({
                report: createInvalidTrialReport({
                  identity,
                  configuration: configuration.data,
                  error,
                }),
                output: '',
                unconfirmed: error.cleanupUnconfirmed === true,
              }),
            })

        if (outcome.unconfirmed) {
          await writeFile(
            poison,
            'Garden trial cleanup could not be confirmed.\n',
          )
        }
        await unlink(active)
        return {
          output: outcome.output,
          metadata: {
            garden: {
              ...outcome.report,
              ...receipt.data,
              cleanupUnconfirmed: outcome.unconfirmed,
            },
          },
        }
      },
      // An unexpected failure after claiming the provider keeps the marker.
      catch: () => 'Garden provider stopped before cleanup could be confirmed.',
    })
    return result.match({
      ok: (report) => report,
      err: (message) => invalid(message, taskId),
    })
  }
}
