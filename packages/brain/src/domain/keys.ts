/**
 * Note canonical-key prefixes owned by Garden's database sync, mapped to the
 * only canonical type allowed to use each one. `addItem` matches an existing
 * Note by canonical value alone, so a second writer using one of these
 * prefixes would overwrite or delete a synced copy.
 */
export const RESERVED_NOTE_KEY_PREFIXES = {
  'user:': 'user',
  'team:': 'team',
  'task:': 'task',
  'project:': 'project',
  'gdrive:': 'gdrive',
  'c6:': 'c6',
} as const satisfies Record<string, string>

/** Returns why a Note canonical key breaks the reserved-prefix rule, if it does. */
export const reservedNoteKeyViolation = (canonical: {
  readonly type: string
  readonly value: string
}): string | undefined => {
  for (const [prefix, owner] of Object.entries(RESERVED_NOTE_KEY_PREFIXES)) {
    if (canonical.value.startsWith(prefix) && canonical.type !== owner) {
      return `canonical value prefix ${prefix} is reserved for canonical type ${owner}`
    }
  }
  return undefined
}
