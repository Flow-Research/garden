import { personSourceKey } from '@garden/brain/services/person'

type Member = { userId: string; name: string }

type Owner =
  | { kind: 'resolved'; userId: string; personKey: string }
  | { kind: 'ambiguous' }
  | { kind: 'external' }
  | { kind: 'unmatched' }
  | { kind: 'unassigned' }
  | { kind: 'unresolved' }

const normalize = (name: string) =>
  name.trim().replace(/\s+/gu, ' ').toLowerCase()

const pronoun =
  /^(?:i|me|myself|we|us|you|he|him|she|her|they|them|it|someone|anyone|everyone|everybody|all)$/u
const group = /(?:^| )(?:team|group|department|committee|staff)$| (?:and|&) /u

/** Indexes one workspace's current members without using attendance or read access. */
export function createOwnerResolver(members: readonly Member[]) {
  const names = new Map<string, Owner>()
  for (const { userId, name } of members) {
    const full = normalize(name)
    if (!full) continue
    const first = full.split(' ', 1)[0]
    // A one-word display name and another member's first name compete equally.
    for (const key of [full, first]) {
      if (!key) continue
      const previous = names.get(key)
      if (!previous) {
        names.set(key, {
          kind: 'resolved',
          userId,
          personKey: personSourceKey(userId),
        })
      } else if (previous.kind === 'resolved' && previous.userId !== userId) {
        names.set(key, { kind: 'ambiguous' })
      }
    }
  }

  return (ownerWording: string | null): Owner => {
    if (ownerWording === null) return { kind: 'unassigned' }
    const name = normalize(ownerWording)
    if (pronoun.test(name) || group.test(name)) return { kind: 'unresolved' }
    if (/ \((?:vendor|external)\)$/u.test(name)) return { kind: 'external' }
    return names.get(name) ?? { kind: 'unmatched' }
  }
}
