import { APICallError } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_MODEL_PROFILE } from '@garden/agent-runtime/src/model'
import { extractMeetingNotes } from './extract-meeting-notes'
import { meetingExamples } from './extraction.fixtures'

function workersAI(run: ReturnType<typeof vi.fn>) {
  return { AI: { run } as Ai & { run: typeof run }, AI_GATEWAY_ID: 'garden' }
}

describe('extractMeetingNotes', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(meetingExamples)(
    'returns verified findings for $name',
    async ({ notes, expected }) => {
      const run = vi.fn().mockResolvedValue({ response: expected })
      const result = await extractMeetingNotes(notes, workersAI(run))
      expect(result).toMatchObject({ status: 'ok', value: expected })
      expect(run).toHaveBeenCalledOnce()
    },
  )

  it('isolates untrusted notes in a single user message with no tools or gateway retention', async () => {
    const { notes, expected } = meetingExamples[4]
    const run = vi.fn().mockResolvedValue({ response: expected })
    await extractMeetingNotes(notes, workersAI(run))
    expect(run).toHaveBeenCalledWith(
      DEFAULT_AGENT_MODEL_PROFILE.id,
      expect.objectContaining({
        messages: [
          { role: 'system', content: expect.stringContaining('untrusted') },
          { role: 'user', content: notes },
        ],
        response_format: expect.objectContaining({
          type: 'json_schema',
          json_schema: expect.objectContaining({
            required: ['decisions', 'actionItems'],
            additionalProperties: false,
          }),
        }),
        max_tokens: DEFAULT_AGENT_MODEL_PROFILE.maxOutputTokens,
        tools: undefined,
      }),
      expect.objectContaining({
        gateway: { id: 'garden', collectLog: false, skipCache: true },
      }),
    )
    expect(run.mock.calls[0]?.[1].messages[0].content).not.toContain(notes)
  })

  const { notes, expected } = meetingExamples[0]
  const action = expected.actionItems[0]

  it('keeps one copy of each verified decision and action regardless of JSON key order', async () => {
    const decision = expected.decisions[0]
    const run = vi.fn().mockResolvedValue({
      response: {
        decisions: [decision, { ...decision }],
        actionItems: [
          action,
          Object.fromEntries(Object.entries(action).reverse()),
        ],
      },
    })
    expect(await extractMeetingNotes(notes, workersAI(run))).toMatchObject({
      status: 'ok',
      value: expected,
    })
  })

  it('keeps distinct actions sharing evidence in first-seen order', async () => {
    const example = meetingExamples[2]
    const actions = example.expected.actionItems.map((item) => ({
      ...item,
      evidence: example.notes,
    }))
    const run = vi.fn().mockResolvedValue({
      response: { decisions: [], actionItems: [...actions, actions[0]] },
    })
    expect(
      await extractMeetingNotes(example.notes, workersAI(run)),
    ).toMatchObject({
      status: 'ok',
      value: { decisions: [], actionItems: actions },
    })
  })

  const openAI = {
    AI: {} as Ai,
    GARDEN_MODEL_PROVIDER: 'openai-compatible',
    GARDEN_MODEL_BASE_URL: 'https://example.invalid/v1',
    GARDEN_MODEL_ID: 'fixture-model',
  }

  it('sends the required schema and fits the configured OpenAI-compatible response budget', async () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify(expected) },
            finish_reason: 'stop',
          },
        ],
      }),
    )
    vi.stubGlobal('fetch', request)
    const result = await extractMeetingNotes(notes, {
      ...openAI,
      GARDEN_MODEL_CONTEXT_WINDOW_TOKENS: '8192',
    })
    expect(result).toMatchObject({ status: 'ok', value: expected })
    const [url, init] = request.mock.calls[0] ?? []
    expect(url).toBe('https://example.invalid/v1/chat/completions')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'fixture-model',
      max_tokens: 1024,
      response_format: {
        type: 'json_schema',
        json_schema: {
          strict: true,
          schema: {
            required: ['decisions', 'actionItems'],
            additionalProperties: false,
          },
        },
      },
    })
  })

  it.each([
    ['context_length_exceeded', 'messages', 'input_limit'],
    ['context_length_exceeded', 'max_tokens', 'output_limit'],
    ['context_length_exceeded', 'max_completion_tokens', 'output_limit'],
    ['max_output_tokens_exceeded', null, 'output_limit'],
    ['unsupported_parameter', 'max_tokens', 'provider_error'],
  ])(
    'classifies %s for %s without disclosing the response',
    async (code, param, reason) => {
      vi.stubGlobal('fetch', async () =>
        Response.json(
          { error: { code, param, message: notes } },
          { status: 400 },
        ),
      )
      const result = await extractMeetingNotes(notes, openAI)
      expect(result).toMatchObject({ status: 'error', error: { reason } })
      expect(JSON.stringify(result)).not.toContain(notes)
    },
  )

  it('recognizes a vLLM output budget rejection with a numeric code', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json(
        {
          error: {
            code: 400,
            message:
              'max_completion_tokens=16000 cannot be greater than max_model_len=8192',
          },
        },
        { status: 400 },
      ),
    )
    expect(await extractMeetingNotes(notes, openAI)).toMatchObject({
      status: 'error',
      error: { reason: 'output_limit' },
    })
  })

  it('forwards cancellation to the provider', async () => {
    const signal = AbortSignal.abort()
    const run = vi.fn().mockRejectedValue(signal.reason)
    const result = await extractMeetingNotes(notes, workersAI(run), signal)
    expect(result).toMatchObject({
      status: 'error',
      error: { reason: 'provider_error' },
    })
    expect(run.mock.calls[0]?.[2].signal.aborted).toBe(true)
  })

  it.each([
    ['non-JSON', 'private response text', 'invalid_output'],
    ['empty response', '', 'invalid_output'],
    ['missing fields', { decisions: [] }, 'invalid_output'],
    ['extra fields', { ...expected, approved: true }, 'invalid_output'],
    [
      'invented passage',
      {
        ...expected,
        actionItems: [{ ...action, evidence: 'Julian will invent a policy.' }],
      },
      'unsupported_evidence',
    ],
    [
      'owner elsewhere in the notes',
      { ...expected, actionItems: [{ ...action, ownerWording: 'Ada' }] },
      'unsupported_evidence',
    ],
  ] as const)(
    'rejects the entire response for %s',
    async (_, response, reason) => {
      const run = vi.fn().mockResolvedValue({ response })
      const result = await extractMeetingNotes(notes, workersAI(run))
      expect(result).toMatchObject({ status: 'error', error: { reason } })
      expect(JSON.stringify(result)).not.toContain('private')
    },
  )

  it.each([
    ['content_filter', '{"decisions":[],"actionItems":[]}'],
    ['content_filter', null],
    ['function_call', JSON.stringify(expected)],
  ] as const)(
    'rejects Workers AI %s even when the adapter reports stop (case %#)',
    async (finish_reason, content) => {
      const run = vi.fn().mockResolvedValue({
        choices: [{ finish_reason, message: { role: 'assistant', content } }],
      })
      expect(await extractMeetingNotes(notes, workersAI(run))).toMatchObject({
        status: 'error',
        error: { reason: 'provider_error' },
      })
    },
  )

  it.each([
    ['length', '{"decisions":', 'output_limit'],
    ['model_length', '{"decisions":', 'output_limit'],
    ['length', '', 'output_limit'],
    ['length', '{"decisions":[],"actionItems":[]}', 'output_limit'],
    ['error', '{"decisions":[],"actionItems":[]}', 'provider_error'],
    ['error', '', 'provider_error'],
  ])(
    'rejects unfinished generations (%s, case %#)',
    async (finish_reason, response, reason) => {
      const run = vi.fn().mockResolvedValue({ response, finish_reason })
      expect(await extractMeetingNotes(notes, workersAI(run))).toMatchObject({
        status: 'error',
        error: { reason },
      })
    },
  )

  it.each([
    [new Error('AiError: 3006: Request too large'), 'input_limit'],
    [new Error('Maximum context length exceeded'), 'input_limit'],
    [
      new Error(
        'max_tokens is too large: 16000. Maximum context length is 8192.',
      ),
      'output_limit',
    ],
    [
      new APICallError({
        url: 'https://example.invalid',
        requestBodyValues: notes,
        statusCode: 400,
        message: 'Bad request',
        data: { error: { code: 'context_length_exceeded' } },
      }),
      'input_limit',
    ],
    [new Error(notes), 'provider_error'],
  ] as const)('sanitizes provider failure %#', async (error, reason) => {
    const run = vi.fn().mockRejectedValue(error)
    const result = await extractMeetingNotes(notes, workersAI(run))
    expect(result).toMatchObject({ status: 'error', error: { reason } })
    expect(JSON.stringify(result)).not.toContain(notes)
  })
})
