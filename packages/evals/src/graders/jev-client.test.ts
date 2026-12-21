import assert from 'node:assert/strict'
import { it } from 'node:test'
import { runJev } from './jev-client.ts'
import { jevResponseFixture } from './jev-response.fixture.ts'

function fakeFetch(input: {
  model?: string
  probability?: number
  body?: unknown
  status?: number
}) {
  let captured: { url: URL; init: RequestInit } | undefined
  const fetcher: typeof fetch = async (url, init) => {
    captured = { url: new URL(String(url)), init: init ?? {} }
    return new Response(
      JSON.stringify(
        input.body ?? {
          ...jevResponseFixture,
          result: {
            ...jevResponseFixture.result,
            result: {
              ...jevResponseFixture.result.result,
              model: input.model ?? jevResponseFixture.result.result.model,
              answers: {
                ...jevResponseFixture.result.result.answers,
                states_both_facts: {
                  ...jevResponseFixture.result.result.answers.states_both_facts,
                  noul: input.probability ?? 0.9,
                },
              },
            },
          },
        },
      ),
      { status: input.status ?? 200 },
    )
  }
  return { fetcher, captured: () => captured }
}

const baseInput = {
  accountId: 'account-test',
  token: 'token-test',
  answer: 'Maya Okafor owns Lark, launching December 14, 2026.',
  owner: 'Maya Okafor',
  date: '2026-12-14',
}

it('sends the typed Jev request and returns a passing score', async () => {
  const fake = fakeFetch({ probability: 0.9 })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  assert.deepEqual(result.unwrap(), {
    probability: 0.9,
    modelVersion: 'jev-1.13.0',
  })
  const request = fake.captured()
  assert.ok(request)
  assert.equal(request.init.method, 'POST')
  assert.equal(
    new Headers(request.init.headers).get('authorization'),
    'Bearer token-test',
  )
  assert.equal(request.url.pathname, '/client/v4/accounts/account-test/ai/run')
  const instructions =
    'Does the answer plainly state that Maya Okafor owns the project and that its launch, also called go-live or release, is 2026-12-14? Decide false if either fact is missing, wrong, hedged or contradicted; if 2026-12-14 is for something other than the launch; or if the launch was cancelled or moved. Decide true only when both facts are plainly stated and no other launch date is given.'
  assert.equal(
    String(request.init.body),
    JSON.stringify({
      model: 'typesafe/jev',
      input: {
        state: { answer: baseInput.answer },
        questions: {
          states_both_facts: {
            type: 'noul',
            instructions,
            criteria: {
              true: 'Both facts are plainly stated, and no other launch date is given.',
              false:
                'A fact is missing, wrong, hedged or contradicted; the date is for something other than the launch; or the launch was cancelled or moved.',
            },
          },
        },
      },
    }),
  )
})

it('returns a valid low score for a failing answer', async () => {
  const fake = fakeFetch({ probability: 0.03 })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  assert.equal(result.unwrap().probability, 0.03)
})

it('returns a safe error on an HTTP failure', async () => {
  const fake = fakeFetch({ status: 503, body: { secret: 'never logged' } })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  const error = result.match({
    ok: () => assert.fail('Expected the HTTP error.'),
    err: (value) => value,
  })
  assert.equal(error.reason, 'http_error')
})

it('rejects a Jev model version that differs from the pinned version', async () => {
  const fake = fakeFetch({ model: 'jev-1.14.0', probability: 0.9 })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  const error = result.match({
    ok: () => assert.fail('Expected the version mismatch.'),
    err: (value) => value,
  })
  assert.equal(error.reason, 'model_version_mismatch')
  assert.equal(error.modelVersion, 'jev-1.14.0')
  assert.equal(error.probability, 0.9)
})

it('rejects a response with an unexpected shape', async () => {
  const fake = fakeFetch({
    body: {
      result: {
        model: 'jev-1.13.0',
        answers: jevResponseFixture.result.result.answers,
      },
    },
  })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  const error = result.match({
    ok: () => assert.fail('Expected the invalid response.'),
    err: (value) => value,
  })
  assert.equal(error.reason, 'invalid_response')
})

it('parses the captured Jev response', async () => {
  const fake = fakeFetch({ body: jevResponseFixture })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  assert.deepEqual(result.unwrap(), {
    probability: 0.8,
    modelVersion: 'jev-1.13.0',
  })
})

it('rejects a Jev response that is not completed', async () => {
  const fake = fakeFetch({
    body: {
      ...jevResponseFixture,
      result: { ...jevResponseFixture.result, state: 'Running' },
    },
  })
  const result = await runJev({ ...baseInput, fetch: fake.fetcher })

  const error = result.match({
    ok: () => assert.fail('Expected the invalid response.'),
    err: (value) => value,
  })
  assert.equal(error.reason, 'invalid_response')
})
