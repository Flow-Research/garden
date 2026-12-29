import { isToolUIPart, type ModelMessage, type UIMessage } from 'ai'
import {
  executorFailureModelOutput,
  extractExecutorToolFailure,
} from './executor-codemode'
import { EXECUTOR_TOOL_KEY_PREFIX } from './runtime-mcp-controller'

type SavedToolOutput = {
  input: unknown
  output: unknown
  error: unknown
}

/**
 * Think clips every older tool result to 500 serialized characters
 * (`maxToolOutputChars` default). A rewritten failure must fit the same budget
 * or the next turn's history would grow past Think's own bound.
 */
const MAX_SAVED_FAILURE_CHARS = 500

/**
 * Indexes the raw Executor outputs that Think already converted into history.
 * Tool-call ids repeat across turns, so each id keeps every result in transcript
 * order and they are consumed one per model result, the way Think matches them.
 * A `null` entry marks a part that produces a result without a failure to
 * classify, so the order still lines up.
 */
function savedToolOutputs(messages: UIMessage[]) {
  const queues = new Map<string, (SavedToolOutput | null)[]>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (!isToolUIPart(part)) continue
      if ('providerExecuted' in part && part.providerExecuted === true) continue
      const output =
        part.state === 'output-available'
          ? { input: part.input, output: part.output, error: undefined }
          : part.state === 'output-error'
            ? { input: part.input, output: undefined, error: part.errorText }
            : null
      const queue = queues.get(part.toolCallId) ?? []
      queue.push(output)
      queues.set(part.toolCallId, queue)
    }
  }
  return queues
}

/**
 * Re-applies the plain-language failure copy to model history. Think converts
 * saved messages before `beforeTurn`, using raw MCP tools that have no
 * `toModelOutput`; without this the next turn would see the raw exception.
 *
 * Think's `includeMcpTools = false` path is not usable here: it requires the
 * wrapped MCP tools in `getTools()`, but Garden prepares and filters MCP tools
 * per turn in `beforeTurn`, after Think assembles history. Instead, cap the
 * text written here: Think may clip a large result structurally or replace it
 * wholesale, so no marker string can be trusted to say what it did, but a
 * rewrite that fits the same character budget cannot grow the history.
 */
export function redactSavedExecutorFailures(input: {
  modelMessages: ModelMessage[]
  uiMessages: UIMessage[]
}): ModelMessage[] {
  const queues = savedToolOutputs(input.uiMessages)
  if (queues.size === 0) return input.modelMessages

  let changed = false
  const messages: ModelMessage[] = []
  for (const message of input.modelMessages) {
    if (message.role !== 'tool') {
      messages.push(message)
      continue
    }

    let contentChanged = false
    const content: typeof message.content = []
    for (const part of message.content) {
      if (part.type !== 'tool-result') {
        content.push(part)
        continue
      }
      const savedOutput = queues.get(part.toolCallId)?.shift()
      const failure =
        savedOutput && part.toolName.startsWith(EXECUTOR_TOOL_KEY_PREFIX)
          ? extractExecutorToolFailure({
              output: savedOutput.output,
              error: savedOutput.error,
              toolName: part.toolName,
              toolInput: savedOutput.input,
            })
          : null
      if (!savedOutput || !failure) {
        content.push(part)
        continue
      }
      contentChanged = true
      const modelOutput = executorFailureModelOutput(failure)
      const value =
        modelOutput.length > MAX_SAVED_FAILURE_CHARS
          ? failure.userMessage
          : modelOutput
      content.push({
        ...part,
        output: {
          // Keep the provider's error flag for saved output-error results.
          type:
            part.output.type === 'error-text' ||
            part.output.type === 'error-json'
              ? part.output.type
              : 'text',
          value,
        },
      })
    }

    if (contentChanged) changed = true
    messages.push(contentChanged ? { ...message, content } : message)
  }

  return changed ? messages : input.modelMessages
}
