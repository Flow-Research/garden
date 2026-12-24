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

const plainStyle = (value: string) =>
  collapseSpacing(value)
    .toLowerCase()
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[“”„‟]/gu, '"')
    .replace(/[‐‑‒–—―−]/gu, '-')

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
  plainStyle(value).match(/[\p{L}\p{M}\p{N}]+(?:[.,]\p{N}+)*/gu) ?? []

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
  const formatPosition = positionCounter()
  const identified = await Promise.all(
    findings
      .map((finding) => {
        const passage = collapseSpacing(finding.passage)
        const plain = ignoringFormat(finding.passage)
        return {
          finding,
          passage,
          plain,
          position: exactPosition(passage),
          plainPosition: formatPosition(plain),
        }
      })
      .map(async (item) => ({
        ...item,
        proposalKey: await proposalKeyOf(item.passage, item.position),
      })),
  )
  const hasKey = (item: ReviewedFinding, proposalKey: string) =>
    item.operationKey.startsWith(`${runId}:${proposalKey}:`)

  const notesText = plainStyle(notes)
  const earlier = reviewed.map((item) => ({
    item,
    plain: ignoringFormat(item.supportingPassage),
    inNotes: contains(notesText, plainStyle(item.supportingPassage)),
    // An earlier finding that is still here cannot also stand for another one.
    returned: identified.some(({ proposalKey }) => hasKey(item, proposalKey)),
  }))

  const match = async (
    current: (typeof identified)[number],
  ): Promise<FindingMatch> => {
    if (reviewed.some((item) => hasKey(item, current.proposalKey)))
      return { kind: 'duplicate' }
    let closest: { item: ReviewedFinding; overlap: number } | undefined
    for (const { item, plain, inNotes, returned } of earlier) {
      if (plain === current.plain) {
        // One passage can hold several findings, so its position must match too.
        const key = await proposalKeyOf(
          collapseSpacing(item.supportingPassage),
          current.plainPosition,
        )
        if (!returned && hasKey(item, key)) return { kind: 'duplicate' }
        continue
      }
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
  return Promise.all(
    identified.map(async (current) => ({
      finding: current.finding,
      proposalKey: current.proposalKey,
      match: await match(current),
    })),
  )
}
