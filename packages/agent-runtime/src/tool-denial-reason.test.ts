import { describe, expect, it } from 'vitest'
import { gardenToolDenialMessage } from './tool-denial-reason'

describe('gardenToolDenialMessage', () => {
  it('keeps a Team policy reason readable, without a tool identifier', () => {
    expect(
      gardenToolDenialMessage(
        'The google-calendar connector is turned off by Acme Team policy.',
      ),
    ).toBe('The google-calendar connector is turned off by Acme Team policy.')
    expect(
      gardenToolDenialMessage(
        'send_external actions are blocked by Acme Team policy.',
      ),
    ).toBe('send_external actions are blocked by Acme Team policy.')
  })

  it('drops the model-only hint from a route reason', () => {
    expect(
      gardenToolDenialMessage(
        'Only tools from the selected Calendar integration can be used in this turn. Do not call executor:gmail.gmail.users.messages.list.',
      ),
    ).toBe(
      'Only tools from the selected Calendar integration can be used in this turn.',
    )
    expect(
      gardenToolDenialMessage(
        'This turn can use discovered tools from the connected Calendar integration. Do not call executor:slack.slack.chat.postMessage.',
      ),
    ).toBe(
      'This turn can use discovered tools from the connected Calendar integration.',
    )
  })

  it('hides the tool name in an agent permission denial', () => {
    expect(
      gardenToolDenialMessage(
        'Tool tool_executor_execute is not allowed for this agent.',
      ),
    ).toBe("Garden isn't allowed to use that tool for this agent.")
  })

  it('ignores raw exceptions', () => {
    expect(
      gardenToolDenialMessage(
        'insert.typeScriptDefinitions?.slice is not a function',
      ),
    ).toBeNull()
    expect(
      gardenToolDenialMessage('MCP transport returned HTTP 502.'),
    ).toBeNull()
    expect(gardenToolDenialMessage('')).toBeNull()
    expect(gardenToolDenialMessage(undefined)).toBeNull()
  })
})
