import { APICallError } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_MODEL_PROFILE } from '@garden/agent-runtime/src/model'
import { extractMeetingNotes } from './extract-meeting-notes'
import { meetingExtractionForNotes } from './extraction'
import { meetingExamples } from './extraction.fixtures'

function workersAI(run: ReturnType<typeof vi.fn>) {
  return { AI: { run } as Ai & { run: typeof run }, AI_GATEWAY_ID: 'garden' }
}

describe('extractMeetingNotes', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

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
        reasoning_effort: 'none',
        max_tokens: DEFAULT_AGENT_MODEL_PROFILE.maxOutputTokens,
        tools: undefined,
      }),
      expect.objectContaining({
        gateway: { id: 'garden', collectLog: false, skipCache: true },
      }),
    )
    expect(run.mock.calls[0]?.[1].messages[0].content).not.toContain(notes)
  })

  it('sends a schema whose text fields have no pattern', async () => {
    const run = vi
      .fn()
      .mockResolvedValue({ response: meetingExamples[0].expected })
    await extractMeetingNotes(meetingExamples[0].notes, workersAI(run))
    const schema = JSON.stringify(
      run.mock.calls[0]?.[1].response_format.json_schema,
    )
    expect(schema).toContain('"evidence"')
    expect(schema).not.toContain('"pattern"')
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

  /** Runs one model answer and checks that every returned finding passes the exact check. */
  async function extract(
    source: string,
    response: { decisions?: object[]; actionItems?: object[] },
  ) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const run = vi.fn().mockResolvedValue({
      response: { decisions: [], actionItems: [], ...response },
    })
    const result = await extractMeetingNotes(source, workersAI(run))
    if (result.isOk())
      expect(meetingExtractionForNotes(source).parse(result.value)).toEqual(
        result.value,
      )
    return { result, warnings: warn.mock.calls }
  }

  it.each([
    {
      name: 'a line break returned as a space',
      source: 'Agenda\nJo will send\nthe report.\nEnd',
      quote: 'Jo will send the report.',
      owner: 'Jo',
      evidence: 'Jo will send\nthe report.',
      ownerWording: 'Jo',
    },
    {
      name: 'a line break inside the owner wording',
      source: 'Rae:\r\nWe will publish.',
      quote: 'Rae: We will publish.',
      owner: 'Rae: We',
      evidence: 'Rae:\r\nWe will publish.',
      ownerWording: 'Rae:\r\nWe',
    },
    {
      name: 'double spaces and tabs',
      source: 'Rae:\tWe  will publish.',
      quote: 'Rae: We will publish.',
      owner: 'Rae: We',
      evidence: 'Rae:\tWe  will publish.',
      ownerWording: 'Rae:\tWe',
    },
    {
      name: 'spacing added by the model',
      source: 'Jo will publish.',
      quote: ' Jo  will\npublish.\n',
      owner: 'Jo',
      evidence: 'Jo will publish.',
      ownerWording: 'Jo',
    },
    {
      name: 'punctuation with a special meaning in a regex',
      source: 'Jo (vendor) will spend $5\n[approx.] now?',
      quote: 'Jo (vendor) will spend $5 [approx.] now?',
      owner: 'Jo (vendor)',
      evidence: 'Jo (vendor) will spend $5\n[approx.] now?',
      ownerWording: 'Jo (vendor)',
    },
  ])(
    'returns the original passage for $name',
    async ({ source, quote, owner, evidence, ownerWording }) => {
      const { result, warnings } = await extract(source, {
        actionItems: [{ ...action, evidence: quote, ownerWording: owner }],
      })
      expect(result).toMatchObject({
        status: 'ok',
        value: { actionItems: [{ ...action, evidence, ownerWording }] },
      })
      expect(warnings).toEqual([])
    },
  )

  const strictNotes =
    'Julian will not send Ada the policy, or the budget,\nby 18 December 2026.'
  it.each([
    ['a changed name', 'Ada', 'Ana'],
    ['a changed date', '18', '19'],
    ['a removed "not"', 'not ', ''],
    ['an added word', 'the policy', 'the new policy'],
    ['swapped words', 'the policy, or the budget', 'the budget, or the policy'],
    ['changed punctuation', 'policy,', 'policy;'],
    ['changed capitals', 'policy', 'Policy'],
    ['joined words', 'the policy', 'thepolicy'],
  ])('drops a quote with %s', async (_, original, changed) => {
    const quote = strictNotes.replace('\n', ' ')
    const finding = { ...action, evidence: quote }
    const accepted = await extract(strictNotes, { actionItems: [finding] })
    expect(accepted.result).toMatchObject({ status: 'ok' })

    const { result } = await extract(strictNotes, {
      actionItems: [{ ...finding, evidence: quote.replace(original, changed) }],
    })
    expect(result).toMatchObject({
      status: 'error',
      error: { reason: 'unsupported_evidence' },
    })
  })

  it('drops only the findings that fail and logs counts alone', async () => {
    const { result, warnings } = await extract(notes, {
      decisions: [
        ...expected.decisions,
        { ...expected.decisions[0], evidence: 'Rapture cancelled the launch.' },
      ],
      actionItems: [
        { ...action, evidence: 'Julian will invent a policy.' },
        action,
        { ...action, ownerWording: 'Ada' },
      ],
    })
    expect(result).toMatchObject({ status: 'ok', value: expected })
    expect(warnings).toEqual([
      [
        {
          source: 'garden',
          schemaVersion: 1,
          timestamp: expect.any(String),
          level: 'warn',
          service: 'garden-staging',
          component: 'meeting-notes-extraction',
          event: 'meeting_notes.extraction_findings_dropped',
          message: 'meeting_notes.extraction_findings_dropped',
          decisionsDropped: 1,
          actionItemsDropped: 2,
          decisionsKept: 1,
          actionItemsKept: 1,
        },
      ],
    ])
  })

  it('fails when every finding is unsupported', async () => {
    const { result, warnings } = await extract(notes, {
      decisions: [{ ...expected.decisions[0], evidence: 'private invention' }],
      actionItems: [{ ...action, ownerWording: 'Ada' }],
    })
    expect(result).toMatchObject({
      status: 'error',
      error: { reason: 'unsupported_evidence' },
    })
    expect(JSON.stringify([result, warnings])).not.toContain('private')
    expect(warnings).toHaveLength(1)
  })

  it('accepts an empty answer without a warning', async () => {
    const { result, warnings } = await extract(notes, {})
    expect(result).toMatchObject({
      status: 'ok',
      value: { decisions: [], actionItems: [] },
    })
    expect(warnings).toEqual([])
  })

  it('keeps the first copy when both spacings occur in the notes', async () => {
    const first = {
      ...action,
      deliverable: 'Send the policy',
      evidence: 'Julian will send\nthe policy.',
    }
    const { result } = await extract(
      `${first.evidence}\nJulian will send the policy.`,
      {
        actionItems: [
          first,
          {
            ...first,
            deliverable: 'Send  the policy',
            evidence: 'Julian will send the policy.',
          },
        ],
      },
    )
    expect(result).toMatchObject({
      status: 'ok',
      value: { actionItems: [first] },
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
    const body = JSON.parse(String(init?.body))
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).toMatchObject({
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
