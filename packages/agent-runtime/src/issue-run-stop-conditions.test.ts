import { generateText, tool } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { IssueRunSubAgent } from './issue-run-sub-agent'

vi.mock('@cloudflare/think', () => ({
  Think: class {},
  defaultContextOverflowClassifier: () => false,
}))
vi.mock('@cloudflare/think/tools/execute', () => ({}))
vi.mock('@cloudflare/computer', () => ({ Workspace: class {} }))
vi.mock('@cloudflare/computer/tools/ai-sdk', () => ({
  createAITools: () => ({}),
}))
vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }))
vi.mock('agents', () => ({
  Agent: class {},
  getAgentByName: vi.fn(),
  routeAgentRequest: vi.fn(),
  callable: () => () => undefined,
}))
vi.mock('agents/mcp', () => ({ McpAgent: class {} }))
vi.mock('agents/mcp/client', () => ({}))
vi.mock('agents/skills', () => ({}))
vi.mock('agents/workflows', () => ({ AgentWorkflow: class {} }))
vi.mock('agents/browser/ai', () => ({}))
vi.mock('agents/sessions', () => ({ createCompactFunction: () => () => ({}) }))
vi.mock('agents/context', () => ({ ContextBlocks: class {} }))

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

function toolCallStep(toolName: string) {
  return {
    content: [
      {
        type: 'tool-call' as const,
        toolCallId: `call-${toolName}`,
        toolName,
        input: '{}',
      },
    ],
    finishReason: { unified: 'tool-calls' as const, raw: 'tool_calls' },
    usage,
    warnings: [],
  }
}

const textStep = {
  content: [{ type: 'text' as const, text: 'Done.' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage,
  warnings: [],
}

async function runTurn(steps: Array<ReturnType<typeof toolCallStep>>) {
  const called: string[] = []
  const recordingTool = (name: string) =>
    tool({
      inputSchema: z.object({}),
      execute: async () => {
        called.push(name)
        return { ok: true }
      },
    })
  let step = 0
  const model = new MockLanguageModelV4({
    doGenerate: async () => steps[step++] ?? textStep,
  })
  const stopWhen = IssueRunSubAgent.prototype['turnStopConditions']()
  await generateText({
    model,
    prompt: 'triage customer feedback',
    tools: {
      create_child_issue: recordingTool('create_child_issue'),
      create_work_product: recordingTool('create_work_product'),
    },
    stopWhen,
  })
  return { called, modelCalls: step }
}

describe('issue run turn stop conditions', () => {
  it('keeps the turn going after create_child_issue so the work product is created', async () => {
    const { called } = await runTurn([
      toolCallStep('create_child_issue'),
      toolCallStep('create_work_product'),
    ])

    expect(called).toEqual(['create_child_issue', 'create_work_product'])
  })

  it('ends the turn after create_work_product', async () => {
    const { called, modelCalls } = await runTurn([
      toolCallStep('create_work_product'),
      toolCallStep('create_child_issue'),
    ])

    expect(called).toEqual(['create_work_product'])
    expect(modelCalls).toBe(1)
  })

  it('ends a decompose-only turn when the model stops calling tools', async () => {
    const { called, modelCalls } = await runTurn([
      toolCallStep('create_child_issue'),
    ])

    expect(called).toEqual(['create_child_issue'])
    expect(modelCalls).toBe(2)
  })
})
