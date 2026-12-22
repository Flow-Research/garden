import type { ModelMessage, UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { redactSavedExecutorFailures } from './executor-failure-history'

const rawError = 'insert.typeScriptDefinitions?.slice is not a function'

function savedFailure(message = rawError) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: {
      status: 'error',
      failureStage: 'mcp_handoff',
      error: { message },
    },
  }
}

function uiMessages(output: unknown, toolName = 'execute'): UIMessage[] {
  return [
    {
      id: 'm1',
      role: 'assistant',
      parts: [
        {
          type: `tool-${toolName}`,
          toolCallId: 'call-1',
          state: 'output-available',
          input: {
            code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
          },
          output,
        },
      ],
    },
  ] as UIMessage[]
}

function modelMessages(toolName = 'tool_executor_execute'): ModelMessage[] {
  return [
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName,
          output: { type: 'json', value: savedFailure() },
        },
      ],
    },
  ]
}

describe('saved Executor failure history', () => {
  it('re-applies the plain outcome and typed diagnostics on the next turn', () => {
    const [message] = redactSavedExecutorFailures({
      modelMessages: modelMessages(),
      uiMessages: uiMessages(savedFailure()),
    })

    expect(message).toMatchObject({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: 'tool_executor_execute',
          output: {
            type: 'text',
            value: expect.stringContaining("Couldn't create calendar event."),
          },
        },
      ],
    })
    const serialized = JSON.stringify(message)
    expect(serialized).toContain('Diagnostic:')
    expect(serialized).not.toContain('mcp_handoff')
  })

  it('classifies a saved output-error tool result', () => {
    const ui = [
      {
        id: 'm1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-execute',
            toolCallId: 'call-1',
            state: 'output-error',
            input: {
              code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
            },
            errorText: rawError,
          },
        ],
      },
    ] as UIMessage[]
    const model = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'tool_executor_execute',
            output: { type: 'error-text', value: rawError },
          },
        ],
      },
    ] as ModelMessage[]

    const [message] = redactSavedExecutorFailures({
      modelMessages: model,
      uiMessages: ui,
    })

    expect(message).toMatchObject({
      role: 'tool',
      content: [
        {
          output: {
            type: 'error-text',
            value: expect.stringContaining("Couldn't create calendar event."),
          },
        },
      ],
    })
  })

  it('keeps diagnostics when Think left the saved result intact', () => {
    const ui = [
      ...uiMessages(savedFailure()),
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `recent-${index}`,
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: `recent ${index}` }],
      })),
    ] as UIMessage[]
    const [message] = redactSavedExecutorFailures({
      modelMessages: modelMessages(),
      uiMessages: ui,
    })

    expect(JSON.stringify(message)).toContain('Diagnostic:')
  })

  it('keeps a rewrite inside the tool-output bound Think applies', () => {
    // A rejected request is the one case that sends provider text to the model,
    // and a long provider message must not outgrow the budget Think clipped to.
    const longError = `Validation failed: ${'field is required. '.repeat(400)}`
    const output = {
      isError: true,
      content: [{ type: 'text', text: longError }],
      structuredContent: {
        status: 'error',
        failureStage: 'mcp_handoff',
        error: { message: longError, details: { status: 400 } },
      },
    }

    const [message] = redactSavedExecutorFailures({
      modelMessages: modelMessages(),
      uiMessages: uiMessages(output),
    })

    expect(message).toMatchObject({
      content: [
        {
          output: {
            type: 'text',
            value: "Couldn't create calendar event.",
          },
        },
      ],
    })
  })

  it('matches reused tool-call ids to their own result in transcript order', () => {
    const insert = {
      input: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      },
      output: savedFailure(),
    }
    const patch = {
      input: {
        code: 'await tools.google_calendar.user.calendar.calendar.events.patch({})',
      },
      output: savedFailure(),
    }
    const ui = [
      {
        id: 'm1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-execute',
            toolCallId: 'call-1',
            state: 'output-available',
            ...insert,
          },
        ],
      },
      {
        id: 'm2',
        role: 'assistant',
        parts: [
          {
            type: 'tool-execute',
            toolCallId: 'call-1',
            state: 'output-available',
            ...patch,
          },
        ],
      },
    ] as UIMessage[]
    const model = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'tool_executor_execute',
            output: { type: 'json', value: savedFailure() },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'tool_executor_execute',
            output: { type: 'json', value: savedFailure() },
          },
        ],
      },
    ] as ModelMessage[]

    const messages = redactSavedExecutorFailures({
      modelMessages: model,
      uiMessages: ui,
    })

    expect(messages[0]).toMatchObject({
      content: [{ output: { value: expect.stringContaining('create') } }],
    })
    expect(messages[1]).toMatchObject({
      content: [{ output: { value: expect.stringContaining('update') } }],
    })
  })

  it('leaves a completed result whose return value is ok:false unchanged', () => {
    const output = {
      structuredContent: {
        status: 'completed',
        result: { ok: false, error: 'not_in_channel' },
      },
    }
    const original = modelMessages()

    expect(
      redactSavedExecutorFailures({
        modelMessages: original,
        uiMessages: uiMessages(output),
      }),
    ).toBe(original)
  })

  it('leaves non-Executor tool results unchanged', () => {
    const output = savedFailure()
    const original = modelMessages('tool_slack_slack_read_channel')

    expect(
      redactSavedExecutorFailures({
        modelMessages: original,
        uiMessages: uiMessages(output, 'slack_read_channel'),
      }),
    ).toBe(original)
  })
})
