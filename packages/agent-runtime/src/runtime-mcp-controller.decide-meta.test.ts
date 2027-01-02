import type { ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { buildMcpAiToolKey } from '@garden/connectors/capabilities'
import type { DecideAnalysisOwner } from './decide-analysis-types'
import { RuntimeMcpController, type McpHost } from './runtime-mcp-controller'

/** Calls an Executor tool through the wrapper and returns the MCP `_meta`. */
async function sentMeta(input: {
  name: string
  toolName: string
  toolInput: unknown
  decideAnalysisOwner?: () => DecideAnalysisOwner
}) {
  const rawToolKey = buildMcpAiToolKey('executor', input.toolName)
  const execute = vi.fn(async () => ({ content: [] }))
  const callTool = vi.fn<McpHost['mcp']['callTool']>(async () => ({
    content: [],
  }))
  const rawTools = {
    [rawToolKey]: {
      name: input.toolName,
      description: input.toolName,
      inputSchema: z.object({}),
      execute,
    },
  } as unknown as ToolSet
  const host = {
    name: input.name,
    env: { HYPERDRIVE: { connectionString: 'postgres://unused' } },
    ctx: { storage: { sql: {} } },
    mcp: {
      getAITools: () => rawTools,
      listTools: () => [
        { name: input.toolName, serverId: 'executor', inputSchema: {} },
      ],
      listServers: () => [{ id: 'executor' }],
      discoverIfConnected: async () => ({ success: true }),
      callTool,
    },
    removeMcpServer: async () => {},
    ...(input.decideAnalysisOwner === undefined
      ? {}
      : { decideAnalysisOwner: input.decideAnalysisOwner }),
  } as unknown as McpHost
  vi.spyOn(console, 'info').mockImplementation(() => {})
  const wrapped = new RuntimeMcpController(host).wrapGetAITools(() => rawTools)
  const tool = wrapped[rawToolKey] as unknown as {
    execute: (input: unknown, options: unknown) => Promise<unknown>
  }
  await tool.execute(input.toolInput, { toolCallId: 'call-1' })
  const params = callTool.mock.calls[0]?.[0] as { _meta?: unknown } | undefined
  return params?._meta
}

const decideMeta = (input: {
  name: string
  decideAnalysisOwner?: () => DecideAnalysisOwner
}) =>
  sentMeta({
    ...input,
    toolName: 'decide_analyze',
    toolInput: { question: 'q', automationRunId: 'model-supplied' },
  })

describe('execute call authority metadata', () => {
  it('sends the tools the approval check read, not model input', async () => {
    expect(
      await sentMeta({
        name: 'thread-1',
        toolName: 'execute',
        toolInput: {
          code: 'await tools.slack.user.main.slack_read({})',
          garden: { paths: ['slack.user.main.slack_send_message'] },
        },
      }),
    ).toEqual({
      garden: { paths: ['slack.user.main.slack_read'] },
    })
  })

  it('sends nothing with other Executor tools', async () => {
    expect(
      await sentMeta({
        name: 'thread-1',
        toolName: 'skills',
        toolInput: {},
      }),
    ).toBeUndefined()
  })
})

describe('decide_analyze trusted owner metadata', () => {
  it('keeps the chat thread owner for chat facets', async () => {
    expect(await decideMeta({ name: 'thread-1' })).toEqual({
      garden: { kind: 'chat', threadId: 'thread-1', toolCallId: 'call-1' },
    })
  })

  it('sends the automation run owner the facet supplies, not model input', async () => {
    expect(
      await decideMeta({
        name: 'automation-run-1',
        decideAnalysisOwner: () => ({
          kind: 'automation_run',
          automationRunId: 'automation-run-1',
        }),
      }),
    ).toEqual({
      garden: {
        kind: 'automation_run',
        automationRunId: 'automation-run-1',
        toolCallId: 'call-1',
      },
    })
  })
})
