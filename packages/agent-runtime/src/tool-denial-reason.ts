/**
 * Garden refuses a tool call with its own sentence when a Team policy, an
 * agent's permissions, or the turn's selected integration forbids it. Those
 * sentences are written for people, so the chat timeline can show them. Raw
 * exceptions from a provider or the sandbox stay out of normal mode.
 *
 * The matcher reads the copy Garden writes in `agent-do.ts` and
 * `@garden/core/teams/agent-policy.ts`; keep both in step when the wording
 * changes.
 */
const TEAM_POLICY_REASONS = [
  /^The .+ connector is turned off by .+ Team policy\.$/,
  /^.+ tools are turned off by .+ Team policy\.$/,
  /^.+ actions are blocked by .+ Team policy\.$/,
]

/** Returns the user-facing sentence for a Garden refusal, or null. */
export function gardenToolDenialMessage(
  message: string | undefined,
): string | null {
  if (typeof message !== 'string') return null
  const text = message.trim()
  if (!text) return null
  // Route reasons end with a model-only instruction that names the tool.
  const userFacing = text.replace(/\s+Do not call .*$/s, '').trim()
  if (TEAM_POLICY_REASONS.some((pattern) => pattern.test(text))) return text
  if (/^Tool .+ is not allowed for this agent\.$/.test(text)) {
    return "Garden isn't allowed to use that tool for this agent."
  }
  if (
    /^Only tools from the selected .+ integration can be used in this turn\.$/.test(
      userFacing,
    )
  ) {
    return userFacing
  }
  if (
    /^This turn can use discovered tools from the connected .+ integration\.$/.test(
      userFacing,
    )
  ) {
    return userFacing
  }
  if (
    /^.+ is not connected\. Ask the user to connect it before calling its tools\.$/.test(
      text,
    )
  ) {
    return text
  }
  if (userFacing === 'Use the direct Decide tools.') return userFacing
  return null
}
