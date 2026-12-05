import type { ModelMessage, UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { redactSavedExecutorFailures } from './executor-failure-history'

const rawError = 'insert.typeScriptDefinitions?.slice is not a function'

function savedFailure() {
  return {
    isError: true,
    content: [{ type: 'text', text: rawError }],
    structuredContent: {
      status: 'error',
      failureStage: 'mcp_handoff',
      error: { message: rawError },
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
