/**
 * Gemini's Drive export (`text/plain`) puts each section heading on its own
 * line: a "Next steps" checklist near the top, then `Summary`, `Decisions`,
 * `Next steps` and `Details`, then the transcript. Garden reads the first two
 * sections as Gemini wrote them, without a model call.
 */
const SECTION_HEADINGS = new Set([
  'summary',
  'decisions',
  'next steps',
  'suggested next steps',
  'details',
  'transcript',
  'meeting records',
  'attachments',
])

const MAX_SUMMARY_CHARS = 1_200
const MAX_DECISIONS = 12
const EXCERPT_LINES = 3
const MAX_EXCERPT_CHARS = 400

const heading = (line: string) =>
  SECTION_HEADINGS.has(
    line
      .trim()
      .replace(/:$/, '')
      .replace(/\s+transcript$/i, '')
      .toLowerCase(),
  )

const DATE_LINE =
  /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}, \d{4}$/i

const bullet = (line: string) => line.replace(/^\s*(?:[-*•▪◦]|\d+\.)\s+/, '')

function section(lines: readonly string[], name: string) {
  const start = lines.findIndex((line) => line.trim().toLowerCase() === name)
  if (start === -1) return null
  const end = lines.findIndex((line, i) => i > start && heading(line))
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .map((line) => line.trim())
    .filter(Boolean)
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`

export type GeminiNotesPreview = {
  /** `summary` is Gemini's Summary; `excerpt` is the opening lines, never called a summary. */
  lead: { kind: 'summary' | 'excerpt'; text: string } | null
  decisions: string[]
}

/** Reads Gemini's own Summary and Decisions from exported notes text. */
export function previewGeminiNotes(body: string): GeminiNotesPreview {
  const lines = body.split(/\r?\n/)
  const summary = section(lines, 'summary')
  const decisions = (section(lines, 'decisions') ?? [])
    .map(bullet)
    .filter(Boolean)
    .slice(0, MAX_DECISIONS)
  if (summary?.length)
    return {
      lead: {
        kind: 'summary',
        text: clip(summary.join('\n'), MAX_SUMMARY_CHARS),
      },
      decisions,
    }
  const opening = lines
    .map((line) => line.trim())
    .filter((line) => line && !heading(line) && !DATE_LINE.test(line))
    .slice(0, EXCERPT_LINES)
  return {
    lead: opening.length
      ? { kind: 'excerpt', text: clip(opening.join('\n'), MAX_EXCERPT_CHARS) }
      : null,
    decisions,
  }
}
