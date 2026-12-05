/**
 * Entity chip colors use existing util token vars (resolved by CSS in both
 * themes) and a deterministic hash so the same Team or project always renders
 * the same dot without storing a color in the database.
 */
const HASH_COLOR_TOKENS = [
  'var(--util-color-10)',
  'var(--util-color-11)',
  'var(--util-color-14)',
  'var(--util-color-1)',
] as const

export function hashColor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return HASH_COLOR_TOKENS[hash % HASH_COLOR_TOKENS.length]!
}

/** Team chip dot color. Thin alias over the shared hash. */
export function teamColor(teamId: string): string {
  return hashColor(teamId)
}

/**
 * Bounds the kanban board on Team pages. Those pages scroll as a whole, so an
 * unbounded board grows with its tallest column; a viewport-tall frame lets
 * each column scroll on its own instead.
 */
export const TEAM_BOARD_FRAME_CLASS =
  'flex h-[calc(100dvh-8rem)] min-h-[28rem] flex-col'
