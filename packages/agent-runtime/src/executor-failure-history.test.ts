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

  it('drops diagnostics Think already truncated from an older result', () => {
    const longError = 'x'.repeat(8_000)
    const truncated = modelMessages().map((message) =>
      message.role === 'tool'
        ? {
            ...message,
            content: message.content.map((part) =>
              part.type === 'tool-result'
                ? {
                    ...part,
                    output: {
                      type: 'text' as const,
                      value: `... [truncated ${longError.length} chars]`,
                    },
                  }
                : part,
            ),
          }
        : message,
    )

    const [message] = redactSavedExecutorFailures({
      modelMessages: truncated,
      uiMessages: uiMessages(savedFailure(longError)),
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
