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
  truncated: boolean
}

// Defaults from `truncateOlderMessages` in agents/experimental/memory/utils.
const TRUNCATE_KEEP_RECENT = 4
const MAX_OLD_TOOL_OUTPUT_CHARS = 500

/** Indexes the raw Executor outputs that Think already converted into history. */
function savedToolOutputs(messages: UIMessage[]) {
  const outputs = new Map<string, SavedToolOutput>()
  for (const [index, message] of messages.entries()) {
    const truncated =
      messages.length > TRUNCATE_KEEP_RECENT &&
      index < messages.length - TRUNCATE_KEEP_RECENT
    for (const part of message.parts) {
      if (!isToolUIPart(part)) continue
      if (part.state === 'output-available') {
        outputs.set(part.toolCallId, {
          input: part.input,
          output: part.output,
          error: undefined,
          truncated,
        })
      } else if (part.state === 'output-error') {
        outputs.set(part.toolCallId, {
          input: part.input,
          output: undefined,
          error: part.errorText,
          truncated,
        })
      }
    }
  }
  return outputs
}

/** Matches the string truncation marker and bound used by Think. */
function truncateOldToolOutput(value: string) {
  if (value.length <= MAX_OLD_TOOL_OUTPUT_CHARS) return value
  const suffix = `... [truncated ${value.length} chars]`
  return `${value.slice(0, MAX_OLD_TOOL_OUTPUT_CHARS - suffix.length)}${suffix}`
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
      const value = executorFailureModelOutput(failure)
      content.push({
        ...part,
        output: {
          type: 'text',
          value: savedOutput.truncated ? truncateOldToolOutput(value) : value,
        },
      })
    }

    if (contentChanged) changed = true
    messages.push(contentChanged ? { ...message, content } : message)
  }

  return changed ? messages : input.modelMessages
}
