import type { RiskClass } from './sdk.ts'

export type { RiskClass } from './sdk.ts'

export const RISK_CLASSES = [
  'read',
  'write',
  'send_external',
  'destructive',
] as const satisfies readonly RiskClass[]

export const PERMISSION_TRUST_LEVELS = ['auto', 'allow', 'ask'] as const

export type PermissionTrustLevel = (typeof PERMISSION_TRUST_LEVELS)[number]

export function defaultTrustLevelForRisk(
  riskClass: RiskClass | string | null | undefined,
): PermissionTrustLevel {
  switch (riskClass) {
    case 'read':
      return 'auto'
    case 'write':
      return 'allow'
    default:
      return 'ask'
  }
}

export type EffectiveTrustInput = {
  toolTrust?: PermissionTrustLevel | string | null
  connectionTrust?: PermissionTrustLevel | string | null
  riskClass: RiskClass | string | null | undefined
}

export type EffectiveTrust = {
  trust: PermissionTrustLevel
  visible: boolean
}

/**
 * Single source of truth for effective tool trust. Resolution order is tool
 * grant, connection grant, risk default; visibility derives last as
 * granted-visible so the access view, the runtime gate, and the connection
 * surface can never disagree about what an agent may use.
 */
export function resolveEffectiveTrust(
  input: EffectiveTrustInput,
): EffectiveTrust {
  const trust =
    (input.toolTrust as PermissionTrustLevel | undefined) ??
    (input.connectionTrust as PermissionTrustLevel | undefined) ??
    defaultTrustLevelForRisk(input.riskClass)
  return { trust, visible: trust !== 'ask' }
}

export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalizeJson(entry))
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalizeJson(entry)]),
    )
  }

  return value
}

export function canonicalJsonString(value: unknown) {
  return JSON.stringify(canonicalizeJson(value ?? null))
}

export function buildMcpAiToolKey(connectorId: string, toolName: string) {
  return `tool_${connectorId.replace(/-/g, '')}_${toolName}`
}

export type ExecutorToolRef = {
  executorSlug: string
  owner: string
  connection: string
  tool: string
}

const EXECUTOR_TOOL_REF_PATTERN =
  /tools\.([A-Za-z0-9_-]+)\.(org|user)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.$-]+?)\s*\(/g

export const EXECUTOR_DESCRIBE_TOOL_PATTERN =
  /tools\.describe\.tool\s*\(\s*\{[^}]*?\bpath\s*:\s*(['"`])([^'"`]+)\1/g

const STRING_ASSIGNMENT_PATTERN =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])([^'"`]+)\2/g

const EXECUTOR_DESCRIBE_VARIABLE_PATTERN =
  /tools\.describe\.tool\s*\(\s*\{[^}]*?\bpath\s*:\s*([A-Za-z_$][\w$]*)\s*[,}]/g

const EXECUTOR_DESCRIBE_SHORTHAND_PATTERN =
  /tools\.describe\.tool\s*\(\s*\{[^}]*?\bpath\s*[,}]/g

/** Parses an Executor tool path such as `google_calendar.user.calendar.events.insert`. */
function executorRefFromPath(path: string): ExecutorToolRef | null {
  const normalized = path.startsWith('tools.')
    ? path.slice('tools.'.length)
    : path
  const [executorSlug, owner, connection, ...toolParts] = normalized.split('.')
  const tool = toolParts.join('.')
  if (
    !executorSlug ||
    (owner !== 'org' && owner !== 'user') ||
    !connection ||
    !tool
  ) {
    return null
  }
  return { executorSlug, owner, connection, tool }
}

function collectExecutorToolRefs(
  code: unknown,
  includeDiscovery: boolean,
): ExecutorToolRef[] {
  if (typeof code !== 'string' || code.length === 0) return []
  const refs: ExecutorToolRef[] = []
  const seen = new Set<string>()
  const add = (ref: ExecutorToolRef | null) => {
    if (!ref) return
    const key = `${ref.executorSlug}.${ref.owner}.${ref.connection}.${ref.tool}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push(ref)
  }
  for (const match of code.matchAll(EXECUTOR_TOOL_REF_PATTERN)) {
    const [, executorSlug, owner, connection, tool] = match
    if (!executorSlug || !owner || !connection || !tool) continue
    add({ executorSlug, owner, connection, tool })
  }
  if (includeDiscovery) {
    for (const match of code.matchAll(EXECUTOR_DESCRIBE_TOOL_PATTERN)) {
      add(executorRefFromPath(match[2] ?? ''))
    }
    const literalVariables = new Map<string, string>()
    for (const match of code.matchAll(STRING_ASSIGNMENT_PATTERN)) {
      if (match[1] && match[3]) literalVariables.set(match[1], match[3])
    }
    for (const match of code.matchAll(EXECUTOR_DESCRIBE_VARIABLE_PATTERN)) {
      add(executorRefFromPath(literalVariables.get(match[1] ?? '') ?? ''))
    }
    if (code.match(EXECUTOR_DESCRIBE_SHORTHAND_PATTERN)) {
      add(executorRefFromPath(literalVariables.get('path') ?? ''))
    }
  }
  return refs
}

/** Direct tool calls only; discovery paths must not trigger execution approval. */
export function extractExecutorToolRefs(code: unknown): ExecutorToolRef[] {
  return collectExecutorToolRefs(code, false)
}

const EXECUTOR_SYSTEM_TOOL_PATTERN =
  /(?<![\w$.])tools\.(executor(?!\.(?:org|user)\.)(?:\.[A-Za-z_$][\w$]*)+)\s*\(/g

/**
 * Executor's own lookups that never reach a connected account. Executor's guide
 * tells agents to call them before any other tool, so they need no approval.
 */
export const EXECUTOR_DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  'executor.integrations.list',
  'executor.coreTools.connections.list',
])

/**
 * Paths of Executor's own tools that code calls, such as
 * `executor.coreTools.connections.create`. They manage connections and
 * policies, and have no owner or connection segment. Discovery is left out.
 */
export function extractExecutorSystemTools(code: string): string[] {
  const paths = [...code.matchAll(EXECUTOR_SYSTEM_TOOL_PATTERN)].flatMap(
    (match) =>
      match[1] && !EXECUTOR_DISCOVERY_TOOLS.has(match[1]) ? [match[1]] : [],
  )
  return [...new Set(paths)]
}

/** Direct and discovery refs for failure copy only. */
export function extractExecutorToolRefsForCopy(
  code: unknown,
): ExecutorToolRef[] {
  return collectExecutorToolRefs(code, true)
}

export function guardedMcpToolDescription(input: {
  connectorId: string
  toolName: string
  description?: string | null
}) {
  const base = input.description?.trim() ?? ''
  const writeLike =
    /(^|_)(write|create|update|delete|close|merge|comment|send|publish|grant|revoke)($|_)/i.test(
      input.toolName,
    )
  if (!writeLike) return base || undefined

  const guard =
    `External ${input.connectorId} write tool. Use only when the user explicitly asks to change ${input.connectorId} or a source-bound external object. ` +
    'Do not use this for generic Garden issue commands; use Garden issue tools such as update_issue_status instead.'
  return base ? `${guard}\n\n${base}` : guard
}
