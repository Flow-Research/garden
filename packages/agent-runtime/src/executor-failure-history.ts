import { isToolUIPart, type ModelMessage, type UIMessage } from 'ai'
import {
  executorFailureModelOutput,
  extractExecutorToolFailure,
} from './executor-codemode'
import { EXECUTOR_TOOL_KEY_PREFIX } from './runtime-mcp-controller'

type SavedToolOutput = {
  input: unknown
  output: unknown
}

/** Indexes the raw Executor outputs that Think already converted into history. */
function savedToolOutputs(messages: UIMessage[]) {
  const outputs = new Map<string, SavedToolOutput>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (!isToolUIPart(part)) continue
      if (part.state === 'output-available') {
        outputs.set(part.toolCallId, {
          input: part.input,
          output: part.output,
        })
      } else if (part.state === 'output-error') {
        outputs.set(part.toolCallId, {
          input: part.input,
          output: part.errorText,
        })
      }
    }
  }
  return outputs
}

/**
 * Re-applies the plain-language failure copy to model history. Think converts
 * saved messages before `beforeTurn`, using the raw MCP tools that have no
 * `toModelOutput`; without this the next turn would see the raw exception.
 */
export function redactSavedExecutorFailures(input: {
  modelMessages: ModelMessage[]
  uiMessages: UIMessage[]
}): ModelMessage[] {
  const saved = savedToolOutputs(input.uiMessages)
  if (saved.size === 0) return input.modelMessages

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
      const savedOutput = saved.get(part.toolCallId)
      const failure =
        savedOutput && part.toolName.startsWith(EXECUTOR_TOOL_KEY_PREFIX)
          ? extractExecutorToolFailure({
              output: savedOutput.output,
              toolName: part.toolName,
              toolInput: savedOutput.input,
            })
          : null
      if (!savedOutput || !failure) {
        content.push(part)
        continue
      }
      contentChanged = true
      content.push({
        ...part,
        output: { type: 'text', value: executorFailureModelOutput(failure) },
      })
    }

    if (contentChanged) changed = true
    messages.push(contentChanged ? { ...message, content } : message)
  }

  return changed ? messages : input.modelMessages
}
