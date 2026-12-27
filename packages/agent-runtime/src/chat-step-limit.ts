import type { ModelMessage, PrepareStepResult, ToolSet } from 'ai'

/** Model steps a chat turn may take. Matches the run sub-agents. */
export const CHAT_MAX_STEPS = 30

export const CHAT_FINAL_STEP_INSTRUCTIONS =
  'This is your last step in this turn and tools are now off. Answer the user now with what you found. Say plainly what you could not find or check, and suggest one next step.'

/**
 * Think stops a turn after `maxSteps` steps. A model that spends every step on
 * tool calls ends the turn with no text, so the last step has no tools and an
 * instruction to answer. Think applies the same rule to structured output.
 */
export function chatFinalStep<TOOLS extends ToolSet = ToolSet>(step: {
  stepNumber: number
  maxSteps: number
  messages: ModelMessage[]
}): PrepareStepResult<TOOLS> | undefined {
  if (step.stepNumber < step.maxSteps - 1) return undefined
  return {
    activeTools: [],
    toolChoice: 'none',
    messages: [
      ...step.messages,
      // The AI SDK refuses system messages after the prompt starts.
      { role: 'user', content: CHAT_FINAL_STEP_INSTRUCTIONS },
    ],
  }
}
