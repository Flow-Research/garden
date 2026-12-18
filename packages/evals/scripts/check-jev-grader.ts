import { z } from 'zod'
import { uploadedBriefAnswerCases } from '../src/graders/chat-task-cases.ts'
import {
  checkChatTaskCodeGate,
  jevVerdict,
} from '../src/graders/chat-task.ts'
import { runJev } from '../src/graders/jev-client.ts'
import { millisecondsSchema } from '../src/promptfoo/nightly-config.ts'

const missingCredential = (
  ['CLOUDFLARE_ACCOUNT_ID', 'EVAL_CLOUDFLARE_AI_TOKEN'] as const
).find((name) => !process.env[name]?.trim())

const credentials = z
  .object({
    accountId: z.string().min(1),
    token: z.string().min(1),
  })
  .safeParse({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    token: process.env.EVAL_CLOUDFLARE_AI_TOKEN,
  })
const deadline = millisecondsSchema.safeParse(
  process.env.GARDEN_EVAL_DEADLINE_MS,
)

if (missingCredential) {
  process.stderr.write(`Missing required variable: ${missingCredential}\n`)
  process.exitCode = 1
} else {
  for (const example of uploadedBriefAnswerCases) {
    const gate = checkChatTaskCodeGate(
      example.answer,
      'Maya Okafor',
      '2026-12-14',
    )
    if (!gate.passed) {
      process.stdout.write(`${example.id} fail\n`)
      continue
    }
    if (!credentials.success) continue

    const result = await runJev({
      accountId: credentials.data.accountId,
      token: credentials.data.token,
      answer: example.answer,
      owner: 'Maya Okafor',
      date: '2026-12-14',
      ...(deadline.success
        ? { signal: AbortSignal.timeout(deadline.data) }
        : {}),
    })
    const verdict = result.match({
      ok: ({ probability }) => jevVerdict(probability),
      err: (error) => `invalid (${error.reason})`,
    })
    process.stdout.write(`${example.id} ${verdict}\n`)
  }
}
