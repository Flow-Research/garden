import { stepCountIs, streamText, tool } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  CHAT_FINAL_STEP_INSTRUCTIONS,
  CHAT_MAX_STEPS,
  chatFinalStep,
} from './chat-step-limit'

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
}

type Chunk = Record<string, unknown>
const stream = (chunks: Chunk[]) => ({
  stream: new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] })
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  }),
})
const toolCall = (id: string) => [
  {
    type: 'tool-call',
    toolCallId: id,
    toolName: 'brain_search',
    input: '{"query":"x"}',
  },
  {
    type: 'finish',
    finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    usage,
  },
]
const text = (value: string) => [
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: value },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
]

/** Runs the AI SDK loop the way Think does: a step cap plus our prepareStep. */
async function runTurn(answerAfter: number | null) {
  const calls: { tools: number; finalNote: boolean }[] = []
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const step = calls.length
      calls.push({
        tools: options.tools?.length ?? 0,
        finalNote: JSON.stringify(options.prompt).includes(
          CHAT_FINAL_STEP_INSTRUCTIONS,
        ),
      })
      // A model that only answers once its tools are gone.
      const answer = options.tools?.length ? step === answerAfter : true
      return stream(answer ? text('answer') : toolCall(`c${step}`))
    },
  })
  const result = streamText({
    model,
    prompt: 'what did we decide?',
    tools: {
      brain_search: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async () => ({ hits: [] }),
      }),
    },
    stopWhen: stepCountIs(CHAT_MAX_STEPS),
    prepareStep: ({ stepNumber, messages }) =>
      chatFinalStep({ stepNumber, maxSteps: CHAT_MAX_STEPS, messages }),
  })
  return { text: await result.text, calls }
}

describe('chat step limit', () => {
  it('ends a turn that keeps calling tools with a text answer', async () => {
    const { text: answer, calls } = await runTurn(null)
    expect(answer).toBe('answer')
    expect(calls).toHaveLength(CHAT_MAX_STEPS)
    expect(calls.slice(0, -1).every((c) => c.tools === 1 && !c.finalNote)).toBe(
      true,
    )
    expect(calls.at(-1)).toEqual({ tools: 0, finalNote: true })
  })

  it('leaves a turn that answers early unchanged', async () => {
    const { text: answer, calls } = await runTurn(2)
    expect(answer).toBe('answer')
    expect(calls).toHaveLength(3)
    expect(calls.every((c) => c.tools === 1 && !c.finalNote)).toBe(true)
  })

  it('changes nothing before the last step', () => {
    expect(
      chatFinalStep({
        stepNumber: CHAT_MAX_STEPS - 2,
        maxSteps: CHAT_MAX_STEPS,
        messages: [],
      }),
    ).toBeUndefined()
  })

  it('still pauses for approval instead of forcing an answer', async () => {
    let calls = 0
    const model = new MockLanguageModelV3({
      doStream: async () => stream(toolCall(`c${calls++}`)),
    })
    const result = streamText({
      model,
      prompt: 'send it',
      tools: {
        brain_search: tool({
          inputSchema: z.object({ query: z.string() }),
          needsApproval: true,
          execute: async () => ({ hits: [] }),
        }),
      },
      stopWhen: stepCountIs(CHAT_MAX_STEPS),
      prepareStep: ({ stepNumber, messages }) =>
        chatFinalStep({ stepNumber, maxSteps: CHAT_MAX_STEPS, messages }),
    })
    const parts: string[] = []
    for await (const part of result.fullStream) parts.push(part.type)
    expect(calls).toBe(1)
    expect(parts).toContain('tool-approval-request')
  })
})
