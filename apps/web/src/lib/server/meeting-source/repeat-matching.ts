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
  createdAt: Date | null
  sourceDocumentRevision: string | null
}

/** A card submitted earlier for a finding from the same file, reviewed or not. */
type SubmittedFinding = Pick<
  ReviewedFinding,
  'supportingPassage' | 'createdAt' | 'sourceDocumentRevision'
> & { similarToProposalId: string | null }

/** How a finding relates to reviewed ones: only a `duplicate` gets no card. */
export type FindingMatch =
  | { kind: 'duplicate' }
  | { kind: 'similar'; proposalId: string }
  | { kind: 'new' }

/**
 * Makes spacing irrelevant when comparing text. Stored `operationKey` values
 * hash its output, so changing it stops reviewed findings from matching.
 */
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

/**
 * Whether formatted notes hold a formatted passage. The notes keep a capital
 * right after a number, such as a date or time on the line before, so the
 * passage's first word may be capitalized there.
 */
const notesContain = (notesText: string, plain: string) =>
  contains(notesText, plain) ||
  contains(
    notesText,
    plain.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase()),
  )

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
  submitted,
  runId,
  proposalKeyOf,
}: {
  findings: readonly Finding[]
  notes: string
  reviewed: readonly ReviewedFinding[]
  submitted: readonly SubmittedFinding[]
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
    return { item, plain, inNotes: notesContain(notesText, plain) }
  })

  const submissions = submitted
    .map((item) => ({ item, plain: ignoringFormat(item.supportingPassage) }))
    .sort(
      (a, b) =>
        (b.item.createdAt?.getTime() ?? 0) - (a.item.createdAt?.getTime() ?? 0),
    )
  /**
   * The latest card for this passage that was submitted from the same notes as
   * the reviewed finding, or after it. The two were compared while both could
   * be in the notes, so deleting the reviewed one does not make this a rewording.
   */
  const comparedBefore = (plain: string, other: ReviewedFinding) =>
    submissions.find(
      ({ item, plain: submittedPlain }) =>
        submittedPlain === plain &&
        ((item.sourceDocumentRevision !== null &&
          item.sourceDocumentRevision === other.sourceDocumentRevision) ||
          (item.createdAt?.getTime() ?? 0) > (other.createdAt?.getTime() ?? 0)),
    )?.item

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
    const passages = new Set(
      earlier
        .filter((other) => other.plain === plain)
        .map(({ item }) => collapseSpacing(item.supportingPassage)),
    )
    const openPlaces = await Promise.all(
      [...passages].map(async (passage) => {
        // Stored positions count one passage's findings, so a finding claimed
        // by a differently formatted passage holds no place among them.
        const places = group.filter(
          (current) => !repeated.has(current) || current.passage === passage,
        )
        const keys = await Promise.all(
          places.map((_, position) => proposalKeyOf(passage, position)),
        )
        return keys.flatMap((key, position) => {
          if (!isReviewed(key) || claimedKeys.has(key)) return []
          // When an exact match sits in this place, its own place is free
          // instead: formatting changed on a finding before it.
          let current = places[position]
          while (current && repeated.has(current))
            current = places[current.position]
          return current ? [group.indexOf(current)] : []
        })
      }),
    )
    for (const place of openPlaces.flat().sort((a, b) => a - b)) {
      // Different spellings can share a place. Wrap only when later places are taken.
      const current =
        group.slice(place).find((item) => !repeated.has(item)) ??
        group.slice(0, place).find((item) => !repeated.has(item))
      if (current) repeated.add(current)
    }
  }

  const match = (current: (typeof identified)[number]): FindingMatch => {
    if (repeated.has(current)) return { kind: 'duplicate' }
    let closest: { item: ReviewedFinding; overlap: number } | undefined
    for (const { item, plain, inNotes } of earlier) {
      // Another finding from the same passage, not a reworded one.
      if (plain === current.plain) continue
      const overlap = wordOverlap(item.supportingPassage, current.passage)
      const before = inNotes ? undefined : comparedBefore(current.plain, item)
      const similar = inNotes
        ? contains(plain, current.plain) || contains(current.plain, plain)
        : before
          ? before.similarToProposalId === item.id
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
