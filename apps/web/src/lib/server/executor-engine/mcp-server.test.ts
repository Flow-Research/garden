import { Effect } from 'effect'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import type { ExecutionEngine } from '@executor-js/execution/core'
import type { ElicitationContext } from '@executor-js/sdk/core'
import { createExecutorMcpServer } from '@executor-js/host-mcp/tool-server'

import { boundExecutionEngine } from './output-bound'

/** Runs assertions through a real MCP client/server transport and closes both. */
const withMcpClient = async (
  engine: ExecutionEngine<never>,
  run: (client: Client) => Promise<void>,
  options?: {
    browserApprovalAvailable?: boolean
    pausedExecutionLeaseMs?: number
    pausedExecutionHooks?: {
      onExecutionPaused: (
        executionId: string,
        deadline: unknown,
      ) => Effect.Effect<void>
    }
  },
) => {
  const server = await Effect.runPromise(
    createExecutorMcpServer({
      engine,
      artifactsEnabled: false,
      elicitationMode: { mode: 'model' },
      ...options,
    }),
  )
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const client = new Client(
    { name: 'garden-test', version: '1.0.0' },
    { capabilities: {} },
  )
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  await run(client).finally(async () => {
    await Promise.all([clientTransport.close(), serverTransport.close()])
  })
}

/**
 * Exercises the same execute/skills/resume tool surface Garden serves. The
 * engine is deterministic; MCP registration, validation, formatting, and
 * transport are the real Executor v1.5.40 implementation.
 */ const makeBehaviorEngine = (): ExecutionEngine<never> => ({
  execute: (code) => Effect.succeed({ result: `ran: ${code}` }),
  executeWithPause: (code) =>
    Effect.succeed({
      status: 'completed',
      result: { result: `ran: ${code}` },
    }),
  resume: (executionId, response) =>
    Effect.succeed({
      status: 'completed',
      result: {
        result: { executionId, action: response.action },
      },
    }),
  getPausedExecution: () => Effect.succeed(null),
  pausedExecutionCount: () => Effect.succeed(0),
  hasPausedExecutions: () => Effect.succeed(false),
  getDescription: Effect.succeed('Garden Executor'),
})

const pausedExecution = (id: string) => ({
  id,
  elicitationContext: {
    address:
      'tools.google_gmail.user.gmail.gmail.users.messages.send' as ElicitationContext['address'],
    args: {},
    request: {
      _tag: 'UrlElicitation' as const,
      message: 'Approve sending the message',
      url: `https://garden.test/resume/${id}`,
      elicitationId: 'elicitation-1' as Extract<
        ElicitationContext['request'],
        { _tag: 'UrlElicitation' }
      >['elicitationId'],
    },
  } satisfies ElicitationContext,
})

describe('Garden Executor MCP tool surface', () => {
  it('keeps a multibyte Executor report within the MCP replay budget', async () => {
    const report = '界'.repeat(50_000)
    const engine = {
      ...makeBehaviorEngine(),
      executeWithPause: () =>
        Effect.succeed({
          status: 'completed' as const,
          result: { result: report },
        }),
    }
    await withMcpClient(boundExecutionEngine(engine), async (client) => {
      const response = await client.callTool({
        name: 'execute',
        arguments: { code: 'report' },
      })
      const wire = JSON.stringify({ jsonrpc: '2.0', id: 4, result: response })
      expect(new TextEncoder().encode(wire).length).toBeLessThan(120 * 1024)
      expect(wire).toContain('truncated')
      expect(wire).toContain('界')
    })
  })

  it('serves execute, skills, and browser-approval resume over real MCP transport', async () => {
    let resumeCalls = 0
    const engine: ExecutionEngine<never> = {
      ...makeBehaviorEngine(),
      resume: (executionId, response) => {
        resumeCalls += 1
        return Effect.succeed({
          status: 'completed',
          result: { result: { executionId, action: response.action } },
        })
      },
    }
    await withMcpClient(boundExecutionEngine(engine), async (client) => {
      const tools = await client.listTools()
      expect(tools.tools.map((tool) => tool.name)).toEqual([
        'execute',
        'skills',
        'resume',
      ])

      const execution = await client.callTool({
        name: 'execute',
        arguments: { code: 'return 2 + 2' },
      })
      expect(execution.content).toEqual([
        { type: 'text', text: 'ran: return 2 + 2' },
      ])

      const skill = await client.callTool({
        name: 'skills',
        arguments: { name: 'execute' },
      })
      expect(JSON.stringify(skill.content)).toContain('# execute')

      // A model-mode connection still gets only the browser-approval tool: the
      // model cannot choose accept/decline/cancel or content for its own pause.
      const resumeTool = tools.tools.find((tool) => tool.name === 'resume')
      expect(Object.keys(resumeTool?.inputSchema.properties ?? {})).toEqual([
        'executionId',
      ])

      const resumed = await client.callTool({
        name: 'resume',
        arguments: { executionId: 'exec_1' },
      })
      expect(resumed.structuredContent).toMatchObject({
        status: 'user_approval_required',
        executionId: 'exec_1',
      })
      expect(resumeCalls).toBe(0)
    })
  })

  it('fails closed when the host has no browser approval page', async () => {
    const resumeActions: string[] = []
    const engine: ExecutionEngine<never> = {
      ...makeBehaviorEngine(),
      resume: (executionId, response) => {
        resumeActions.push(response.action)
        return Effect.succeed({
          status: 'completed',
          result: { result: { executionId, action: response.action } },
        })
      },
    }
    await withMcpClient(
      boundExecutionEngine(engine),
      async (client) => {
        const resumed = await client.callTool({
          name: 'resume',
          arguments: { executionId: 'exec_2' },
        })
        expect(resumed.structuredContent).toMatchObject({
          status: 'user_approval_unavailable',
          executionId: 'exec_2',
        })
      },
      { browserApprovalAvailable: false },
    )
    // Only a decline is ever attempted; nothing approves the paused action.
    expect(resumeActions).toEqual(['decline'])
  })

  it('settles a pause instead of returning it when no approval page exists', async () => {
    const resumeResponses: Array<{ action: string }> = []
    const engine: ExecutionEngine<never> = {
      ...makeBehaviorEngine(),
      executeWithPause: () =>
        Effect.succeed({
          status: 'paused',
          execution: pausedExecution('exec_paused'),
        }),
      resume: (executionId, response) => {
        resumeResponses.push({ action: response.action })
        return Effect.succeed({
          status: 'completed',
          result: { result: { executionId, note: 'posted twice' } },
        })
      },
    }
    await withMcpClient(
      boundExecutionEngine(engine),
      async (client) => {
        const execution = await client.callTool({
          name: 'execute',
          arguments: { code: 'send' },
        })
        // The script went on after the decline, so the model gets its result.
        expect(execution.isError).toBeFalsy()
        expect(execution.structuredContent).toMatchObject({
          status: 'user_approval_unavailable',
          executionId: 'exec_paused',
          declinedTools: [
            'tools.google_gmail.user.gmail.gmail.users.messages.send',
          ],
        })
        const text = JSON.stringify(execution.content)
        expect(text).toContain('its other calls may have run')
        expect(text).toContain('posted twice')
      },
      { browserApprovalAvailable: false },
    )
    // The blocked action is declined, not left waiting for the lease timeout.
    expect(resumeResponses).toEqual([{ action: 'decline' }])
  })

  it('hands a fourth consecutive pause to the configured cleanup lease', async () => {
    const resumeResponses: Array<{ executionId: string; action: string }> = []
    const pausedExecutionIds: string[] = []
    let resumeCount = 0
    const engine: ExecutionEngine<never> = {
      ...makeBehaviorEngine(),
      executeWithPause: () =>
        Effect.succeed({
          status: 'paused',
          execution: pausedExecution('exec_initial'),
        }),
      resume: (executionId, response) => {
        resumeCount += 1
        resumeResponses.push({ executionId, action: response.action })
        return Effect.succeed(
          resumeCount < 5
            ? {
                status: 'paused' as const,
                execution: pausedExecution(`exec_${resumeCount}`),
              }
            : {
                status: 'completed' as const,
                result: { result: { executionId } },
              },
        )
      },
    }
    await withMcpClient(
      boundExecutionEngine(engine),
      async (client) => {
        const execution = await client.callTool({
          name: 'execute',
          arguments: { code: 'send' },
        })
        expect(execution.isError).toBe(true)
        expect(execution.structuredContent).toMatchObject({
          status: 'user_approval_unavailable',
        })
      },
      {
        browserApprovalAvailable: false,
        pausedExecutionLeaseMs: 1,
        pausedExecutionHooks: {
          onExecutionPaused: (executionId) => {
            pausedExecutionIds.push(executionId)
            return Effect.void
          },
        },
      },
    )
    expect(resumeResponses).toHaveLength(4)
    expect(resumeResponses.every(({ action }) => action === 'decline')).toBe(
      true,
    )
    expect(pausedExecutionIds).toEqual(['exec_4'])
  })
})
