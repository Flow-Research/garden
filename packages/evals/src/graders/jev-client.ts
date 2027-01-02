import { Result, TaggedError } from 'better-result'
import { z } from 'zod'

const expectedJevModelVersion = 'jev-1.13.0'

const jevResponseSchema = z.object({
  result: z.object({
    state: z.literal('Completed'),
    result: z.object({
      model: z.string().min(1),
      answers: z.object({
        states_both_facts: z.object({
          type: z.literal('noul'),
          noul: z.number().min(0).max(1),
        }),
      }),
    }),
  }),
})

export type JevEvaluation = {
  probability: number
  modelVersion: string
}

export type JevClientFailureReason =
  | 'request_failed'
  | 'http_error'
  | 'invalid_response'
  | 'model_version_mismatch'

/** Carries only safe Jev failure details into the trial report. */
export class JevClientError extends TaggedError('JevClientError')<{
  reason: JevClientFailureReason
  message: string
  modelVersion?: string
  probability?: number
}>() {}

/** Calls Jev and validates its version and typed answer before grading. */
export function runJev(input: {
  accountId: string
  token: string
  answer: string
  owner: string
  date: string
  fetch?: typeof fetch
  signal?: AbortSignal
}): Promise<Result<JevEvaluation, JevClientError>> {
  const endpoint = new URL(
    `/client/v4/accounts/${encodeURIComponent(input.accountId)}/ai/run`,
    'https://api.cloudflare.com',
  )

  return Result.gen(async function* () {
    const response = yield* Result.await(
      Result.tryPromise({
        try: () =>
          (input.fetch ?? fetch)(endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: input.signal,
            headers: {
              authorization: `Bearer ${input.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: 'typesafe/jev',
              input: {
                state: { answer: input.answer },
                questions: {
                  states_both_facts: {
                    type: 'noul',
                    instructions: `Does the answer plainly state that ${input.owner} owns the project and that its launch, also called go-live or release, is ${input.date}? Decide false if either fact is missing, wrong, hedged or contradicted; if ${input.date} is for something other than the launch; or if the launch was cancelled or moved. Decide true only when both facts are plainly stated and no other launch date is given.`,
                    criteria: {
                      true: 'Both facts are plainly stated, and no other launch date is given.',
                      false:
                        'A fact is missing, wrong, hedged or contradicted; the date is for something other than the launch; or the launch was cancelled or moved.',
                    },
                  },
                },
              },
            }),
          }),
        catch: () =>
          new JevClientError({
            reason: 'request_failed',
            message: 'The Jev request failed or timed out.',
          }),
      }),
    )

    if (!response.ok) {
      return Result.err(
        new JevClientError({
          reason: 'http_error',
          message: `The Jev service returned HTTP ${response.status}.`,
        }),
      )
    }

    const payload: unknown = yield* Result.await(
      Result.tryPromise({
        try: () => response.json(),
        catch: () =>
          new JevClientError({
            reason: 'invalid_response',
            message: 'The Jev service returned invalid JSON.',
          }),
      }),
    )
    const parsed = jevResponseSchema.safeParse(payload)
    if (!parsed.success) {
      return Result.err(
        new JevClientError({
          reason: 'invalid_response',
          message: 'The Jev service returned an unexpected response shape.',
        }),
      )
    }

    const modelVersion = parsed.data.result.result.model
    const probability = parsed.data.result.result.answers.states_both_facts.noul
    if (modelVersion !== expectedJevModelVersion) {
      return Result.err(
        new JevClientError({
          reason: 'model_version_mismatch',
          message: 'The Jev service returned an unexpected model version.',
          modelVersion,
          probability,
        }),
      )
    }

    return Result.ok({ modelVersion, probability })
  })
}
