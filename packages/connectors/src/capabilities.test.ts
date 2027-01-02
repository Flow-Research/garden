import { describe, expect, it } from 'vitest'
import {
  buildMcpAiToolKey,
  canonicalJsonString,
  defaultTrustLevelForRisk,
  extractExecutorToolRefs,
  extractExecutorToolRefsForCopy,
  guardedMcpToolDescription,
  resolveEffectiveTrust,
} from './capabilities'
import googleCalendar from './google-calendar/connector'

describe('connector capability helpers', () => {
  it('classifies calendar event deletion as destructive', () => {
    expect(googleCalendar.tools['calendar.events.delete']?.riskClass).toBe(
      'destructive',
    )
    expect(googleCalendar.tools.delete_event?.riskClass).toBe('destructive')
    expect(
      defaultTrustLevelForRisk(googleCalendar.tools.delete_event?.riskClass),
    ).toBe('ask')
  })
  it('canonicalizes JSON object keys recursively', () => {
    expect(
      canonicalJsonString({
        z: 1,
        a: [{ b: 2, a: 1 }],
      }),
    ).toBe('{"a":[{"a":1,"b":2}],"z":1}')
  })

  it('maps risk classes to default trust levels', () => {
    expect(defaultTrustLevelForRisk('read')).toBe('auto')
    expect(defaultTrustLevelForRisk('write')).toBe('allow')
    expect(defaultTrustLevelForRisk('send_external')).toBe('ask')
    expect(defaultTrustLevelForRisk(null)).toBe('ask')
  })

  it('builds the MCP AI tool key used by the runtime wrapper', () => {
    expect(buildMcpAiToolKey('google-drive', 'create_file')).toBe(
      'tool_googledrive_create_file',
    )
  })

  it('adds a guardrail description to write-like external tools', () => {
    expect(
      guardedMcpToolDescription({
        connectorId: 'github',
        toolName: 'create_issue_comment',
        description: 'Create a comment.',
      }),
    ).toContain('External github write tool.')
  })

  it('prefers the tool grant over connection grant and risk default', () => {
    expect(
      resolveEffectiveTrust({
        toolTrust: 'ask',
        connectionTrust: 'allow',
        riskClass: 'write',
      }),
    ).toEqual({ trust: 'ask', visible: false })
  })

  it('falls back to the connection grant before the risk default', () => {
    expect(
      resolveEffectiveTrust({ connectionTrust: 'allow', riskClass: 'read' }),
    ).toEqual({ trust: 'allow', visible: true })
  })

  it('extracts direct Executor tool calls', () => {
    expect(
      extractExecutorToolRefs(
        'await tools.google_calendar.user.calendar.calendar.events.insert({})',
      ),
    ).toEqual([
      {
        executorSlug: 'google_calendar',
        owner: 'user',
        connection: 'calendar',
        tool: 'calendar.events.insert',
      },
    ])
  })

  it('extracts the target path from a describe.tool discovery call for copy', () => {
    expect(
      extractExecutorToolRefsForCopy(
        `await tools.describe.tool({ path: 'google_calendar.user.calendar.calendar.events.insert' })`,
      ),
    ).toEqual([
      {
        executorSlug: 'google_calendar',
        owner: 'user',
        connection: 'calendar',
        tool: 'calendar.events.insert',
      },
    ])
  })

  it('reads a backtick-quoted discovery path', () => {
    expect(
      extractExecutorToolRefsForCopy(
        'await tools.describe.tool({ path: `google_calendar.user.calendar.calendar.events.insert` })',
      ),
    ).toEqual([
      {
        executorSlug: 'google_calendar',
        owner: 'user',
        connection: 'calendar',
        tool: 'calendar.events.insert',
      },
    ])
  })

  it('reads a discovery path held in a string variable', () => {
    expect(
      extractExecutorToolRefsForCopy(
        [
          "const path = 'google_calendar.user.calendar.calendar.events.insert'",
          'await tools.describe.tool({ path })',
        ].join('\n'),
      ),
    ).toEqual([
      {
        executorSlug: 'google_calendar',
        owner: 'user',
        connection: 'calendar',
        tool: 'calendar.events.insert',
      },
    ])
  })

  it('ignores describe.tool paths that are not direct tool addresses', () => {
    expect(
      extractExecutorToolRefsForCopy(
        `await tools.describe.tool({ path: 'describe.tool' })`,
      ),
    ).toEqual([])
  })

  it('keeps discovery paths out of execution approval refs', () => {
    expect(
      extractExecutorToolRefs(
        `await tools.describe.tool({ path: 'google_calendar.user.calendar.calendar.events.insert' })`,
      ),
    ).toEqual([])
  })

  it('derives visibility last from the resolved trust', () => {
    expect(resolveEffectiveTrust({ riskClass: 'read' })).toEqual({
      trust: 'auto',
      visible: true,
    })
    expect(resolveEffectiveTrust({ riskClass: 'destructive' })).toEqual({
      trust: 'ask',
      visible: false,
    })
  })
})
