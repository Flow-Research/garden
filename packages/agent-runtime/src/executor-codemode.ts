import { Result } from 'better-result'
import {
  extractExecutorToolRefs,
  extractExecutorToolRefsForCopy,
  type ExecutorToolRef,
} from '@garden/connectors/capabilities'
import { getConnectorByExecutorSlug } from '@garden/connectors/registry'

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

function inputCode(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const code = (input as Record<string, unknown>).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

/** Direct refs only, so discovery metadata never triggers execution approval. */
export function extractExecutorToolRefsFromInput(
  input: unknown,
): ExecutorToolRef[] {
  if (typeof input === 'string') return extractExecutorToolRefs(input)
  if (input && typeof input === 'object') {
    const code = inputCode(input)
    const direct = code === null ? [] : extractExecutorToolRefs(code)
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

export function mentionsUnparsedExecutorTools(input: unknown): boolean {
  const serialized =
    typeof input === 'string'
      ? input
      : input && typeof input === 'object'
        ? serializedInput(input)
        : ''
  return (
    serialized.includes('tools.') &&
    extractExecutorToolRefsForCopyFromInput(input).length === 0
  )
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
  transportKind?: ExecutorToolFailure['transportKind']
}): ExecutorFailureAction {
  if (input.code === 'insufficient_credits') return 'add_credits'
  if (input.status === 401) return 'reconnect'
  // Google returns 403 for missing scope and usage limits, so reconnecting
  // would not fix it. Name the permission problem instead.
  if (input.status === 403) return 'permission'
  if (input.transportKind === 'dns' || input.transportKind === 'tls') {
    return 'contact_support'
  }
  return 'none'
}

/**
 * Classifies a failure from structured MCP metadata. Message matching remains
 * only for older envelopes that predate the structured fields.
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
  if (input.status === 403) return 'permission'
  if (input.transportFailure || input.transportKind) {
    return input.transportKind === 'timeout' ? 'transport_timeout' : 'transport'
  }
  const lowerMessage = input.message.toLowerCase()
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
  const tool = (ref?.tool ?? input.toolName ?? '').toLowerCase()
  const slug = ref?.executorSlug ?? ''
  const connectorLabel = ref
    ? (getConnectorByExecutorSlug(ref.executorSlug)?.label ??
      executorSlugLabel(slug))
    : null
  if (input.userAction === 'add_credits') {
    return "You're out of credits to run this analysis. Add credits, then try again."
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
  const segments = tool.split(/[._-]/)
  const verb = segments.some((segment) =>
    ['create', 'insert', 'add'].includes(segment),
  )
    ? 'create'
    : segments.some((segment) => ['update', 'edit', 'modify'].includes(segment))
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
  if (
    failure.message &&
    (failure.kind === 'provider_error' || failure.kind === 'result_parsing')
  ) {
    diagnostics.message = failure.message
  }
  if (Object.keys(diagnostics).length === 0) return failure.userMessage
  return `${failure.userMessage}\n\nDiagnostic: ${JSON.stringify(diagnostics)}`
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
  // `{ ok: false, error }`. Only the Executor envelope can say the call failed.
  const failedEnvelope =
    outputRecord?.isError === true ||
    outputRecord?.status === 'error' ||
    structured?.status === 'error'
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
    transportKind: resolvedTransportKind,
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
    ...(kind ? { kind } : {}),
    ...(status === undefined ? {} : { status }),
    ...(resolvedMcpCode === undefined ? {} : { mcpCode: resolvedMcpCode }),
    ...(resolvedTransportFailure ? { transportFailure: true } : {}),
    ...(resolvedTransportKind ? { transportKind: resolvedTransportKind } : {}),
    ...(transportMessage ? { transportMessage } : {}),
    retryable: false,
    userAction,
    stage,
  }
}
