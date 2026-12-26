import type { ToolSet } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { buildMcpAiToolKey } from '@garden/connectors/capabilities'
import { mcpRuntimeConfig } from './mcp-runtime-config'
import { RuntimeMcpController, type McpHost } from './runtime-mcp-controller'

const EXECUTOR_TOOL = 'execute'

function makeLoggingController(
  execute: () => Promise<unknown>,
  callTool: McpHost['mcp']['callTool'] = async () => await execute(),
  toolName = EXECUTOR_TOOL,
) {
  const rawToolKey = buildMcpAiToolKey('executor', toolName)
  const rawTools = {
    [rawToolKey]: {
      name: toolName,
      description: 'probe executor tool',
      inputSchema: z.object({
        code: z.string().optional(),
        question: z.string().optional(),
      }),
      execute,
    },
  } as unknown as ToolSet
  const host = {
    name: 'executor-logging-probe',
    env: { HYPERDRIVE: { connectionString: 'postgres://unused' } },
    ctx: { storage: { sql: {} } },
    mcp: {
      getAITools: () => rawTools,
      listTools: () => [
        {
          name: toolName,
          serverId: 'executor',
          description: 'Run code against connected integrations.',
          inputSchema: z.object({}),
        },
      ],
      listServers: () => [{ id: 'executor' }],
      discoverIfConnected: async () => ({ success: true }),
      callTool,
    },
    removeMcpServer: async () => {},
  } as unknown as McpHost
  return { controller: new RuntimeMcpController(host), rawToolKey }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('executor tool lifecycle logging', () => {
  it('logs safe lifecycle fields and preserves the full result envelope', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const execute = vi.fn(async () => ({
      content: [
        { type: 'text', text: 'analysis block' },
        {
          type: 'resource',
          resource: { uri: 'https://example.com/report.xlsx' },
        },
      ],
      structuredContent: { session_id: 'session-123' },
    }))
    const callTool = vi.fn<McpHost['mcp']['callTool']>(
      async () => await execute(),
    )
    const { controller, rawToolKey } = makeLoggingController(execute, callTool)
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({}),
        execute,
      },
    }))
    const tool = wrapped[rawToolKey] as unknown as {
      execute: (input: unknown, options: unknown) => Promise<unknown>
    }

    const output = await tool.execute(
      {
        code: 'await tools.decide.user.decide.analyze({ data: csv })',
      },
      { toolCallId: 'call-123' },
    )

    expect(output).toEqual({
      content: [
        { type: 'text', text: 'analysis block' },
        {
          type: 'resource',
          resource: { uri: 'https://example.com/report.xlsx' },
        },
      ],
      structuredContent: { session_id: 'session-123' },
    })
    expect(execute).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledWith(
      {
        arguments: {
          code: 'await tools.decide.user.decide.analyze({ data: csv })',
        },
        name: EXECUTOR_TOOL,
        serverId: 'executor',
        _meta: {
          garden: { paths: ['decide.user.decide.analyze'] },
        },
      },
      {
        timeout: mcpRuntimeConfig.executorToolCallTimeoutMs,
        maxTotalTimeout: mcpRuntimeConfig.executorToolCallTimeoutMs,
        resetTimeoutOnProgress: true,
      },
    )
    expect(info.mock.calls.map(([record]) => record)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'mcp.tool_call.started',
          toolCallId: 'call-123',
          executorSlugs: ['decide'],
          codeLength: expect.any(Number),
        }),
        expect.objectContaining({
          event: 'mcp.tool_call.completed',
          contentBlockCount: 2,
          generatedFileUrlCount: 1,
          hasContinuationId: true,
        }),
      ]),
    )
    expect(JSON.stringify(info.mock.calls)).not.toContain('data: csv')
  })

  it('logs the Decide failure stage and returns a structured error envelope', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failure = new Error('Not enough Decide credits to run this request.')
    const { controller, rawToolKey } = makeLoggingController(async () => {
      throw failure
    })
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({}),
        execute: async () => {
          throw failure
        },
      },
    }))
    const tool = wrapped[rawToolKey] as unknown as {
      execute: (input: unknown, options: unknown) => Promise<unknown>
    }

    await expect(
      tool.execute(
        {
          code: 'await tools.decide.user.decide.analyze({ data: csv })',
        },
        { toolCallId: 'call-failure' },
      ),
    ).resolves.toMatchObject({
      isError: true,
      content: [{ type: 'text', text: "Couldn't analyze your data." }],
      structuredContent: {
        status: 'error',
        failureStage: 'decide_analysis',
        userMessage: "Couldn't analyze your data.",
        error: { message: failure.message },
      },
    })
    expect(error.mock.calls.map(([record]) => record)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'mcp.tool_call.failed',
          failureStage: 'decide_analysis',
          errorMessage: failure.message,
        }),
      ]),
    )
  })

  it('normalizes a returned failure and hides raw details from the model', async () => {
    const rawError = 'insert.typeScriptDefinitions?.slice is not a function'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
      structuredContent: {
        status: 'error',
        failureStage: 'mcp_handoff',
        error: { message: rawError, details: { status: 500 } },
        details: { status: 500 },
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (
      !tool ||
      !('execute' in tool) ||
      !('toModelOutput' in tool) ||
      typeof tool.execute !== 'function' ||
      typeof tool.toModelOutput !== 'function'
    ) {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-returned' })

    expect(output).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: "Couldn't create calendar event." }],
      structuredContent: {
        status: 'error',
        failureStage: 'mcp_handoff',
        userMessage: "Couldn't create calendar event.",
        error: { message: rawError },
      },
    })
    // A server error is not something the model can act on: it stays in the
    // envelope for diagnostics and Debug mode, not in the model's view.
    expect(
      await tool.toModelOutput({
        toolCallId: 'call-returned',
        input,
        output: output as {},
      }),
    ).toEqual({
      type: 'text',
      value:
        'Couldn\'t create calendar event.\n\nDiagnostic: {"kind":"provider_error","userAction":"none"}',
    })
    expect(JSON.stringify(output)).toContain(rawError)
  })

  it('leaves a completed execute result whose return value is ok:false alone', async () => {
    // The controller knows the tool as `execute`; the AI key carries the server
    // name, and only that key marks the result as an Executor run.
    const returned = {
      structuredContent: {
        status: 'completed',
        result: { ok: false, error: 'not_in_channel' },
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (
      !tool ||
      !('execute' in tool) ||
      !('toModelOutput' in tool) ||
      typeof tool.execute !== 'function' ||
      typeof tool.toModelOutput !== 'function'
    ) {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.slack.user.slack.chat.postMessage({})',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-completed' })

    expect(output).toEqual(returned)
    expect(
      await tool.toModelOutput({
        toolCallId: 'call-completed',
        input,
        output: output as {},
      }),
    ).toEqual({ type: 'json', value: returned })
  })

  it('sends a provider error with no status to the model', async () => {
    const rawError = 'ReferenceError: rows is not defined'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
      structuredContent: {
        status: 'error',
        error: { message: rawError },
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (
      !tool ||
      !('execute' in tool) ||
      !('toModelOutput' in tool) ||
      typeof tool.execute !== 'function' ||
      typeof tool.toModelOutput !== 'function'
    ) {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'return rows.map((row) => row.total)',
    }

    expect(
      await tool.toModelOutput({
        toolCallId: 'call-code-error',
        input,
        output: returned,
      }),
    ).toEqual({
      type: 'text',
      value: `Couldn't complete that action.\n\nDiagnostic: ${JSON.stringify({
        kind: 'provider_error',
        userAction: 'none',
        message: rawError,
      })}`,
    })
  })

  it('normalizes a content-only failure and keeps its raw text', async () => {
    const rawError = 'insert.typeScriptDefinitions?.slice is not a function'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (!tool || !('execute' in tool) || typeof tool.execute !== 'function') {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-content' })

    expect(output).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: "Couldn't create calendar event." }],
      structuredContent: {
        userMessage: "Couldn't create calendar event.",
        error: { message: rawError },
      },
    })
  })

  it('keeps provider text that the plain sentence replaces', async () => {
    const providerText = 'Provider detail: missing calendarId.'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: providerText }],
      structuredContent: {
        status: 'error',
        failureStage: 'mcp_handoff',
        error: { message: 'MCP tool call failed' },
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (!tool || !('execute' in tool) || typeof tool.execute !== 'function') {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-detail' })

    // The envelope keeps the shorter error message and the richer text blocks
    // under their own key, so Debug mode still shows the provider's words.
    expect(output).toMatchObject({
      content: [{ type: 'text', text: "Couldn't create calendar event." }],
      structuredContent: {
        error: { message: 'MCP tool call failed' },
        originalText: providerText,
      },
    })
  })

  it('keeps top-level error diagnostics when adding structured content', async () => {
    const rawError = 'Not enough Decide credits to run this request.'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
      error: {
        code: 'server_error',
        status: 500,
        mcpCode: -32000,
        message: rawError,
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (!tool || !('execute' in tool) || typeof tool.execute !== 'function') {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.google_calendar.user.calendar.calendar.events.insert({})',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-top-level' })

    expect(output).toMatchObject({
      structuredContent: {
        userMessage: "Couldn't create calendar event.",
        error: {
          code: 'server_error',
          status: 500,
          mcpCode: -32000,
          message: rawError,
        },
      },
    })
  })

  it('keeps direct Decide copy in the model output', async () => {
    const rawError = 'Not enough Decide credits to run this request.'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
    }
    const decideTool = 'decide_analyze'
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
      undefined,
      decideTool,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: decideTool,
        description: 'probe decide tool',
        inputSchema: z.object({ question: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (
      !tool ||
      !('execute' in tool) ||
      !('toModelOutput' in tool) ||
      typeof tool.execute !== 'function' ||
      typeof tool.toModelOutput !== 'function'
    ) {
      throw new Error('expected a wrapped decide tool')
    }
    const input = { question: 'What changed this quarter?' }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-decide' })

    expect(output).toMatchObject({
      structuredContent: {
        userMessage: "Couldn't analyze your data.",
        error: { message: rawError },
      },
    })
    expect(
      await tool.toModelOutput({
        toolCallId: 'call-decide',
        input,
        output: output as {},
      }),
    ).toEqual({
      type: 'text',
      value:
        'Couldn\'t analyze your data.\n\nDiagnostic: {"kind":"provider_error","userAction":"none","message":"Not enough Decide credits to run this request."}',
    })
  })

  it('sends a rejected request back to the model with its reason', async () => {
    const rawError =
      'Invalid data: expected a CSV table, received an empty string.'
    const returned = {
      isError: true,
      content: [{ type: 'text', text: rawError }],
      structuredContent: {
        status: 'error',
        failureStage: 'decide_analysis',
        error: { message: rawError, details: { status: 400 } },
        details: { status: 400 },
      },
    }
    const { controller, rawToolKey } = makeLoggingController(
      async () => returned,
    )
    const wrapped = controller.wrapGetAITools(() => ({
      [rawToolKey]: {
        name: EXECUTOR_TOOL,
        description: 'probe executor tool',
        inputSchema: z.object({ code: z.string() }),
        execute: async () => returned,
      },
    }))
    const tool = wrapped[rawToolKey]
    if (
      !tool ||
      !('execute' in tool) ||
      !('toModelOutput' in tool) ||
      typeof tool.execute !== 'function' ||
      typeof tool.toModelOutput !== 'function'
    ) {
      throw new Error('expected a wrapped executor tool')
    }
    const input = {
      code: 'await tools.decide.user.decide.analyze({ data: "" })',
    }
    const execute = tool.execute as (
      input: unknown,
      options: unknown,
    ) => Promise<unknown>
    const output = await execute(input, { toolCallId: 'call-invalid' })

    expect(
      await tool.toModelOutput({
        toolCallId: 'call-invalid',
        input,
        output: output as {},
      }),
    ).toEqual({
      type: 'text',
      value: `Couldn't analyze your data.\n\nDiagnostic: ${JSON.stringify({
        kind: 'provider_error',
        userAction: 'none',
        message: rawError,
      })}`,
    })
  })
})
