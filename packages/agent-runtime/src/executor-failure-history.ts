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

const THINK_TRUNCATION_MARKER = /\.\.\. \[truncated \d+ chars\]/

/** Think marks the older tool results it cut with a fixed suffix. */
function wasTruncatedByThink(output: unknown) {
  return THINK_TRUNCATION_MARKER.test(JSON.stringify(output ?? ''))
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
          error: undefined,
        })
      } else if (part.state === 'output-error') {
        outputs.set(part.toolCallId, {
          input: part.input,
          output: undefined,
          error: part.errorText,
        })
      }
    }
  }
  return outputs
}

/**
 * Re-applies the plain-language failure copy to model history. Think converts
 * saved messages before `beforeTurn`, using raw MCP tools that have no
 * `toModelOutput`; without this the next turn would see the raw exception.
 *
 * Think's `includeMcpTools = false` path is not usable here: it requires the
 * wrapped MCP tools in `getTools()`, but Garden prepares and filters MCP tools
 * per turn in `beforeTurn`, after Think assembles history. Instead, keep the
 * diagnostic only when Think already left that result intact, and fall back to
 * the plain sentence for a result Think truncated.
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
      const value = wasTruncatedByThink(part.output)
        ? failure.userMessage
        : executorFailureModelOutput(failure)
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
