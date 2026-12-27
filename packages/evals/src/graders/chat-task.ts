import { Result } from 'better-result'
import { z } from 'zod'
import type { TaskDefinition, TrialCheck } from '../index.ts'
import { GardenEvalError } from '../runner/errors.ts'
import { runJev } from './jev-client.ts'

const answerExpectedSchema = z
  .object({ values: z.array(z.string().min(1)).length(2) })
  .strict()
const jevEnvironmentSchema = z.object({
  accountId: z.string().min(1),
  token: z.string().min(1),
})
const calendarDateSchema = z.iso.date()
const englishDateFormatters = ['en-US', 'en-GB'].flatMap((locale) => [
  new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'UTC' }),
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }),
])

export type ChatTaskCheck = TrialCheck

export type ChatTaskCodeGateResult =
  | { passed: true }
  | {
      passed: false
      reason: 'missing_owner' | 'missing_expected_date' | 'other_written_date'
    }

export type JevVerdict = 'pass' | 'fail' | 'unsure'

export function jevVerdict(probability: number): JevVerdict {
  if (probability >= 0.7) return 'pass'
  if (probability <= 0.1) return 'fail'
  return 'unsure'
}

/** Grades a chat task from its response and thread-scoped evidence. */
export function gradeChatTask(input: {
  task: TaskDefinition & { surface: 'chat' }
  threadId: string
  response: string
  deadlineAt: number
  fetch?: typeof fetch
  signal?: AbortSignal
  credentials?: { accountId: string; token: string }
}): Promise<Result<ChatTaskCheck[], GardenEvalError>> {
  return Result.gen(async function* () {
    const checks: ChatTaskCheck[] = []
    for (const criterion of input.task.successCriteria) {
      if (criterion.graderId !== 'chat-answer-includes-fixture-facts') {
        return Result.err(
          new GardenEvalError({
            stage: 'grading',
            code: 'unsupported_grader',
            message: `Garden chat eval does not support grader ${criterion.graderId}.`,
            invalidReason: 'unsupported_environment',
            threadId: input.threadId,
          }),
        )
      }
      const expected = answerExpectedSchema.safeParse(criterion.expected)
      if (!expected.success) return invalidExpected(criterion.graderId)

      const [owner, date] = expected.data.values
      if (!owner || !date) return invalidExpected(criterion.graderId)
      const codeGate = checkChatTaskCodeGate(input.response, owner, date)
      const evidenceReferences = criterion.requiredEvidence.map((source) =>
        evidenceReference(source, input.threadId),
      )
      if (!codeGate.passed) {
        checks.push({
          criterionId: criterion.criterionId,
          passed: false,
          evidenceReferences,
          details: { kind: 'code_gate_rejected', reason: codeGate.reason },
        })
        continue
      }

      const environment = jevEnvironmentSchema.safeParse(
        input.credentials ?? {
          accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
          token: process.env.EVAL_CLOUDFLARE_AI_TOKEN,
        },
      )
      const jevCheck: ChatTaskCheck = {
        criterionId: criterion.criterionId,
        passed: false,
        evidenceReferences,
        details: {
          kind: 'jev_unavailable',
          reason: 'request_failed',
        },
      }
      if (!environment.success) {
        return unavailableError({
          message: 'Jev grader credentials are missing or invalid.',
          threadId: input.threadId,
          check: {
            ...jevCheck,
            details: { kind: 'jev_unavailable', reason: 'missing_credentials' },
          },
        })
      }

      const remainingMs = input.deadlineAt - Date.now()
      if (remainingMs <= 0) {
        return unavailableError({
          message: 'The eval deadline expired before Jev grading.',
          threadId: input.threadId,
          check: {
            ...jevCheck,
            details: { kind: 'jev_unavailable', reason: 'deadline_expired' },
          },
        })
      }
      const timeout = AbortSignal.timeout(remainingMs)
      const signal = input.signal
        ? AbortSignal.any([input.signal, timeout])
        : timeout
      const jevResult = await runJev({
        accountId: environment.data.accountId,
        token: environment.data.token,
        answer: input.response,
        owner,
        date,
        fetch: input.fetch,
        signal,
      })
      const evaluation = yield* jevResult.mapError((error) => {
        const details = {
          kind: 'jev_unavailable' as const,
          reason: error.reason,
          ...(error.modelVersion ? { modelVersion: error.modelVersion } : {}),
          ...(error.probability !== undefined
            ? { probability: error.probability }
            : {}),
        }
        return new GardenEvalError({
          stage: 'grading',
          code: error.reason,
          message: error.message,
          invalidReason: 'grader_unavailable',
          threadId: input.threadId,
          checks: [{ ...jevCheck, details }],
        })
      })

      const checkDetails = {
        kind: 'jev_scored' as const,
        probability: evaluation.probability,
        modelVersion: evaluation.modelVersion,
      }
      const verdict = jevVerdict(evaluation.probability)
      if (verdict === 'pass') {
        checks.push({
          criterionId: criterion.criterionId,
          passed: true,
          evidenceReferences,
          details: checkDetails,
        })
        continue
      }
      if (verdict === 'fail') {
        checks.push({
          criterionId: criterion.criterionId,
          passed: false,
          evidenceReferences,
          details: checkDetails,
        })
        continue
      }

      return Result.err(
        new GardenEvalError({
          stage: 'grading',
          code: 'grader_unsure',
          message: 'The Jev score fell between the pass and fail thresholds.',
          invalidReason: 'grader_unsure',
          threadId: input.threadId,
          checks: [
            {
              criterionId: criterion.criterionId,
              passed: false,
              evidenceReferences,
              details: checkDetails,
            },
          ],
        }),
      )
    }
    return Result.ok(checks)
  })
}

/** Checks required brief facts before the external grader call. */
export function checkChatTaskCodeGate(
  response: string,
  owner: string,
  expectedDate: string,
): ChatTaskCodeGateResult {
  if (!includesExpectedOwner(response, owner)) {
    return { passed: false, reason: 'missing_owner' }
  }
  const dateResult = checkExpectedDate(response, expectedDate)
  if (dateResult === 'missing') {
    return { passed: false, reason: 'missing_expected_date' }
  }
  if (dateResult === 'other-date') {
    return { passed: false, reason: 'other_written_date' }
  }
  return { passed: true }
}

function includesExpectedOwner(response: string, expected: string): boolean {
  const text = response.toLocaleLowerCase()
  const value = expected.toLocaleLowerCase()
  const index = text.indexOf(value)
  if (index < 0) return false
  const before = text.slice(Math.max(0, index - 24), index)
  const after = text.slice(index + value.length, index + value.length + 32)
  return !(
    /\b(?:not|isn't|is not|never|wrong|incorrect)\b[^.!?]*$/.test(before) ||
    /^\s+(?:is\s+)?(?:not|wrong|incorrect)\b/.test(after) ||
    /\bnot\s+(?:the\s+)?owner\b/.test(after)
  )
}

function checkExpectedDate(
  response: string,
  expected: string,
): 'match' | 'missing' | 'other-date' {
  const calendarDate = calendarDateSchema.safeParse(expected)
  if (!calendarDate.success) return 'missing'

  const date = new Date(`${calendarDate.data}T00:00:00Z`)
  const equivalents = [
    calendarDate.data,
    ...englishDateFormatters.map((formatter) => formatter.format(date)),
  ]
  const normalizedResponse = ` ${normalizeDateText(response)} `
  const expectedDates = new Set(equivalents.map(normalizeDateText))
  const month =
    '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
  const writtenDate = new RegExp(
    `\\b(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+\\d{1,2}\\s+\\d{4}|${month}\\s+\\d{1,2}\\s+\\d{4}|\\d{1,2}\\s+${month}\\s+\\d{4})\\b`,
    'gi',
  )
  if (
    [...normalizedResponse.matchAll(writtenDate)].some(
      (match) => !expectedDates.has(match[0].trim()),
    )
  ) {
    return 'other-date'
  }
  return equivalents.some((equivalent) =>
    normalizedResponse.includes(` ${normalizeDateText(equivalent)} `),
  )
    ? 'match'
    : 'missing'
}

/** Ignores punctuation, whitespace, and English ordinal suffixes in dates. */
function normalizeDateText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/g, '$1')
    .replace(/[^\p{L}\p{N}-]+/gu, ' ')
    .trim()
}

function evidenceReference(
  source: TaskDefinition['successCriteria'][number]['requiredEvidence'][number],
  threadId: string,
): string {
  return `${source}:${threadId}`
}

function unavailableError(input: {
  message: string
  threadId: string
  check: ChatTaskCheck
}): Result<never, GardenEvalError> {
  return Result.err(
    new GardenEvalError({
      stage: 'grading',
      code: 'grader_unavailable',
      message: input.message,
      invalidReason: 'grader_unavailable',
      threadId: input.threadId,
      checks: [input.check],
    }),
  )
}

function invalidExpected(graderId: string): Result<never, GardenEvalError> {
  return Result.err(
    new GardenEvalError({
      stage: 'grading',
      code: 'invalid_criterion',
      message: `Garden chat task has invalid expected values for ${graderId}.`,
      invalidReason: 'grader_execution_failed',
    }),
  )
}
