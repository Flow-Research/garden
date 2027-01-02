/**
 * Gemini's Drive export (`text/plain`) puts each section heading on its own
 * line: a "Next steps" checklist near the top, then `Summary`, `Decisions`,
 * `Next steps` and `Details`, then the transcript. Garden reads the Summary
 * and Decisions as Gemini wrote them, without a model call, and never
 * rewords or drops their text.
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

const EXCERPT_PARAGRAPHS = 3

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

const BULLET = /^\s*(?:[-*•▪◦]|\d+\.)\s+/

/** A section's lines, trimmed, with blank lines kept as paragraph breaks. */
function section(lines: readonly string[], name: string) {
  const start = lines.findIndex((line) => line.trim().toLowerCase() === name)
  if (start === -1) return null
  const end = lines.findIndex((line, i) => i > start && heading(line))
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .map((line) => line.trim())
}

/** Splits lines into paragraphs at blank lines. */
function paragraphs(lines: readonly string[]) {
  const result: string[][] = []
  let current: string[] = []
  for (const line of lines) {
    if (line) current.push(line)
    else if (current.length) {
      result.push(current)
      current = []
    }
  }
  if (current.length) result.push(current)
  return result
}

/** A short line with no sentence punctuation reads as a heading. */
const headingLike = (line: string) =>
  !/[.!?:;,]$/.test(line) && line.split(/\s+/).length <= 10

/** A summary topic, or an untitled paragraph when its first line is not a heading. */
export type NotesTopic = { title: string | null; body: string }

/** A decision. `title` is set only when the line clearly starts with one. */
export type NotesItem = { title: string | null; text: string }

/**
 * `decided` and `discussing` are Gemini's "Aligned" and "Needs Further
 * Discussion" groups. `ungrouped` holds items that came before any label.
 * `other` is a label Garden does not know, kept as written.
 */
export type DecisionGroupKind = 'decided' | 'discussing' | 'ungrouped' | 'other'

export type DecisionGroup = {
  kind: DecisionGroupKind
  label: string
  items: NotesItem[]
}

export type GeminiNotesPreview = {
  /**
   * `summary` is Gemini's Summary: the first paragraph is the takeaway and
   * each later paragraph is a topic. `excerpt` is the opening paragraphs of
   * notes with no Summary, never called a summary.
   */
  lead:
    | { kind: 'summary'; takeaway: string; topics: NotesTopic[] }
    | { kind: 'excerpt'; paragraphs: string[] }
    | null
  decisions: DecisionGroup[]
}

const KNOWN_LABELS = new Map<string, DecisionGroupKind>([
  ['aligned', 'decided'],
  ['needs further discussion', 'discussing'],
])

const labelKey = (line: string) => line.replace(/:$/, '').trim().toLowerCase()

// Gemini starts an item's sentence with a subject such as "The team". The
// title is two to twelve words with no sentence punctuation; bounding it
// keeps the match linear on long lines.
const SENTENCE_START =
  /^((?:[^\s.!?:;]+ ){1,11}[^\s.!?:;]*[a-z0-9)]) ((?:The|This|These|We|They|Everyone|Participants|Attendees|All|It) .*[.!?])$/

/**
 * Splits "Title The team agreed..." or "Title: The team agreed..." into a
 * title and text. Anything less clear stays whole.
 */
export function splitItem(line: string): NotesItem {
  const colon = /^([^:.!?]{3,80}): (.+)$/.exec(line)
  if (colon?.[1] && colon[2] && colon[1].split(/\s+/).length <= 12)
    return { title: colon[1], text: colon[2] }
  const sentence = SENTENCE_START.exec(line)
  if (sentence?.[1] && sentence[2])
    return { title: sentence[1], text: sentence[2] }
  return { title: null, text: line }
}

/**
 * A line Garden does not know that still labels the lines below it: it ends
 * with a colon, or it is a short unbulleted line followed by an unbulleted
 * sentence.
 */
function unknownLabel(line: string, raw: string, next: string | undefined) {
  if (BULLET.test(raw) || !next) return false
  if (/^[^.!?]{1,60}:$/.test(line)) return true
  return (
    line.split(/\s+/).length <= 5 &&
    !/[.!?:;,]$/.test(line) &&
    !BULLET.test(next) &&
    /[.!?]$/.test(next) &&
    splitItem(next).title !== null
  )
}

function readDecisions(lines: readonly string[]): DecisionGroup[] {
  const raw = lines.filter(Boolean)
  const groups: DecisionGroup[] = []
  for (const [index, rawLine] of raw.entries()) {
    const line = rawLine.replace(BULLET, '').trim()
    if (!line) continue
    const known = KNOWN_LABELS.get(labelKey(line))
    if (known || unknownLabel(line, rawLine, raw[index + 1])) {
      groups.push({
        kind: known ?? 'other',
        label: line.replace(/:$/, ''),
        items: [],
      })
      continue
    }
    if (!groups.length)
      groups.push({ kind: 'ungrouped', label: 'Decisions', items: [] })
    groups.at(-1)?.items.push(splitItem(line))
  }
  // An unknown label with nothing under it is still text from the notes.
  return groups.filter(
    (group) => group.items.length > 0 || group.kind === 'other',
  )
}

function readSummary(lines: readonly string[]) {
  const [first, ...rest] = paragraphs(lines)
  if (!first) return null
  return {
    kind: 'summary' as const,
    takeaway: first.join('\n'),
    topics: rest.map(([top = '', ...body]) =>
      body.length && headingLike(top)
        ? { title: top, body: body.join('\n') }
        : { title: null, body: [top, ...body].join('\n') },
    ),
  }
}

const RECORDS_LINE = /^meeting records\b/i

/**
 * The lines that can hold Gemini's sections. Gemini writes them after its
 * "Meeting records" line. Without that line, a first line that repeats a
 * meeting title is the document title, so a meeting called "Summary" is not
 * read as the Summary heading.
 */
function sectionLines(lines: readonly string[], titles: readonly string[]) {
  const records = lines.findIndex((line) => RECORDS_LINE.test(line.trim()))
  if (records !== -1) return lines.slice(records + 1)
  const first = lines.findIndex(
    (line) => line.trim() && !DATE_LINE.test(line.trim()),
  )
  const opening = lines[first]?.trim().toLowerCase()
  const titled = new Set(titles.map((title) => title.trim().toLowerCase()))
  return opening !== undefined && titled.has(opening)
    ? lines.slice(first + 1)
    : lines
}

/**
 * Reads Gemini's own Summary and Decisions from exported notes text.
 * `titles` are the meeting titles the notes may repeat as their first line.
 * Notes in a layout Garden does not know fall back to their opening
 * paragraphs.
 */
export function previewGeminiNotes(
  body: string,
  titles: readonly string[] = [],
): GeminiNotesPreview {
  const lines = sectionLines(body.split(/\r?\n/), titles)
  const summary = readSummary(section(lines, 'summary') ?? [])
  const decisions = readDecisions(section(lines, 'decisions') ?? [])
  if (summary) return { lead: summary, decisions }
  const all = lines
    .map((line) => line.trim())
    .filter((line) => !heading(line) && !DATE_LINE.test(line))
  // Blank lines at either end are not paragraph breaks.
  const text = all.join('\n').trim().split('\n')
  // Notes without blank lines would be one paragraph holding everything.
  const opening = (
    text.some((line) => !line)
      ? paragraphs(text)
      : text.filter(Boolean).map((line) => [line])
  )
    .slice(0, EXCERPT_PARAGRAPHS)
    .map((lines) => lines.join('\n'))
  return {
    lead: opening.length ? { kind: 'excerpt', paragraphs: opening } : null,
    decisions,
  }
}
