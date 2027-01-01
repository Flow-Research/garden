/**
 * Note canonical-key prefixes owned by Garden writers, mapped to the only
 * canonical types allowed to use each one. `addItem` matches an existing Note
 * by canonical value alone, so a second writer using one of these prefixes
 * would overwrite or delete another writer's copy.
 */
export const RESERVED_NOTE_KEY_PREFIXES = {
  'user:': ['user'],
  'team:': ['team'],
  'task:': ['task'],
  'project:': ['project'],
  // Live Gemini notes (`gdrive`) and published approval snapshots
  // (`gdrive_approved`) share the prefix; `#approved` keeps their values apart.
  'gdrive:': ['gdrive', 'gdrive_approved'],
  'c6:': ['c6'],
} as const satisfies Record<string, readonly string[]>

/** Returns why a Note canonical key breaks the reserved-prefix rule, if it does. */
export const reservedNoteKeyViolation = (canonical: {
  readonly type: string
  readonly value: string
}): string | undefined => {
  for (const [prefix, owners] of Object.entries(RESERVED_NOTE_KEY_PREFIXES)) {
    if (
      canonical.value.startsWith(prefix) &&
      !(owners as readonly string[]).includes(canonical.type)
    ) {
      return owners.length === 1
        ? `canonical value prefix ${prefix} is reserved for canonical type ${owners[0]}`
        : `canonical value prefix ${prefix} is reserved for canonical types ${owners.join(', ')}`
    }
  }
  return undefined
}
