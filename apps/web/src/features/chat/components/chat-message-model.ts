/**
 * Pure chat message model — types, tool interpretation, and the
 * parts→render-model interpreter. NO React/JSX lives here, so the
 * grouping/flush algorithm and streaming-correctness rules are unit-testable in
 * isolation. The JSX renderers (MessageOrderedParts, artifacts, citations) live
 * in chat-message-parts.tsx and chat-artifacts.tsx and consume this module.
 */
import { getToolInput, getToolPartState } from '@cloudflare/ai-chat/react'
import { getToolName, isToolUIPart } from 'ai'
import {
  canonicalizeJson,
  extractExecutorToolRefs,
  extractExecutorToolRefsForCopy,
} from '@garden/connectors/capabilities'
import { executorFailureUserMessage } from '@garden/agent-runtime/src/executor-codemode'
import { gardenToolDenialMessage } from '@garden/agent-runtime/src/tool-denial-reason'
import { isToolStateActive } from './chat-tool-state'
import {
  normalizeGardenArtifact,
  type GardenArtifactData,
} from '@/features/artifacts/artifact-renderer'
import type { ChatUiMessage } from '../chat-runtime-provider'
import type { DecideAnalysisStatus } from '@/lib/api/decide-analyses'
import { isMissingError } from '@/lib/api/errors'

export { canonicalJsonString } from '@garden/connectors/capabilities'

export type ArtifactMessagePart = {
  type: string
  data?: Record<string, unknown>
}

export type ApprovalGroup = {
  approvalIds: string[]
  input: unknown
  key: string
  permissionRequestId?: string
  /**
   * For a `propose_agent` approval: the sub-agent the server is waiting to
   * spawn. Forwarded to `continueAfterGardenApproval` so the durable turn
   * resumes after the REST approval is recorded. [B1]
   */
  pendingAgentId?: string
  toolCallIds: string[]
  toolName: string
}

export type ChatWorkEntry = {
  active: boolean
  detail: string | null
  id: string
  label: string
  tone: 'thinking' | 'tool' | 'info' | 'error'
}

export type ToolActivityItem = ChatWorkEntry & {
  /** Set when this step started a background Decide run the UI can poll. */
  decideRunId: string | null
  input: unknown
  output: unknown
  state: string
  toolName: string
}

const DECIDE_ANALYSIS_RESULT_KIND = 'decide_analysis_result'

/**
 * True for Garden's internal Decide result hand-off. The runtime sends it as a
 * user message so the model can write the answer; the user never typed it,
 * so the timeline must not show it.
 */
export function isInternalChatMessage(message: ChatUiMessage) {
  const metadata = message.metadata
  if (!metadata || typeof metadata !== 'object') return false
  const garden = (metadata as Record<string, unknown>).garden
  return (
    !!garden &&
    typeof garden === 'object' &&
    (garden as Record<string, unknown>).kind === DECIDE_ANALYSIS_RESULT_KIND
  )
}

export type DecideAnalysisStepView = {
  label: string
  detail: string | null
  active: boolean
  canCancel: boolean
}

/**
 * What the Decide chat step shows for a run status. Only Decide's progress
 * note is passed through; run and session IDs never reach the step.
 * `unavailable` means the status request itself failed, so the step settles
 * as failed instead of spinning.
 */
export function decideAnalysisStepView(
  status: DecideAnalysisStatus | 'unavailable' | null,
  progressMessage: string | null,
): DecideAnalysisStepView {
  switch (status) {
    case 'completed':
      return {
        label: 'Analysis complete',
        detail: null,
        active: false,
        canCancel: false,
      }
    case 'failed':
      return {
        label: 'Analysis failed',
        detail: null,
        active: false,
        canCancel: false,
      }
    case 'unavailable':
      return {
        label: 'Analysis failed',
        detail:
          'Garden could not load this analysis. Ask again to start a new one.',
        active: false,
        canCancel: false,
      }
    case 'cancelled':
      return {
        label: 'Analysis cancelled',
        detail: null,
        active: false,
        canCancel: false,
      }
    case 'cancel_requested':
      return {
        label: 'Cancelling analysis',
        detail: null,
        active: true,
        canCancel: false,
      }
    default:
      return {
        label: 'Analyzing your data…',
        detail: progressMessage?.trim() || null,
        active: true,
        canCancel: true,
      }
  }
}

/**
 * The card's step once failed requests are counted. Before, a failed status
 * read kept the spinner going and a failed Cancel was silently ignored, so a
 * card pointing at a run the thread does not own spun forever. Now a failed
 * read, or a Cancel that finds no run (404/403), settles the card as failed;
 * any other Cancel failure keeps the run live and says Cancel did not work.
 */
export function decideAnalysisCardView(input: {
  status: DecideAnalysisStatus | null
  progressMessage: string | null
  failureMessage: string | null
  isLongRun: boolean
  loadFailed: boolean
  cancelError: unknown
}): DecideAnalysisStepView {
  if (input.loadFailed || isMissingError(input.cancelError)) {
    return decideAnalysisStepView('unavailable', null)
  }
  const view = decideAnalysisStepView(input.status, input.progressMessage)
  // The run stores a plain reason (Decide's error, or Garden's time-limit
  // message). Before, the card dropped it and said only "Analysis failed".
  if (input.status === 'failed') {
    return { ...view, detail: input.failureMessage?.trim() || null }
  }
  if (view.canCancel && !view.detail && input.isLongRun) {
    return { ...view, detail: LONG_RUN_NOTE }
  }
  return input.cancelError && view.canCancel
    ? { ...view, detail: 'Garden could not cancel this analysis. Try again.' }
    : view
}

/**
 * A run longer than this tells the user it is still working and that they can
 * leave. Dev runs finished in one to two minutes, so past two minutes a run is
 * unusually long and a silent spinner starts to look stuck.
 */
export const DECIDE_LONG_RUN_MS = 2 * 60 * 1000

const LONG_RUN_NOTE =
  "Still working in the background. You can leave this chat; the answer will appear here when it's ready."

/** Elapsed run time as a person reads it: "42s", then "1m 05s". */
export function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

export type DecideFileKind = 'image' | 'spreadsheet' | 'document' | 'file'

const DECIDE_FILE_KINDS: Record<string, DecideFileKind> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  xlsx: 'spreadsheet',
  xls: 'spreadsheet',
  csv: 'spreadsheet',
  pdf: 'document',
  docx: 'document',
  pptx: 'document',
  md: 'document',
  txt: 'document',
  html: 'document',
}

/** Picks a Decide file card's icon; images also get an inline preview. */
export function decideFileKind(filename: string): DecideFileKind {
  const extension = filename.split('.').at(-1)?.toLowerCase() ?? ''
  return DECIDE_FILE_KINDS[extension] ?? 'file'
}

const isDecideAnalyzeTool = (toolName: string) =>
  toolName.includes('executor') && toolName.endsWith('_decide_analyze')

/** Reads the background run ID from a Decide analyze start result. */
export function decideAnalysisRunId(toolName: string, output: unknown) {
  if (!isDecideAnalyzeTool(toolName) || !output || typeof output !== 'object') {
    return null
  }
  const structured = (output as Record<string, unknown>).structuredContent
  if (!structured || typeof structured !== 'object') return null
  const runId = (structured as Record<string, unknown>).run_id
  return typeof runId === 'string' && runId ? runId : null
}

const EXT_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  css: 'css',
  scss: 'scss',
  html: 'html',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  sql: 'sql',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  dockerfile: 'dockerfile',
  xml: 'xml',
  graphql: 'graphql',
  c: 'c',
  cpp: 'cpp',
  h: 'c',
  hpp: 'cpp',
  cs: 'csharp',
}

const INTERNAL_DOCUMENT_CONTEXT_START = '<GARDEN_INTERNAL_DOCUMENT_CONTEXT>'
const INTERNAL_DOCUMENT_CONTEXT_END = '</GARDEN_INTERNAL_DOCUMENT_CONTEXT>'
const LEGACY_INTERNAL_DOCUMENT_CONTEXT_START =
  '\n\n[The user uploaded these workspace documents for this turn.'

export function getToolActivityItem(args: {
  debugMode: boolean
  index: number
  messageId: string
  part: ChatUiMessage['parts'][number]
}): ToolActivityItem | null {
  if (!isToolUIPart(args.part)) return null
  const toolName = getToolName(args.part)
  const state = String(getToolPartState(args.part))
  const input = getToolInput(args.part)
  const record = args.part as unknown as Record<string, unknown>
  const output = record.output ?? record.result
  const active = isToolStateActive(state)
  // A tool that ended in `output-error` is terminal (not active) but must not
  // read as a quiet success: use its `errorText` to pick the failed-action
  // label and an error tone, without showing the raw text in normal mode. [M5]
  const errorText =
    (state === 'error' || state === 'output-error') &&
    typeof record.errorText === 'string'
      ? record.errorText
      : undefined
  const mcpFailure = extractMcpFailure(output, toolName)
  const mcpFailureDetail = mcpFailure
    ? [
        mcpFailure.stage ? `error — ${mcpFailure.stage}` : 'error',
        mcpFailure.message,
        mcpFailure.status === undefined ? null : `status ${mcpFailure.status}`,
        mcpFailure.mcpCode === undefined
          ? null
          : `MCP code ${mcpFailure.mcpCode}`,
      ]
        .filter(Boolean)
        .join(' — ')
    : null
  // A refusal Garden wrote itself explains a policy or a route, so the timeline
  // shows it. A raw exception stays behind Debug mode.
  const denialMessage = mcpFailure ? null : gardenToolDenialMessage(errorText)
  const userMessage =
    mcpFailure?.userMessage ??
    denialMessage ??
    (errorText || mcpFailure ? failedActivityLabel(toolName, input) : null)
  const label = args.debugMode
    ? toolName
    : (userMessage ?? productToolLabel(toolName, input, output))
  const inputPreview = formatApprovalInput(input)
  const outputPreview = formatApprovalInput(output)
  const detail = args.debugMode
    ? [
        `state\n${state}`,
        `input\n${inputPreview || '{}'}`,
        outputPreview ? `output\n${outputPreview}` : null,
        errorText ? `error\n${errorText}` : null,
        mcpFailureDetail ? `error\n${mcpFailureDetail}` : null,
      ]
        .filter(Boolean)
        .join('\n\n')
    : userMessage
      ? null
      : toolStateLabel(state)

  return {
    active,
    decideRunId: mcpFailure ? null : decideAnalysisRunId(toolName, output),
    detail,
    id: `${args.messageId}:tool:${args.index}`,
    input,
    label,
    output,
    state,
    tone: errorText || mcpFailure ? 'error' : active ? 'tool' : 'info',
    toolName,
  }
}

/**
 * Extracts the customer-safe error from an MCP result envelope. Decide returns
 * domain failures as `isError: true` with `structuredContent`; AI SDK failures
 * use `errorText`. The UI must show both shapes instead of treating the MCP
 * envelope as a completed tool call. Only error text is read, never file data.
 */
export function extractMcpFailure(output: unknown, toolName = '') {
  if (!output || typeof output !== 'object') return null
  const record = output as Record<string, unknown>
  const isExecutorTool = toolName.includes('executor')
  const structured =
    record.structuredContent && typeof record.structuredContent === 'object'
      ? (record.structuredContent as Record<string, unknown>)
      : null
  const structuredError =
    structured?.error && typeof structured.error === 'object'
      ? (structured.error as Record<string, unknown>)
      : null
  const recordError =
    record.error && typeof record.error === 'object'
      ? (record.error as Record<string, unknown>)
      : null
  const executionResult =
    structured?.result && typeof structured.result === 'object'
      ? (structured.result as Record<string, unknown>)
      : record.result && typeof record.result === 'object'
        ? (record.result as Record<string, unknown>)
        : null
  const nestedError =
    executionResult?.error && typeof executionResult.error === 'object'
      ? (executionResult.error as Record<string, unknown>)
      : null
  const details =
    (structuredError?.details && typeof structuredError.details === 'object'
      ? (structuredError.details as Record<string, unknown>)
      : null) ??
    (recordError?.details && typeof recordError.details === 'object'
      ? (recordError.details as Record<string, unknown>)
      : null) ??
    (structured?.details && typeof structured.details === 'object'
      ? (structured.details as Record<string, unknown>)
      : null)
  const userMessage =
    typeof structured?.userMessage === 'string' && structured.userMessage.trim()
      ? structured.userMessage.trim()
      : typeof record.userMessage === 'string' && record.userMessage.trim()
        ? record.userMessage.trim()
        : undefined
  // A completed Executor run's return value is data, even when it looks like
  // `{ ok: false, error }`. Native tools still report their own failures there.
  // `userMessage` alone is not an error signal: a successful tool result may
  // carry one, so require the same envelope flags the runtime sets.
  const failed =
    record.isError === true ||
    record.status === 'error' ||
    structured?.status === 'error' ||
    (!isExecutorTool && record.ok === false)
  if (!failed) return null
  const contentText = Array.isArray(record.content)
    ? record.content
        .map((block) => {
          if (!block || typeof block !== 'object') return ''
          const item = block as Record<string, unknown>
          return item.type === 'text' && typeof item.text === 'string'
            ? item.text.trim()
            : ''
        })
        .filter(Boolean)
        .join('\n')
    : ''
  const errorText = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const error = value as Record<string, unknown>
    return typeof error.message === 'string' ? error.message.trim() : ''
  }
  const message =
    errorText(structured?.error) ||
    errorText(record.error) ||
    errorText(nestedError) ||
    contentText ||
    'The integration returned an error.'
  const status =
    typeof details?.status === 'number'
      ? details.status
      : typeof structuredError?.status === 'number'
        ? structuredError.status
        : typeof recordError?.status === 'number'
          ? recordError.status
          : undefined
  const mcpCode =
    typeof details?.mcpCode === 'number'
      ? details.mcpCode
      : typeof structuredError?.mcpCode === 'number'
        ? structuredError.mcpCode
        : typeof recordError?.mcpCode === 'number'
          ? recordError.mcpCode
          : undefined
  const stage =
    typeof structured?.failureStage === 'string'
      ? structured.failureStage
      : typeof record.failureStage === 'string'
        ? record.failureStage
        : undefined
  return {
    message,
    stage,
    ...(userMessage === undefined ? {} : { userMessage }),
    ...(status === undefined ? {} : { status }),
    ...(mcpCode === undefined ? {} : { mcpCode }),
  }
}

export function getToolOutputPayload(part: ChatUiMessage['parts'][number]) {
  const record = part as unknown as Record<string, unknown>
  return typeof record.type === 'string' && record.type.startsWith('tool-')
    ? ((record.output ?? record.result) as Record<string, unknown> | null)
    : null
}

export function inferLanguageFromFilename(
  filename: string | undefined | null,
): string | undefined {
  if (!filename) return undefined
  const ext = filename.split('.').pop()?.toLowerCase()
  if (!ext) return undefined
  return EXT_TO_LANG[ext]
}

export function stripGardenInternalDocumentContext(text: string) {
  let next = stripBetweenMarkers(
    text,
    INTERNAL_DOCUMENT_CONTEXT_START,
    INTERNAL_DOCUMENT_CONTEXT_END,
  )
  next = stripLegacyInternalDocumentContext(next)
  return next.trim()
}

function stripBetweenMarkers(
  text: string,
  startMarker: string,
  endMarker: string,
) {
  let next = text
  let start = next.indexOf(startMarker)
  while (start >= 0) {
    const end = next.indexOf(endMarker, start + startMarker.length)
    if (end < 0) return next.slice(0, start).trimEnd()
    next =
      next.slice(0, start).trimEnd() +
      next.slice(end + endMarker.length).trimStart()
    start = next.indexOf(startMarker)
  }
  return next
}

function stripLegacyInternalDocumentContext(text: string) {
  const start = text.indexOf(LEGACY_INTERNAL_DOCUMENT_CONTEXT_START)
  if (start < 0) return text
  const end = text.indexOf(']\n', start)
  if (end < 0) return text.slice(0, start).trimEnd()
  return `${text.slice(0, start).trimEnd()}\n\n${text
    .slice(end + 2)
    .trimStart()}`.trim()
}

export function formatApprovalToolName(toolName: string) {
  return toolName
    .replace(/^tool_[^_]+_/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
}

export function formatApprovalInput(input: unknown) {
  const text = JSON.stringify(canonicalizeJson(input ?? null), null, 2)
  return text === '{}' ? '' : text
}

export function toolStateLabel(state: string) {
  switch (state) {
    case 'streaming':
    case 'input-streaming':
      return 'thinking'
    case 'loading':
    case 'input-available':
    case 'running':
      return 'calling'
    case 'complete':
    case 'approved':
    case 'output-available':
      return 'done'
    case 'error':
    case 'output-error':
      return 'error'
    case 'waiting-approval':
      return 'approval'
    case 'denied':
      return 'denied'
    default:
      return state.split('-').join(' ')
  }
}

/** Names a failed action when no MCP failure envelope supplied a user message. */
function failedActivityLabel(toolName: string, input: unknown): string {
  const record =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null
  if (record && typeof record.code === 'string') {
    const refs = extractExecutorToolRefsForCopy(record.code)
    if (refs.length === 1) {
      return executorFailureUserMessage({ refs, toolName })
    }
  }
  if (toolName.includes('executor')) {
    return "Couldn't use your connected tools."
  }
  switch (toolName) {
    case 'readDocument':
      return "Couldn't read the document."
    case 'findInDocument':
      return "Couldn't search the document."
    case 'generateDocx':
      return "Couldn't write the document."
    case 'editDocument':
      return "Couldn't edit the document."
    case 'listDocuments':
      return "Couldn't check available documents."
    case 'askUserInput':
      return "Couldn't ask for your input."
  }
  if (toolName.startsWith('brain_')) {
    return "Couldn't complete that Brain action."
  }
  return "Couldn't complete that action."
}

/**
 * Maps internal tool names to stable user-facing activity labels.
 * Before this mapping, analysis rows exposed the selected connector name,
 * which made a capability-based workflow look connector-specific. The public
 * row now describes the user task while technical details keep the connector.
 */
export function productToolLabel(
  toolName: string,
  input: unknown,
  output?: unknown,
) {
  const record =
    input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const outputRecord =
    output && typeof output === 'object'
      ? (output as Record<string, unknown>)
      : {}
  const filename =
    typeof outputRecord.filename === 'string'
      ? outputRecord.filename
      : typeof record.filename === 'string'
        ? record.filename
        : typeof record.title === 'string'
          ? record.title
          : null
  const executorRefs =
    typeof record.code === 'string' ? extractExecutorToolRefs(record.code) : []
  const executorRef = executorRefs[0]
  if (isDecideAnalyzeTool(toolName)) {
    return 'Analyzing your data'
  }
  if (toolName.includes('executor') && toolName.includes('_decide_')) {
    return 'Working with your data'
  }
  if (toolName.includes('executor') && executorRef) {
    if (executorRef.tool.toLowerCase().includes('analy')) {
      return 'Analyzing the data'
    }
    return 'Working with your connected tools'
  }
  if (toolName.includes('executor') && toolName.endsWith('_skills')) {
    return 'Preparing integration tools'
  }
  switch (toolName) {
    case 'listDocuments':
      return 'Checking available documents'
    case 'readDocument':
      return filename ? `Reading ${filename}` : 'Reading document'
    case 'findInDocument':
      return filename ? `Searching ${filename}` : 'Searching document'
    case 'generateDocx':
      return filename ? `Writing ${filename}` : 'Writing document'
    case 'editDocument':
      return filename ? `Editing ${filename}` : 'Editing document'
    case 'askUserInput':
      return 'Waiting for your input'
    default:
      return formatApprovalToolName(toolName)
  }
}

/**
 * The render model for one message: an ordered, typed list of what to draw, with
 * NO React in it. Extracted from `MessageOrderedParts`, which had grown into a
 * God-component interleaving three concerns inline — interpreting
 * `message.parts`, grouping consecutive tool calls into a "work" batch, and
 * emitting JSX. Pulling interpretation behind this seam makes the grouping/flush
 * algorithm explicit and testable, lets the component become a thin renderer,
 * and gives the streaming-correctness rules (M1/M2/M4) one home.
 */
type MessageRenderNode =
  | { kind: 'reasoning'; key: string; text: string; isStreaming: boolean }
  | { kind: 'text'; key: string; text: string }
  | {
      kind: 'work'
      key: string
      entries: ToolActivityItem[]
      active: boolean
      stepCount: number
    }
  | { kind: 'artifact'; key: string; artifact: GardenArtifactData }
  | { kind: 'decide'; key: string; runId: string }
  | {
      kind: 'raw'
      key: string
      index: number
      part: ChatUiMessage['parts'][number]
    }

/**
 * The data-part types `renderArtifactPart` actually draws. Used by the
 * interpreter so only genuinely-visible parts emit a node and flush the work
 * batch — keeping this in sync with `renderArtifactPart`'s own guard.
 */
function isRenderableArtifactPart(
  part: ChatUiMessage['parts'][number],
): boolean {
  const type = (part as { type?: unknown }).type
  return (
    type === 'data-artifact' ||
    type === 'data-graph' ||
    type === 'data-document-artifact'
  )
}

/**
 * Interpret a message's parts into an ordered render model. Consecutive tool
 * parts accumulate into one "work" batch that flushes when a non-tool
 * renderable (reasoning/text/artifact) interrupts them or the message
 * ends. Streaming-correctness rules live here:
 *  - reasoning shimmer is driven by the part's own `state === 'streaming'`,
 *    gated by whole-message streaming so finished history never shimmers. [M1]
 *  - a work batch is keyed by the index of its FIRST tool part — a stable key
 *    that doesn't shift as content streams in above it, so the batch no longer
 *    remounts/flickers. [M4]
 */
export function buildMessageRenderModel(
  message: ChatUiMessage,
  opts: { debugMode: boolean; isLatestStreaming?: boolean },
): MessageRenderNode[] {
  const { debugMode, isLatestStreaming } = opts
  const nodes: MessageRenderNode[] = []

  let work: ToolActivityItem[] = []
  let workFirstIndex = -1
  let workActive = false
  const flushWork = () => {
    if (work.length === 0) return
    nodes.push({
      kind: 'work',
      key: `${message.id}:work:${workFirstIndex}`,
      entries: work,
      active: workActive,
      stepCount: work.length,
    })
    work = []
    workFirstIndex = -1
    workActive = false
  }

  message.parts.forEach((part, index) => {
    if (part.type === 'reasoning') {
      // Reasoning is only rendered in debug mode. Guard visibility BEFORE
      // flushing the work batch — otherwise a hidden reasoning part splits a
      // contiguous visible work group in two for no on-screen reason.
      if (!debugMode) return
      const reasoningPart = part as {
        type: 'reasoning'
        text: string
        state?: string
      }
      if (!reasoningPart.text.trim()) return
      flushWork()
      nodes.push({
        kind: 'reasoning',
        key: `${message.id}:reasoning:${index}`,
        text: reasoningPart.text,
        isStreaming:
          Boolean(isLatestStreaming) && reasoningPart.state === 'streaming',
      })
      return
    }

    if (part.type === 'text') {
      const text =
        message.role === 'user'
          ? stripGardenInternalDocumentContext(part.text ?? '')
          : (part.text ?? '')
      if (!text.trim()) return
      flushWork()
      nodes.push({
        kind: 'text',
        key: `${message.id}:text:${index}`,
        text,
      })
      return
    }

    if (isToolUIPart(part)) {
      const activity = getToolActivityItem({
        debugMode,
        index,
        messageId: message.id,
        part,
      })
      // A Decide run outlives its tool call, so it renders as its own status
      // card. Inside the work group it hid under a collapsed header that
      // read "Completed" while Decide was still running.
      if (activity?.decideRunId && !debugMode) {
        flushWork()
        nodes.push({
          kind: 'decide',
          key: `${message.id}:decide:${index}`,
          runId: activity.decideRunId,
        })
        return
      }
      if (activity) {
        if (work.length === 0) workFirstIndex = index
        work.push(activity)
        workActive ||= activity.active
      }

      const payload = getToolOutputPayload(part)
      const artifact = normalizeGardenArtifact(payload)
      if (artifact) {
        flushWork()
        nodes.push({
          kind: 'artifact',
          key: `${message.id}:tool-artifact:${index}`,
          artifact,
        })
      }

      return
    }

    // Only data-artifact/data-graph/data-document-artifact parts actually
    // render (see renderArtifactPart). Everything else is invisible, so emit a
    // raw node — and disturb the work grouping — ONLY for those, instead of a
    // catch-all that flushed work for parts the renderer would drop to null.
    if (isRenderableArtifactPart(part)) {
      flushWork()
      nodes.push({
        kind: 'raw',
        key: `${message.id}:raw:${index}`,
        index,
        part,
      })
    }
  })

  flushWork()
  return nodes
}
