import { Result } from 'better-result'
import {
  extractExecutorSystemTools,
  extractExecutorToolRefs,
  extractExecutorToolRefsForCopy,
  type ExecutorToolRef,
} from '@garden/connectors/capabilities'
import { getConnectorByExecutorSlug } from '@garden/connectors/registry'
import type { ExecutorCallAuthority } from './executor-call-authority'

export { extractExecutorToolRefs, type ExecutorToolRef }

export type ExecutorFailureStage =
  | 'configuration'
  | 'discovery'
  | 'authentication'
  | 'file_read'
  | 'data_handoff'
  | 'transport'
  | 'mcp_handoff'
  | 'decide_analysis'
  | 'transport_timeout'
  | 'result_parsing'
  | 'generated_file'
  | 'session'
  | 'unknown'

export type ExecutorFailureKind =
  | 'authentication'
  | 'permission'
  | 'rate_limited'
  | 'insufficient_credits'
  | 'transport'
  | 'transport_timeout'
  | 'provider_error'
  | 'result_parsing'
  | 'unknown'

export type ExecutorFailureAction =
  | 'none'
  | 'retry'
  | 'reconnect'
  | 'permission'
  | 'add_credits'
  | 'start_new_session'
  | 'contact_support'

export type ExecutorToolFailure = {
  stage: ExecutorFailureStage
  kind?: ExecutorFailureKind
  message: string
  /** Plain-language outcome safe for the chat timeline and the model. */
  userMessage: string
  /**
   * Set when the raw message helps the model act: a rejected request it can
   * correct, or a grant it must explain. Internal exceptions stay out.
   */
  actionable?: boolean
  code?: string
  status?: number
  mcpCode?: number
  transportFailure?: boolean
  transportKind?: 'timeout' | 'dns' | 'tls' | 'http' | 'connection' | 'unknown'
  transportMessage?: string
  retryable?: boolean
  userAction?: ExecutorFailureAction
}

function serializedInput(input: unknown): string {
  return Result.try({
    try: () => JSON.stringify(input) ?? '',
    catch: () => '',
  }).unwrapOr('')
}

/**
 * Executor tools are registered as `tool_executor_<name>`, while native chat
 * tools keep their own names. The two report failure differently.
 */
function isExecutorToolName(toolName: string | undefined) {
  return typeof toolName === 'string' && /(^|_)executor(_|$)/.test(toolName)
}

/**
 * Every MCP tool is keyed `tool_<server>_<name>`; Garden's own chat tools are
 * not. Native tools answer `{ ok: false, error }` on failure, an MCP tool's
 * result object is data unless the envelope says otherwise.
 */
function isNativeToolName(toolName: string | undefined) {
  return (
    typeof toolName === 'string' &&
    toolName.length > 0 &&
    !toolName.startsWith('tool_') &&
    !isExecutorToolName(toolName)
  )
}

function inputCode(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const code = (input as Record<string, unknown>).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

/** Direct refs only, so discovery metadata never triggers execution approval. */
export function extractExecutorToolRefsFromInput(
  input: unknown,
): ExecutorToolRef[] {
  if (typeof input === 'string') {
    return extractExecutorToolRefs(stripNonExecutableTokens(input))
  }
  if (input && typeof input === 'object') {
    const code = inputCode(input)
    const direct =
      code === null
        ? []
        : extractExecutorToolRefs(stripNonExecutableTokens(code))
    return direct.length > 0
      ? direct
      : extractExecutorToolRefs(serializedInput(input))
  }
  return []
}

/** Direct and discovery refs, used for plain-language failure copy. */
function extractExecutorToolRefsForCopyFromInput(
  input: unknown,
): ExecutorToolRef[] {
  if (typeof input === 'string') return extractExecutorToolRefsForCopy(input)
  if (input && typeof input === 'object') {
    const code = inputCode(input)
    const refs = code === null ? [] : extractExecutorToolRefsForCopy(code)
    return refs.length > 0
      ? refs
      : extractExecutorToolRefsForCopy(serializedInput(input))
  }
  return []
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
])

/** What an open bracket holds, which decides how a slash after it reads. */
type Opener = 'block' | 'control' | 'group' | 'object' | 'template'

/** The identifier or keyword that ends `code`, or null after a property name. */
const trailingWord = (code: string) =>
  /(?<![\w$.])[\w$]+$/.exec(code)?.[0] ?? null

const isLineTerminator = (char: string) =>
  char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029'

/**
 * Removes string and comment contents so tool extraction only sees executable
 * identifiers. A tool path or the word `tools` inside copy, a query
 * string, or a comment is not an access. Template expressions keep their code.
 * Each removed literal leaves `""`, so a slash after it still reads as division.
 */
function stripNonExecutableTokens(code: string): string {
  let output = ''
  let index = 0
  let mode:
    | 'code'
    | 'line-comment'
    | 'block-comment'
    | 'single-quote'
    | 'double-quote'
    | 'template' = 'code'

  const appendSpace = () => {
    if (!output.endsWith(' ')) output += ' '
  }
  const appendLiteral = () => {
    output += ' "" '
  }

  const openers: Opener[] = []
  // What the most recent `)` or `}` closed. Read only right after that bracket.
  let lastClosed: Opener | undefined

  const parenOpener = (): Opener =>
    /(?<![\w$.])(?:if|while|for|for\s+await|with)\s*$/.test(output)
      ? 'control'
      : 'group'

  const braceOpener = (): Opener => {
    const trimmed = output.trimEnd()
    const previous = trimmed.at(-1)
    if (previous === undefined || ';{})'.includes(previous)) return 'block'
    if (trimmed.endsWith('=>')) return 'block'
    if (previous === ':') {
      const isLabel =
        /(?:(?<![\w$.])case\b[^;{}?]*|(?<![\w$.])default\s*|(?:^|[;{}])\s*[\w$]+\s*):$/
      return openers.at(-1) !== 'object' && isLabel.test(trimmed)
        ? 'block'
        : 'object'
    }
    const word = trailingWord(trimmed)
    if (word === null) return 'object'
    return REGEX_PRECEDING_KEYWORDS.has(word) &&
      word !== 'do' &&
      word !== 'else'
      ? 'object'
      : 'block'
  }

  // A regex literal can hold a quote, and a stray quote would otherwise start
  // string mode and swallow executable code after it. A slash starts a regex
  // where a value may begin, and divides where one just ended.
  const startsRegexLiteral = () => {
    const trimmed = output.trimEnd()
    const previous = trimmed.at(-1)
    if (previous === undefined) return true
    if (previous === ')') return lastClosed === 'control'
    if (previous === '}') return lastClosed === 'block'
    if (trimmed.endsWith('++') || trimmed.endsWith('--')) return false
    if ('(,=:[!&|?{;+-*/%<>~^'.includes(previous)) return true
    const word = trailingWord(trimmed)
    return word !== null && REGEX_PRECEDING_KEYWORDS.has(word)
  }

  // Returns the index after the closing slash, or -1 for division.
  const skipRegexLiteral = () => {
    let cursor = index + 1
    let inCharacterClass = false
    while (cursor < code.length) {
      const current = code.charAt(cursor)
      if (isLineTerminator(current)) return -1
      if (current === '\\') {
        cursor += 2
        continue
      }
      if (current === '[') inCharacterClass = true
      else if (current === ']') inCharacterClass = false
      else if (current === '/' && !inCharacterClass) return cursor + 1
      cursor += 1
    }
    return -1
  }

  while (index < code.length) {
    const char = code.charAt(index)
    const next = code[index + 1]

    if (mode === 'line-comment') {
      index += 1
      // ECMAScript ends a line comment at any line terminator, not only LF.
      if (isLineTerminator(char)) {
        output += '\n'
        mode = 'code'
      }
      continue
    }

    if (mode === 'block-comment') {
      if (char === '*' && next === '/') {
        index += 2
        appendSpace()
        mode = 'code'
      } else {
        index += 1
      }
      continue
    }

    if (mode === 'single-quote' || mode === 'double-quote') {
      const quote = mode === 'single-quote' ? "'" : '"'
      if (char === '\\') {
        index += 2
        continue
      }
      index += 1
      if (char === quote) {
        appendLiteral()
        mode = 'code'
      }
      continue
    }

    if (mode === 'template') {
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '`') {
        index += 1
        appendLiteral()
        mode = 'code'
        continue
      }
      if (char === '$' && next === '{') {
        index += 2
        openers.push('template')
        output += ' ('
        mode = 'code'
        continue
      }
      index += 1
      continue
    }

    if (char === '/' && next === '/') {
      index += 2
      appendSpace()
      mode = 'line-comment'
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      appendSpace()
      mode = 'block-comment'
      continue
    }
    if (char === '/' && startsRegexLiteral()) {
      const afterRegex = skipRegexLiteral()
      if (afterRegex !== -1) {
        index = afterRegex
        appendLiteral()
        continue
      }
    }
    if (char === "'") {
      index += 1
      appendSpace()
      mode = 'single-quote'
      continue
    }
    if (char === '"') {
      index += 1
      appendSpace()
      mode = 'double-quote'
      continue
    }
    if (char === '`') {
      index += 1
      appendSpace()
      mode = 'template'
      continue
    }
    if (char === '(') openers.push(parenOpener())
    if (char === '{') openers.push(braceOpener())
    if (char === ')' || char === '}') {
      lastClosed = openers.pop()
      if (lastClosed === 'template') {
        index += 1
        output += ') '
        mode = 'template'
        continue
      }
    }

    output += char
    index += 1
  }

  return output
}

/** Executor's own tools that the code calls by their literal path. */
export function extractExecutorSystemToolsFromInput(input: unknown): string[] {
  const code = typeof input === 'string' ? input : inputCode(input)
  return code === null
    ? []
    : extractExecutorSystemTools(stripNonExecutableTokens(code))
}

/**
 * The authority to send with an `execute` call that passed its approval check.
 * It reads the code exactly as that check did, so a tool the check did not see
 * is a tool Executor will not run.
 */
export function executorCallAuthority(input: unknown): ExecutorCallAuthority {
  return {
    paths: [
      ...extractExecutorToolRefsFromInput(input).map((ref) =>
        [ref.executorSlug, ref.owner, ref.connection, ref.tool].join('.'),
      ),
      ...extractExecutorSystemToolsFromInput(input),
    ],
  }
}

/** Returns an object value for safe inspection of an Executor response. */
function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Extracts a usable error message from the known MCP error shapes. */
function errorMessage(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  const record = recordValue(value)
  if (!record) return null
  if (typeof record.message === 'string' && record.message.trim()) {
    return record.message.trim()
  }
  if (typeof record.error === 'string' && record.error.trim()) {
    return record.error.trim()
  }
  return null
}

/** Joins text blocks in response order without reading non-text content. */
function textFromContent(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  const text = value
    .map((block) => {
      const record = recordValue(block)
      return record?.type === 'text' && typeof record.text === 'string'
        ? record.text.trim()
        : ''
    })
    .filter(Boolean)
    .join('\n')
  return text || null
}

/**
 * Maps safe Executor error metadata to one user action. The default is to stop
 * because a selected MCP tool may already have started work upstream.
 */
function failureAction(input: {
  code?: string
  status?: number
  kind?: ExecutorFailureKind
  transportKind?: ExecutorToolFailure['transportKind']
}): ExecutorFailureAction {
  if (input.code === 'insufficient_credits') return 'add_credits'
  if (input.status === 401) return 'reconnect'
  // Google Calendar answers a rate limit with 403 as well as a missing grant,
  // so only the provider reason can tell the two apart.
  if (input.kind === 'rate_limited') return 'retry'
  if (input.kind === 'permission') return 'permission'
  if (input.transportKind === 'dns' || input.transportKind === 'tls') {
    return 'contact_support'
  }
  return 'none'
}

/** Google and MCP servers name rate limits in the provider text. */
function isRateLimitMessage(message: string) {
  return /rate[ _-]?limit|userratelimit|quota|too many requests|usage limit/i.test(
    message,
  )
}

/** Wording that shows a 403 is about access rather than volume. */
function isPermissionMessage(message: string) {
  return /permission|forbidden|insufficient|scope|not authorized|unauthorized|not granted|denied/i.test(
    message,
  )
}

/**
 * Classifies a failure from structured MCP metadata. Message matching is used
 * only where the provider packs the reason into the text, such as a 403 that
 * means either a missing grant or a rate limit.
 */
function failureKind(input: {
  message: string
  code?: string
  status?: number
  transportKind?: ExecutorToolFailure['transportKind']
  transportFailure?: boolean
}): ExecutorFailureKind {
  if (input.code === 'insufficient_credits') return 'insufficient_credits'
  if (input.status === 401) return 'authentication'
  if (input.status === 403) {
    if (isRateLimitMessage(input.message)) return 'rate_limited'
    return isPermissionMessage(input.message) ? 'permission' : 'provider_error'
  }
  if (input.status === 429) return 'rate_limited'
  // Transport failures carry structured markers. A provider message that
  // mentions a timeout, deadline, or abort stays a provider error: those words
  // also appear in validation errors the model can correct.
  if (input.transportFailure || input.transportKind) {
    return input.transportKind === 'timeout' ? 'transport_timeout' : 'transport'
  }
  const lowerMessage = input.message.toLowerCase()
  if (
    lowerMessage.includes('parse') ||
    lowerMessage.includes('invalid json') ||
    lowerMessage.includes('content block')
  ) {
    return 'result_parsing'
  }
  return 'provider_error'
}

/** Maps an Executor failure to the stage that best explains its origin. */
function failureStage(input: {
  toolName?: string
  refs: readonly ExecutorToolRef[]
  message: string
}): ExecutorFailureStage {
  const lowerMessage = input.message.toLowerCase()
  const lowerToolName = input.toolName?.toLowerCase() ?? ''
  if (
    lowerToolName.includes('read') &&
    (lowerToolName.includes('document') || lowerToolName.includes('file'))
  ) {
    return 'file_read'
  }
  if (
    lowerMessage.includes('timeout') ||
    lowerMessage.includes('timed out') ||
    lowerMessage.includes('deadline') ||
    lowerMessage.includes('abort')
  ) {
    return 'transport_timeout'
  }
  if (
    lowerMessage.includes('parse') ||
    lowerMessage.includes('invalid json') ||
    lowerMessage.includes('content block')
  ) {
    return 'result_parsing'
  }
  if (
    input.refs.some((ref) => ref.executorSlug === 'decide') &&
    input.refs.some((ref) => ref.tool.toLowerCase().includes('analy'))
  ) {
    return 'decide_analysis'
  }
  if (lowerToolName.includes('decide_analy')) return 'decide_analysis'
  if (input.refs.length > 0 || lowerToolName.includes('executor')) {
    return 'mcp_handoff'
  }
  return 'unknown'
}

/** Humanizes an Executor slug when no registered connector supplies a label. */
function executorSlugLabel(slug: string) {
  return slug
    .split(/[_-]/)
    .filter(Boolean)
    .map((word) =>
      word === 'google'
        ? 'Google'
        : `${word[0]?.toUpperCase() ?? ''}${word.slice(1)}`,
    )
    .join(' ')
}

/**
 * Names the failed action without exposing the exception or an internal stage.
 * Calendar event writes get a specific label; other calls fall back to the
 * connector name so the copy stays true when the tool is unknown.
 */
export function executorFailureUserMessage(input: {
  refs: readonly ExecutorToolRef[]
  toolName?: string
  kind?: ExecutorFailureKind
  userAction?: ExecutorFailureAction
}): string {
  // Several refs in one snippet make the first one a guess about which call
  // failed. Only a single unambiguous ref can name the action.
  const ref = input.refs.length === 1 ? input.refs[0] : undefined
  const rawTool = ref?.tool ?? input.toolName ?? ''
  const tool = rawTool.toLowerCase()
  const slug = ref?.executorSlug ?? ''
  const connectorLabel = ref
    ? (getConnectorByExecutorSlug(ref.executorSlug)?.label ??
      executorSlugLabel(slug))
    : null
  if (input.userAction === 'add_credits') {
    return "You're out of credits to run this analysis. Add credits, then try again."
  }
  if (input.userAction === 'retry') {
    return connectorLabel
      ? `${connectorLabel} is rate-limiting requests. Try again in a minute.`
      : 'The integration is rate-limiting requests. Try again in a minute.'
  }
  if (input.userAction === 'reconnect') {
    return connectorLabel
      ? `Reconnect ${connectorLabel} to continue.`
      : 'Reconnect the integration to continue.'
  }
  if (input.userAction === 'permission') {
    return connectorLabel
      ? `Garden doesn't have permission to do that in ${connectorLabel}.`
      : "Garden doesn't have permission to do that."
  }
  if (input.userAction === 'contact_support') {
    return 'The integration is unavailable. Contact support if it keeps failing.'
  }
  if (tool.endsWith('readdocument') || tool.includes('read_document')) {
    return "Couldn't read the document. Try a smaller file or a narrower request."
  }
  const isCalendar =
    slug.toLowerCase().includes('calendar') || tool.includes('calendar')
  // Tool paths use dots and underscores, MCP tools use snake case, and a
  // camelCase name hides its verb inside one segment, so split all three.
  const segments = rawTool
    .replace(/([a-z0-9])([A-Z])/g, '$1.$2')
    .toLowerCase()
    .split(/[._\-\s]+/)
    .filter(Boolean)
  const verb = segments.some((segment) =>
    ['create', 'insert', 'add'].includes(segment),
  )
    ? 'create'
    : segments.some((segment) =>
          ['update', 'edit', 'modify', 'patch', 'set'].includes(segment),
        )
      ? 'update'
      : segments.some((segment) => ['delete', 'remove'].includes(segment))
        ? 'delete'
        : segments.some((segment) => segment === 'cancel')
          ? 'cancel'
          : null
  if (isCalendar && tool.includes('event') && verb) {
    return `Couldn't ${verb} calendar event.`
  }
  if (
    /analy/.test(tool) &&
    (/decide/.test(slug) || /decide/.test(input.toolName ?? ''))
  ) {
    return "Couldn't analyze your data."
  }
  if (connectorLabel) return `Couldn't use ${connectorLabel}.`
  return "Couldn't complete that action."
}

/**
 * Builds the model-facing tool result: the plain outcome plus compact typed
 * diagnostics. Raw provider text is included only when the model can act on it.
 */
export function executorFailureModelOutput(
  failure: ExecutorToolFailure,
): string {
  const diagnostics: Record<string, string> = {}
  if (failure.kind) diagnostics.kind = failure.kind
  if (failure.userAction) diagnostics.userAction = failure.userAction
  if (failure.message && failure.actionable) {
    diagnostics.message = failure.message
  }
  if (Object.keys(diagnostics).length === 0) return failure.userMessage
  return `${failure.userMessage}\n\nDiagnostic: ${JSON.stringify(diagnostics)}`
}

/**
 * True when the raw message helps the model change what it does next: its own
 * request was rejected, its code threw, it must explain a grant or a limit, or
 * the provider reported an error with no status to classify. Transport
 * failures, credential failures, and errors that carry a server status stay in
 * developer diagnostics.
 */
function failureIsActionable(input: {
  kind: ExecutorFailureKind
  status?: number
  mcpCode?: number
}) {
  // JSON-RPC invalid params, or a provider 400/422, means the call the model
  // wrote was rejected and the message says how.
  if (input.mcpCode === -32602) return true
  if (input.status === 400 || input.status === 422) return true
  if (input.kind === 'permission' || input.kind === 'rate_limited') return true
  // A provider error without a status is often model-written code failing in
  // the sandbox, or a provider refusing the request with no code. The model is
  // the only one who can correct it, and the plain copy still hides it from the
  // timeline.
  return input.kind === 'provider_error' && input.status === undefined
}

/** Accepts only failure stages that Garden can safely expose to the UI. */
function explicitFailureStage(
  value: unknown,
): ExecutorFailureStage | undefined {
  const stages: readonly ExecutorFailureStage[] = [
    'configuration',
    'discovery',
    'authentication',
    'file_read',
    'data_handoff',
    'transport',
    'mcp_handoff',
    'decide_analysis',
    'transport_timeout',
    'result_parsing',
    'generated_file',
    'session',
    'unknown',
  ]
  return typeof value === 'string' &&
    stages.includes(value as ExecutorFailureStage)
    ? (value as ExecutorFailureStage)
    : undefined
}

/**
 * Reads a failed MCP envelope. Executor reports domain failures in the success
 * channel with `isError` and `structuredContent`; AI SDK tool errors use a
 * thrown error. Keeping both shapes here gives logs, route guards, and the chat
 * UI the same failure stage. Callers decide what the model sees. No input data
 * or generated file contents are read.
 */
export function extractExecutorToolFailure(input: {
  output?: unknown
  error?: unknown
  toolName?: string
  toolInput?: unknown
}): ExecutorToolFailure | null {
  const refs = extractExecutorToolRefsForCopyFromInput(input.toolInput)
  const outputRecord = recordValue(input.output)
  const structured = recordValue(outputRecord?.structuredContent)
  const thrownError = recordValue(input.error)
  const thrownCause = recordValue(thrownError?.cause)
  const thrownData = recordValue(thrownError?.data)
  const executionResult =
    recordValue(structured?.result) ?? recordValue(outputRecord?.result)
  const nestedError =
    recordValue(executionResult?.error) ??
    recordValue(structured?.error) ??
    recordValue(outputRecord?.error) ??
    recordValue(thrownData?.error) ??
    recordValue(thrownCause?.error)
  const details =
    recordValue(nestedError?.details) ??
    recordValue(structured?.details) ??
    recordValue(outputRecord?.details) ??
    recordValue(thrownData?.details) ??
    recordValue(thrownCause?.details) ??
    recordValue(thrownError?.details)
  // A completed run's return value is model data, even when it looks like
  // `{ ok: false, error }`. Native chat tools do report their own failures that
  // way, and a native read is the documented precursor to a Decide call, so
  // only those results are read that way.
  const failedEnvelope =
    outputRecord?.isError === true ||
    outputRecord?.status === 'error' ||
    structured?.status === 'error' ||
    (isNativeToolName(input.toolName) &&
      (outputRecord?.ok === false || executionResult?.ok === false))
  const message =
    (failedEnvelope ? errorMessage(structured?.error) : null) ??
    (failedEnvelope ? errorMessage(outputRecord?.error) : null) ??
    (failedEnvelope ? errorMessage(nestedError) : null) ??
    (failedEnvelope ? textFromContent(outputRecord?.content) : null) ??
    errorMessage(thrownData?.error) ??
    errorMessage(thrownCause?.error) ??
    errorMessage(thrownData) ??
    errorMessage(thrownCause) ??
    errorMessage(input.error)
  if (!message) return null

  const code =
    typeof structured?.errorCode === 'string'
      ? structured.errorCode
      : typeof outputRecord?.code === 'string'
        ? outputRecord.code
        : typeof nestedError?.code === 'string'
          ? nestedError.code
          : undefined

  const status =
    typeof details?.status === 'number'
      ? details.status
      : typeof nestedError?.status === 'number'
        ? nestedError.status
        : typeof thrownData?.status === 'number'
          ? thrownData.status
          : typeof thrownCause?.status === 'number'
            ? thrownCause.status
            : typeof thrownError?.status === 'number'
              ? thrownError.status
              : undefined
  const mcpCode =
    typeof details?.mcpCode === 'number'
      ? details.mcpCode
      : typeof nestedError?.mcpCode === 'number'
        ? nestedError.mcpCode
        : typeof thrownData?.mcpCode === 'number'
          ? thrownData.mcpCode
          : typeof thrownCause?.mcpCode === 'number'
            ? thrownCause.mcpCode
            : typeof thrownError?.mcpCode === 'number'
              ? thrownError.mcpCode
              : undefined
  const transportFailure =
    details?.transportFailure === true ||
    nestedError?.transportFailure === true ||
    thrownData?.transportFailure === true ||
    thrownCause?.transportFailure === true ||
    thrownError?.transportFailure === true
  const transportKind =
    details?.transportKind === 'timeout' ||
    details?.transportKind === 'dns' ||
    details?.transportKind === 'tls' ||
    details?.transportKind === 'http' ||
    details?.transportKind === 'connection' ||
    details?.transportKind === 'unknown'
      ? details.transportKind
      : thrownData?.transportKind === 'timeout' ||
          thrownData?.transportKind === 'dns' ||
          thrownData?.transportKind === 'tls' ||
          thrownData?.transportKind === 'http' ||
          thrownData?.transportKind === 'connection' ||
          thrownData?.transportKind === 'unknown'
        ? thrownData.transportKind
        : thrownCause?.transportKind === 'timeout' ||
            thrownCause?.transportKind === 'dns' ||
            thrownCause?.transportKind === 'tls' ||
            thrownCause?.transportKind === 'http' ||
            thrownCause?.transportKind === 'connection' ||
            thrownCause?.transportKind === 'unknown'
          ? thrownCause.transportKind
          : undefined
  const transportMessage =
    errorMessage(details?.transportMessage) ??
    errorMessage(thrownData?.transportMessage) ??
    errorMessage(thrownCause?.transportMessage) ??
    undefined
  const effectiveMessage =
    transportFailure && transportMessage ? transportMessage : message
  const resolvedMcpCode =
    mcpCode ??
    (typeof thrownData?.code === 'number' && thrownData.code < 0
      ? thrownData.code
      : typeof thrownCause?.code === 'number' && thrownCause.code < 0
        ? thrownCause.code
        : typeof thrownError?.code === 'number' && thrownError.code < 0
          ? thrownError.code
          : undefined)
  const resolvedTransportKind =
    transportKind ?? (resolvedMcpCode === -32001 ? 'timeout' : undefined)
  const resolvedTransportFailure =
    transportFailure || resolvedTransportKind !== undefined
  const kind = failureKind({
    message: effectiveMessage,
    code,
    status,
    transportKind: resolvedTransportKind,
    transportFailure: resolvedTransportFailure,
  })
  const stage =
    resolvedTransportKind === 'timeout'
      ? 'transport_timeout'
      : resolvedTransportFailure || resolvedTransportKind
        ? 'transport'
        : (explicitFailureStage(structured?.failureStage) ??
          explicitFailureStage(outputRecord?.failureStage) ??
          failureStage({
            message: effectiveMessage,
            refs,
            toolName: input.toolName,
          }))

  const userAction = failureAction({
    code,
    status,
    kind,
    transportKind: resolvedTransportKind,
  })
  const actionable = failureIsActionable({
    kind,
    status,
    mcpCode: resolvedMcpCode,
  })
  return {
    ...(code ? { code } : {}),
    message: effectiveMessage,
    userMessage: executorFailureUserMessage({
      refs,
      toolName: input.toolName,
      kind,
      userAction,
    }),
    ...(actionable ? { actionable: true } : {}),
    ...(kind ? { kind } : {}),
    ...(status === undefined ? {} : { status }),
    ...(resolvedMcpCode === undefined ? {} : { mcpCode: resolvedMcpCode }),
    ...(resolvedTransportFailure ? { transportFailure: true } : {}),
    ...(resolvedTransportKind ? { transportKind: resolvedTransportKind } : {}),
    ...(transportMessage ? { transportMessage } : {}),
    retryable: kind === 'rate_limited',
    userAction,
    stage,
  }
}
