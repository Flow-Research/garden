/**
 * The lowest word overlap that links a reworded passage to an earlier one: one
 * changed word in a five-word sentence. The labelled examples in
 * `repeat-matching.test.ts` set it. Overlap only ever adds a label.
 */
const SIMILAR_OVERLAP = 0.8

type ReviewedFinding = {
  id: string
  operationKey: string
  supportingPassage: string
  decidedAt: Date | null
}

export type FindingMatch =
  | { kind: 'duplicate' }
  | { kind: 'similar'; proposalId: string }
  | { kind: 'new' }

export const collapseSpacing = (value: string) =>
  value.trim().replace(/\s+/gu, ' ')

/**
 * A word whose only capital is its first letter. Case carries meaning in words
 * with other capitals (`MBps`, `mW`, `US`) and right after a number (`5 Mg`).
 */
const capitalizedWord =
  /(?<![\p{L}\p{M}]|\p{N}[\s-]?)\p{Lu}[\p{Ll}\p{M}]*(?![\p{L}\p{M}])/gu

const plainStyle = (value: string) =>
  collapseSpacing(value)
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[“”„‟]/gu, '"')
    .replace(/[‐‑‒–—―−]/gu, '-')
    .replace(capitalizedWord, (word) => word.toLowerCase())

/** Keeps `?`, `!` and an ellipsis, which can change what a passage says. */
const ignoringFormat = (value: string) =>
  plainStyle(value).replace(/(?<![.,;:])[.,;:]$/u, '')

const wordChar = String.raw`[\p{L}\p{M}\p{N}]`
const wordEdge = `(?:(?<!${wordChar})|(?!${wordChar}))`

/** Whether `text` holds all of `part` without cutting a word at either end. */
const contains = (text: string, part: string) =>
  part !== '' &&
  new RegExp(
    wordEdge + part.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`) + wordEdge,
    'u',
  ).test(text)

const words = (value: string) =>
  value.toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[.,]\p{N}+)*/gu) ?? []

/** Dice coefficient over words, counting repeats: 0 shares none, 1 shares all. */
export function wordOverlap(left: string, right: string) {
  const leftWords = words(left)
  const rightWords = words(right)
  const unmatched = [...rightWords]
  const shared = leftWords.filter((word) => {
    const at = unmatched.indexOf(word)
    if (at !== -1) unmatched.splice(at, 1)
    return at !== -1
  })
  const total = leftWords.length + rightWords.length
  return total === 0 ? 0 : (2 * shared.length) / total
}

/** Returns the value's place among equal values seen before it. */
function positionCounter() {
  const seen = new Map<string, number>()
  return (value: string) => {
    const position = seen.get(value) ?? 0
    seen.set(value, position + 1)
    return position
  }
}

/**
 * Compares one extraction's findings with reviewed findings from the same
 * workspace and file, in extraction order. Only the same finding, give or take
 * formatting, is a duplicate. A similar passage can say the opposite, so it is
 * reported as `similar` and never hidden.
 */
export async function matchFindings<Finding extends { passage: string }>({
  findings,
  notes,
  reviewed,
  runId,
  proposalKeyOf,
}: {
  findings: readonly Finding[]
  notes: string
  reviewed: readonly ReviewedFinding[]
  runId: string
  /** Rebuilds the stored identity of a finding from its passage and position. */
  proposalKeyOf: (passage: string, position: number) => Promise<string>
}): Promise<{ finding: Finding; proposalKey: string; match: FindingMatch }[]> {
  const exactPosition = positionCounter()
  const identified = await Promise.all(
    findings
      .map((finding) => {
        const passage = collapseSpacing(finding.passage)
        return {
          finding,
          passage,
          plain: ignoringFormat(passage),
          position: exactPosition(passage),
        }
      })
      .map(async (item) => ({
        ...item,
        proposalKey: await proposalKeyOf(item.passage, item.position),
      })),
  )
  const isReviewed = (proposalKey: string) =>
    reviewed.some((item) =>
      item.operationKey.startsWith(`${runId}:${proposalKey}:`),
    )

  const notesText = plainStyle(notes)
  const earlier = reviewed.map((item) => {
    const plain = ignoringFormat(item.supportingPassage)
    return { item, plain, inNotes: contains(notesText, plain) }
  })

  // Exact matches claim their reviewed finding first. What is left on each side
  // of a passage pairs up by position, whatever the formatting.
  const repeated = new Set(
    identified.filter(({ proposalKey }) => isReviewed(proposalKey)),
  )
  const claimedKeys = new Set(
    [...repeated].map(({ proposalKey }) => proposalKey),
  )
  for (const plain of new Set(identified.map((current) => current.plain))) {
    const group = identified.filter((current) => current.plain === plain)
    const unclaimed = group.filter((current) => !repeated.has(current))
    const passages = new Set(
      earlier
        .filter((other) => other.plain === plain)
        .map(({ item }) => collapseSpacing(item.supportingPassage)),
    )
    const openPositions = await Promise.all(
      [...passages].map(async (passage) => {
        const keys = await Promise.all(
          group.map((_, position) => proposalKeyOf(passage, position)),
        )
        // Claimed findings no longer hold a place, so later ones move up.
        return keys
          .filter((key) => !claimedKeys.has(key))
          .flatMap((key, position) => (isReviewed(key) ? [position] : []))
      }),
    )
    let next = 0
    for (const position of openPositions.flat().sort((a, b) => a - b)) {
      // Differently formatted passages can share a position; take the next one.
      const at = Math.max(position, next)
      const current = unclaimed[at]
      if (current) repeated.add(current)
      next = at + 1
    }
  }

  const match = (current: (typeof identified)[number]): FindingMatch => {
    if (repeated.has(current)) return { kind: 'duplicate' }
    let closest: { item: ReviewedFinding; overlap: number } | undefined
    for (const { item, plain, inNotes } of earlier) {
      // Another finding from the same passage, not a reworded one.
      if (plain === current.plain) continue
      const overlap = wordOverlap(item.supportingPassage, current.passage)
      const similar = inNotes
        ? contains(plain, current.plain) || contains(current.plain, plain)
        : overlap >= SIMILAR_OVERLAP
      if (!similar) continue
      const later =
        (item.decidedAt?.getTime() ?? 0) >
        (closest?.item.decidedAt?.getTime() ?? 0)
      if (
        !closest ||
        overlap > closest.overlap ||
        (overlap === closest.overlap && later)
      )
        closest = { item, overlap }
    }
    return closest
      ? { kind: 'similar', proposalId: closest.item.id }
      : { kind: 'new' }
  }
  return identified.map((current) => ({
    finding: current.finding,
    proposalKey: current.proposalKey,
    match: match(current),
  }))
}
