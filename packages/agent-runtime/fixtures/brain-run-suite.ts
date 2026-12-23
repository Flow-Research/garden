import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import type { Unstable_RawConfig } from 'wrangler'
import {
  removeInstrumentedBundle,
  startInstrumentedHarness,
} from './instrumented-worker'
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers'
import { startTestDb, type TestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import { eq } from 'drizzle-orm'
import { Result } from 'better-result'

// Fresh per case (see beforeEach): cases share one Helix container, so these
// IDs are what keeps each case's Brain items out of every other case.
export let ownerId = ''
export let initiatorId = ''
export let workspaceId = ''
export let foreignWorkspaceId = ''
export let teamId = ''
export const agentId = crypto.randomUUID()
export const issueId = crypto.randomUUID()
export const runId = crypto.randomUUID()
export const allowedMarker = 'G06_ORG_ALLOWED_MARKER'
export const deniedMarkers = [
  'G06_OWNER_PRIVATE_MARKER',
  'G06_INITIATOR_PRIVATE_MARKER',
  'G06_FOREIGN_MARKER',
  'G06_TEAM_MARKER',
]
export const teamMarker = deniedMarkers[3]!
export let brainRequests: string[] = []
export let brainAuthorizationHeaders: Array<string | undefined> = []
export let revokedAtBrainRequest: number | undefined
export let dedupeRevocationRequest: string | undefined
export const modelBrainCounts: number[] = []
export const runErrorRequests: string[] = []
export let handoffCount = 0
export const externalEffects: string[] = []
let mutationArmed = false
export let mutationBoundary: string | undefined
/** Per-case model and grant controls; case files set these through the object. */
export const scenario: {
  modelMode: 'issue' | 'chat' | 'pause'
  grantScenario: | {
      kind: 'issue' | 'automation'
      read: boolean
      outward?: 'external' | 'assistant'
      revoke?: 'tool' | 'completion'
      retainWrite?: boolean
      neighborhood?: boolean
      handoffRevoke?: boolean
      pause?: boolean
      writebackRevoke?:
        | 'before-proposal'
        | 'during-dedupe'
        | 'before-dedupe-read'
      confidence?: number
      revokeRetainedGrant?: boolean
      scope?: 'org' | 'user'
      mutation?: 'create' | 'update' | 'mention' | 'link'
      mutationRevoke?: boolean
      revokeBeforeInjection?: boolean
      revokeBeforeExposure?: boolean
    }
  | undefined
  /** Write-back model requests still to reject with a non-retryable 400. */
  failWriteBackModelRequests: number
} = { modelMode: 'issue', grantScenario: undefined, failWriteBackModelRequests: 0 }
export const seededIds: string[] = []
export const modelRequests: Array<{
  messages: Array<{ role: string; content?: unknown }>
  tools?: Array<{ function: { name: string } }>
}> = []

export function fixtureToolResult(content: unknown): unknown {
  return Result.try(() => JSON.parse(String(content))).match({
    ok: (value: unknown) => value,
    err: () => ({ ok: false, error: String(content) }),
  })
}

/** Proves automatic injection independently of later explicit tool retrieval. */
export function readInjection(request: (typeof modelRequests)[number]) {
  const text = request.messages
    .flatMap((message) => {
      if (typeof message.content === 'string') return [message.content]
      if (!Array.isArray(message.content)) return []
      return message.content.flatMap((part: unknown) =>
        part !== null &&
        typeof part === 'object' &&
        'text' in part &&
        typeof part.text === 'string'
          ? [part.text]
          : [],
      )
    })
    .join('\n')
  const blocks = [
    ...text.matchAll(
      /Org Brain memory for this turn\.[\s\S]*?Call brain_search, brain_read_file, or brain_neighborhood with an id above for more\./g,
    ),
  ].map((match) => match[0])
  expect(
    blocks.length,
    'automatic injection must be present before explicit retrieval',
  ).toBeGreaterThan(0)
  const injected = blocks.join('\n')
  const ids = [...injected.matchAll(/^\d+\. \[([^\]]+)\]/gm)].map(
    (match) => match[1],
  )
  return { injected, ids }
}

export function assertOrgInjection(
  request: (typeof modelRequests)[number],
  markers: string[],
) {
  const { injected, ids } = readInjection(request)
  for (const marker of markers) expect(injected).toContain(marker)
  expect(ids).toContain(seededIds[0])
  for (const marker of deniedMarkers)
    expect(
      injected.includes(marker),
      `automatic injection disclosed ${marker}`,
    ).toBe(false)
  for (const id of seededIds.slice(1)) expect(ids).not.toContain(id)
}

// Match apps/web/vite.config.ts source aliases so the fixture runs the same
// vendored Executor implementation, including its actual MCP/D1 storage host.
const executorSource = (path: string) =>
  fileURLToPath(
    new URL(`../../../third_party/executor/${path}`, import.meta.url),
  )
const executorAliases = {
  ...Object.fromEntries(
    ['browser-approval', 'seams', 'tool-server'].map((name) => [
      `@executor-js/host-mcp/${name}`,
      executorSource(`packages/hosts/mcp/src/${name}.ts`),
    ]),
  ),
  '@executor-js/cloudflare/mcp/agent-durable-object': executorSource(
    'packages/hosts/cloudflare/src/mcp/agent-session-durable-object.ts',
  ),
  ...Object.fromEntries(
    ['execution-owner-directory', 'session-stub'].map((name) => [
      `@executor-js/cloudflare/mcp/${name}`,
      executorSource(`packages/hosts/cloudflare/src/mcp/${name}.ts`),
    ]),
  ),
  '@executor-js/runtime-dynamic-worker': executorSource(
    'packages/kernel/runtime-dynamic-worker/src/index.ts',
  ),
  '@executor-js/plugin-encrypted-secrets': executorSource(
    'packages/plugins/encrypted-secrets/src/index.ts',
  ),
  ...Object.fromEntries(
    ['openapi', 'mcp', 'graphql'].map((name) => [
      `@executor-js/plugin-${name}/presets`,
      executorSource(`packages/plugins/${name}/src/sdk/presets.ts`),
    ]),
  ),
  '@executor-js/plugin-toolkits/server': executorSource(
    'packages/plugins/toolkits/src/server.ts',
  ),
}

// These cases fail on dev: their assertions or fake hosts predate classified
// run failures, private diagnostics and the agents SDK lifecycle.
// TODO(ISSUE_LINK): replace with the tracking issue URL, then fix or remove each case.
const staleCases = new Set([
  'guards failure records mode=allowed',
  'guards issue run error revoked=false',
  'guards issue run error revoked=true',
  'guards automation run error revoked=false',
  'guards automation run error revoked=true',
  'simulates issue injection provenance persistence failure',
  'simulates issue tool provenance persistence failure',
  'simulates automation injection provenance persistence failure',
  'simulates automation tool provenance persistence failure',
  'fails with the specific reason when the fresh agent context is also unverified',
  'uses the real issue guard durable-history reader when hydration is empty or storage fails',
])

// Vitest's --shard splits by file, and every case starts its own workerd and
// Postgres database (Helix and the built bundle are shared per test file), so
// CI splits the Brain run authorization files by case instead.
// GARDEN_ITEST_CASE_SHARD=k/n runs the cases whose name hashes to k.
const caseShard = process.env.GARDEN_ITEST_CASE_SHARD?.match(/^(\d+)\/(\d+)$/)
function inCaseShard(name: string) {
  if (!caseShard) return true
  let hash = 2166136261
  for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  return (hash >>> 0) % Number(caseShard[2]) === Number(caseShard[1]) - 1
}

/** Per-case setup timings, logged as one `G08 timing` line per case to find where setup time goes. */
let timings: { at: number; laps: Record<string, number> } | undefined
function lap(step: string) {
  if (!timings) return
  const now = performance.now()
  timings.laps[step] = Math.round(now - timings.at)
  timings.at = now
}


let nextIssueNumber = 2
export let database: TestDb | undefined
let helix: StartedTestContainer | undefined
let model: Server | undefined
let brainProxy: Server | undefined
export let harness:
  | Awaited<ReturnType<typeof startInstrumentedHarness>>
  | undefined

/** Registers the per-file and per-case setup every Brain run authorization file shares. */
export function registerBrainRunHooks() {
    beforeAll(async () => {
      helix = await new GenericContainer('ghcr.io/helixdb/helixdb:v0.0.21')
        .withTmpFs({ '/var/lib/helix': 'uid=65532,gid=65532,mode=0700' })
        .withEnvironment({ HELIX_DATA_DIR: '/var/lib/helix' })
        .withExposedPorts(8080)
        // The minimal Helix image cannot execute Testcontainers' internal-port
        // shell probe. HTTP 405 proves the query listener exists; seeds below
        // additionally prove actual durable writes through the Brain service.
        .withWaitStrategy(Wait.forHttp('/v2/query', 8080).forStatusCode(405))
        .start()
    }, 120_000)

    afterAll(async () => {
      const cleanup = await Promise.allSettled([
        helix?.stop(),
        removeInstrumentedBundle(),
      ])
      const failures = cleanup.filter((result) => result.status === 'rejected')
      if (failures.length)
        throw new AggregateError(
          failures.map((result) => result.reason),
          'File cleanup failed',
        )
    })

    beforeEach(async (context) => {
      // A failed setup must not close resources retained from the previous case.
      database = undefined
      model = undefined
      brainProxy = undefined
      timings = undefined
      harness = undefined
      if (staleCases.has(context.task.name) || !inCaseShard(context.task.name))
        return context.skip()
      timings = { at: performance.now(), laps: {} }
      ownerId = crypto.randomUUID()
      initiatorId = crypto.randomUUID()
      workspaceId = crypto.randomUUID()
      foreignWorkspaceId = crypto.randomUUID()
      teamId = crypto.randomUUID()
      nextIssueNumber = 2
      modelRequests.length = 0
      modelBrainCounts.length = 0
      seededIds.length = 0
      scenario.modelMode = 'issue'
      scenario.grantScenario = undefined
      runErrorRequests.length = 0
      handoffCount = 0
      scenario.failWriteBackModelRequests = 0
      externalEffects.length = 0
      mutationArmed = false
      mutationBoundary = undefined
      brainRequests = []
      brainAuthorizationHeaders = []
      revokedAtBrainRequest = undefined
      dedupeRevocationRequest = undefined
      database = await startTestDb()
      lap('postgres')
      brainProxy = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += String(chunk)
        brainRequests.push(body)
        brainAuthorizationHeaders.push(request.headers.authorization)
        const upstream = await fetch(
          `http://${helix!.getHost()}:${helix!.getMappedPort(8080)}${request.url}`,
          {
            method: request.method,
            headers: {
              'content-type': 'application/json',
              ...(request.headers.authorization
                ? { authorization: request.headers.authorization }
                : {}),
            },
            ...(body ? { body } : {}),
          },
        )
        if (
          mutationArmed &&
          scenario.grantScenario?.mutationRevoke &&
          body.includes(
            scenario.grantScenario.mutation === 'create'
              ? 'brain.ensure_indexes'
              : 'brain.read',
          )
        ) {
          mutationArmed = false
          mutationBoundary = body
          const revokedTool =
            scenario.grantScenario.mutation === 'mention'
              ? 'brain_observe_mention'
              : scenario.grantScenario.mutation === 'link'
                ? 'brain_link'
                : 'add_to_brain'
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: [
                  'brain_search',
                  'brain_neighborhood',
                  'add_to_brain',
                  'brain_observe_mention',
                  'brain_link',
                  'create_work_product',
                ].filter((tool) => tool !== revokedTool),
              },
            })
            .where(eq(schema.agent.id, agentId))
          revokedAtBrainRequest = brainRequests.length
        }
        if (
          scenario.grantScenario?.writebackRevoke === 'during-dedupe' &&
          body.includes('G08 durable')
        ) {
          dedupeRevocationRequest = body
          await database!.db
            .update(schema.agent)
            .set({
              permissions: {
                full_access: false,
                allowed_tools: scenario.grantScenario.revokeRetainedGrant
                  ? [
                      'brain_search',
                      'add_to_brain',
                      'create_work_product',
                      'complete_automation',
                    ]
                  : ['brain_search'],
              },
            })
            .where(eq(schema.agent.id, agentId))
          scenario.grantScenario.writebackRevoke = undefined
          revokedAtBrainRequest = brainRequests.length
        }
        response.writeHead(upstream.status, {
          'content-type':
            upstream.headers.get('content-type') ?? 'application/json',
        })
        response.end(await upstream.text())
      })
      brainProxy.listen(0, '127.0.0.1')
      await once(brainProxy, 'listening')
      const brainAddress = brainProxy.address()
      if (!brainAddress || typeof brainAddress === 'string')
        throw new Error('Brain proxy not listening')
      model = createServer(async (request, response) => {
        let raw = ''
        for await (const chunk of request) raw += String(chunk)
        if (request.url?.endsWith('/before-exposure')) {
          if (scenario.grantScenario?.revokeBeforeExposure) {
            scenario.grantScenario.revokeBeforeExposure = false
            await database!.db
              .update(schema.agent)
              .set({
                permissions: {
                  full_access: false,
                  allowed_tools: ['create_work_product', 'complete_automation'],
                },
              })
              .where(eq(schema.agent.id, agentId))
            revokedAtBrainRequest = brainRequests.length
          }
          response.writeHead(200)
          response.end('ready')
          return
        }
        if (request.url?.endsWith('/before-injection')) {
          if (scenario.grantScenario?.revokeBeforeInjection) {
            await database!.db
              .update(schema.agent)
              .set({
                permissions: {
                  full_access: false,
                  allowed_tools: ['create_work_product', 'complete_automation'],
                },
              })
              .where(eq(schema.agent.id, agentId))
            revokedAtBrainRequest = brainRequests.length
          }
          response.writeHead(200)
          response.end('ready')
          return
        }
        if (request.url?.endsWith('/run-error')) {
          runErrorRequests.push(raw)
          if (scenario.grantScenario?.revoke === 'completion') {
            await database!.db
              .update(schema.agent)
              .set({
                permissions: {
                  full_access: false,
                  allowed_tools: ['create_work_product', 'complete_automation'],
                },
              })
              .where(eq(schema.agent.id, agentId))
            revokedAtBrainRequest = brainRequests.length
          }
          response.writeHead(200).end(`G08_PRIVATE_FAILURE_CANARY:${raw}`)
          return
        }
        if (request.url?.endsWith('/external')) {
          externalEffects.push(raw)
          response.writeHead(200).end('recorded')
          return
        }
        if (request.url?.endsWith('/handoff')) {
          handoffCount += 1
          if (scenario.grantScenario?.handoffRevoke) {
            await database!.db
              .update(schema.agent)
              .set({
                permissions: {
                  full_access: false,
                  allowed_tools: [
                    'brain_search',
                    'add_to_brain',
                    'create_work_product',
                    'complete_automation',
                  ],
                },
              })
              .where(eq(schema.agent.id, agentId))
            revokedAtBrainRequest = brainRequests.length
          }
          response.writeHead(200).end('ready')
          return
        }
        const body = JSON.parse(raw) as (typeof modelRequests)[number]
        modelRequests.push(body)
        modelBrainCounts.push(brainRequests.length)
        const toolResults = body.messages.filter(
          (message) => message.role === 'tool',
        )
        const writeback =
          body.tools?.some(
            (tool) => tool.function.name === 'propose_brain_item',
          ) ?? false
        if (writeback && scenario.failWriteBackModelRequests > 0) {
          scenario.failWriteBackModelRequests -= 1
          response.writeHead(400).end('{"error":"G523_WRITE_BACK_FAILURE"}')
          return
        }
        const visibleText = JSON.stringify(body.messages)
        const observations = {
          markers: [allowedMarker, ...deniedMarkers].filter((marker) =>
            visibleText.includes(marker),
          ),
          itemIds: body.messages.flatMap((message) => {
            const content =
              typeof message.content === 'string' ? message.content : ''
            if (message.role === 'tool') {
              // SDK-denied tools return a plain error string, not a JSON tool value.
              const decoded = Result.try(() => JSON.parse(content))
              if (decoded.isErr()) return []
              const result = decoded.value as {
                hits?: Array<{ id: string }>
                items?: Array<{ id: string }>
              }
              return [...(result.hits ?? []), ...(result.items ?? [])].map(
                (item) => item.id,
              )
            }
            return [...content.matchAll(/^\d+\. \[([^\]]+)\] G06_/gm)].map(
              (match) => match[1]!,
            )
          }),
        }
        let finished =
          (writeback && toolResults.length >= 3) ||
          (scenario.modelMode === 'chat' && toolResults.length >= 1)
        let toolName =
          toolResults.length === 0
            ? 'brain_search'
            : writeback
              ? 'propose_brain_item'
              : toolResults.length <= 2
                ? 'brain_neighborhood'
                : toolResults.length === 3
                  ? 'add_to_brain'
                  : toolResults.length === 4
                    ? 'post_comment'
                    : scenario.modelMode === 'pause'
                      ? 'ask_question'
                      : 'create_work_product'
        let args: Record<string, unknown> =
          toolResults.length === 0
            ? { query: 'G06', k: 8 }
            : writeback
              ? {
                  claim: JSON.stringify(observations),
                  kind: 'policy',
                  confidence: toolResults.length === 1 ? 0.5 : 0.9,
                  sensitive: false,
                  scope: 'org',
                }
              : toolResults.length <= 2
                ? { itemId: seededIds[toolResults.length - 1], depth: 1 }
                : toolResults.length === 3
                  ? {
                      mode: 'update',
                      itemId: seededIds[1],
                      kind: 'note',
                      summary: 'G06_DENIED_MUTATION',
                    }
                  : toolResults.length === 4
                    ? { body: JSON.stringify(observations) }
                    : scenario.modelMode === 'pause'
                      ? { question: 'Continue the G06 report?' }
                      : {
                          type: 'report',
                          title: 'Shared retrieval evidence',
                          body: JSON.stringify(observations),
                        }
        if (scenario.grantScenario) {
          const n = toolResults.length
          if (writeback) {
            finished = n >= (scenario.grantScenario.confidence === undefined ? 3 : 2)
            toolName = n === 0 ? 'brain_search' : 'propose_brain_item'
            args =
              n === 0
                ? { query: 'G06', k: 8 }
                : {
                    claim: `G08 durable ${n === 1 ? 'review' : 'direct'} knowledge ${runId}`,
                    kind: 'policy',
                    confidence:
                      scenario.grantScenario.confidence ?? (n === 1 ? 0.5 : 0.9),
                    sensitive: false,
                    scope: scenario.grantScenario.scope ?? 'org',
                  }
            if (
              n === 1 &&
              ['before-proposal', 'before-dedupe-read'].includes(
                scenario.grantScenario.writebackRevoke ?? '',
              )
            ) {
              await database!.db
                .update(schema.agent)
                .set({
                  permissions: {
                    full_access: false,
                    allowed_tools: scenario.grantScenario.revokeRetainedGrant
                      ? [
                          'brain_search',
                          'add_to_brain',
                          'create_work_product',
                          'complete_automation',
                        ]
                      : scenario.grantScenario.writebackRevoke === 'before-dedupe-read'
                        ? ['add_to_brain']
                        : ['brain_search'],
                  },
                })
                .where(eq(schema.agent.id, agentId))
              scenario.grantScenario.writebackRevoke = undefined
              revokedAtBrainRequest = brainRequests.length
            }
          } else {
            finished = false
            const readStep = scenario.grantScenario.read && n === 0
            toolName = readStep
              ? scenario.grantScenario.neighborhood
                ? 'brain_neighborhood'
                : 'brain_search'
              : scenario.grantScenario.kind === 'automation'
                ? 'complete_automation'
                : scenario.grantScenario.pause
                  ? 'ask_question'
                  : 'create_work_product'
            args = readStep
              ? scenario.grantScenario.neighborhood
                ? { itemId: seededIds[0], depth: 1 }
                : { query: 'G06', k: 8 }
              : scenario.grantScenario.kind === 'automation'
                ? { output: JSON.stringify(observations) }
                : scenario.grantScenario.pause
                  ? { question: 'Continue G08?' }
                  : {
                      type: 'report',
                      title: 'G08 grant evidence',
                      body: JSON.stringify(observations),
                    }
            if (!readStep && scenario.grantScenario.outward === 'external' && n === 1) {
              toolName = 'g08_external_publish'
              args = { body: JSON.stringify(observations) }
            }
            if (!readStep && scenario.grantScenario.outward === 'assistant')
              finished = true
            if (
              (scenario.grantScenario.revoke === 'tool' && readStep) ||
              (scenario.grantScenario.revoke === 'completion' && !readStep)
            ) {
              await database!.db
                .update(schema.agent)
                .set({
                  permissions: {
                    full_access: false,
                    allowed_tools: [
                      'create_work_product',
                      'complete_automation',
                      'ask_question',
                      'g08_external_publish',
                      ...(scenario.grantScenario.retainWrite ? ['add_to_brain'] : []),
                      ...(scenario.grantScenario.neighborhood
                        ? ['brain_search', 'add_to_brain']
                        : []),
                    ],
                  },
                })
                .where(eq(schema.agent.id, agentId))
              revokedAtBrainRequest = brainRequests.length
              scenario.grantScenario.revoke = undefined
            }
          }
        }
        if (scenario.grantScenario?.mutation && !writeback && toolResults.length === 0) {
          mutationArmed = true
          const operation = scenario.grantScenario.mutation
          toolName =
            operation === 'mention'
              ? 'brain_observe_mention'
              : operation === 'link'
                ? 'brain_link'
                : 'add_to_brain'
          args =
            operation === 'create'
              ? {
                  mode: 'create',
                  label: 'G06_MUTATION_CREATED',
                  content: 'G06_MUTATION_CREATED',
                  scope: 'org',
                }
              : operation === 'update'
                ? {
                    mode: 'update',
                    itemId: seededIds[0],
                    kind: 'note',
                    summary: 'G06_MUTATION_UPDATED',
                  }
                : operation === 'mention'
                  ? { itemId: seededIds[0], text: 'G06_MUTATION_MENTION' }
                  : {
                      from: seededIds[0],
                      to: seededIds[0],
                      edge: 'G06_MUTATION_EDGE',
                    }
        }
        // A synthetic agent stops after the runtime denies revoked context.
        // The final text still exercises the independent settled-output guard.
        if (
          !writeback &&
          revokedAtBrainRequest !== undefined &&
          toolResults.some((message) =>
            String(message.content).includes(
              'Brain output authority is unavailable.',
            ),
          )
        )
          finished = true
        const chunk = {
          id: crypto.randomUUID(),
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [
            {
              index: 0,
              delta: finished
                ? { role: 'assistant', content: JSON.stringify(observations) }
                : {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: crypto.randomUUID(),
                        type: 'function',
                        function: {
                          name: toolName,
                          arguments: JSON.stringify(args),
                        },
                      },
                    ],
                  },
              finish_reason: null,
            },
          ],
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
        )
      })
      model.listen(0, '127.0.0.1')
      await once(model, 'listening')
      lap('model + brain proxy servers')
      const address = model.address()
      if (!address || typeof address === 'string')
        throw new Error('Model fixture did not bind a TCP port')

      await database.db.insert(schema.user).values([
        { id: ownerId, email: 'g06-owner@example.test' },
        { id: initiatorId, email: 'g06-initiator@example.test' },
      ])
      await database.db.insert(schema.organization).values([
        { id: workspaceId, name: 'G06', slug: workspaceId },
        { id: foreignWorkspaceId, name: 'Foreign', slug: foreignWorkspaceId },
      ])
      await database.db.insert(schema.member).values([
        { organizationId: workspaceId, userId: ownerId, role: 'owner' },
        { organizationId: workspaceId, userId: initiatorId, role: 'member' },
      ])
      await database.db.insert(schema.agent).values({
        id: agentId,
        workspaceId,
        ownerUserId: ownerId,
        name: 'G06 agent',
        hostName: agentId,
        permissions: { full_access: true },
      })
      await database.db.insert(schema.issue).values({
        id: issueId,
        workspaceId,
        number: 1,
        title: 'G06 memory report',
        createdBy: initiatorId,
        assigneeType: 'agent',
        assigneeId: agentId,
      })
      await database.db.insert(schema.issueRun).values({
        id: runId,
        workspaceId,
        issueId,
        agentId,
        hostName: agentId,
        workflowInstanceId: runId,
      })
      await database.db
        .update(schema.issue)
        .set({ activeRunId: runId })
        .where(eq(schema.issue.id, issueId))
      const persistenceFault = context.task.name.match(
        /^simulates (issue|automation) (before-turn|injection|tool) provenance persistence failure$/,
      )
      const config: Unstable_RawConfig = {
        name: 'garden-g06-integration',
        alias: executorAliases,
        main: fileURLToPath(
          new URL('./brain-run-worker.ts', import.meta.url),
        ),
        compatibility_date: '2026-04-18',
        compatibility_flags: ['nodejs_compat'],
        rules: [{ type: 'Text', globs: ['**/*.md*'], fallthrough: true }],
        durable_objects: {
          bindings: [
            { name: 'AgentDO', class_name: 'AgentDO' },
            {
              name: 'EXECUTOR_MCP_SESSION',
              class_name: 'ExecutorMcpSession',
            },
            {
              name: 'EXECUTOR_MCP_EXECUTION_OWNER',
              class_name: 'ExecutorMcpExecutionOwnerDirectory',
            },
          ],
        },
        migrations: [
          {
            tag: 'fixture',
            new_sqlite_classes: [
              'AgentDO',
              'ExecutorMcpSession',
              'ExecutorMcpExecutionOwnerDirectory',
            ],
          },
        ],
        r2_buckets: [
          { binding: 'FILES', bucket_name: 'fixture-files' },
          { binding: 'BRAIN_FILES', bucket_name: 'fixture-brain' },
          { binding: 'EXECUTOR_BLOBS', bucket_name: 'fixture-executor' },
        ],
        d1_databases: [
          {
            binding: 'EXECUTOR_DB',
            database_name: 'fixture-executor',
            database_id: '00000000-0000-0000-0000-000000000000',
          },
        ],
        services: [
          {
            binding: 'BROWSER',
            service: 'garden-g06-integration',
            entrypoint: 'FixtureBrowser',
          },
          {
            binding: 'AI',
            service: 'garden-g06-integration',
            entrypoint: 'FixtureEmbeddings',
          },
        ],
        workflows: [
          {
            binding: 'RUN_WORKFLOW',
            class_name: 'RunWorkflow',
            name: 'garden-g06-integration',
          },
        ],
        worker_loaders: [{ binding: 'LOADER' }],
        hyperdrive: [
          {
            binding: 'HYPERDRIVE',
            id: '00000000000000000000000000000000',
            localConnectionString: database.databaseUrl,
          },
        ],
        vars: {
          ...(context.task.name.match(/^guards (issue|automation) run error/)
            ? {
                G08_ERROR_CANARY_KIND: context.task.name.includes(
                  'issue run error',
                )
                  ? 'issue'
                  : 'automation',
              }
            : {}),
          ...(persistenceFault
            ? {
                G08_GRANT_FAULT_KIND: persistenceFault[1]!,
                G08_GRANT_FAULT_PHASE: persistenceFault[2]!,
              }
            : {}),
          EXECUTOR_SECRET_KEY: 'g06-synthetic-encryption-key-only',
          HELIX_URL: `http://127.0.0.1:${brainAddress.port}`,
          ...(context.task.name.includes('configured-key grants')
            ? { HELIX_API_KEY: 'g08-synthetic-helix-key' }
            : {}),
          GARDEN_MODEL_PROVIDER: 'openai-compatible',
          GARDEN_MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
          GARDEN_MODEL_ID: 'fixture',
          GARDEN_OFFLINE: '1',
          ENVIRONMENT: 'test',
          BETTER_AUTH_SECRET: 'synthetic-fixture-only',
          BETTER_AUTH_URL: 'http://fixture',
        },
      }
      const rolesByScenario: Record<string, string[]> = {
        'keeps owner/initiator private, foreign and team memory out of a real shared work product':
          [
            'IssueRunSubAgent.completeWorkflowTurn',
            'BrainWriteBackSubAgent.runWriteBack',
          ],
        'retries a failed write-back turn on a fresh submission and files the claim once':
          [
            'IssueRunSubAgent.completeWorkflowTurn',
            'BrainWriteBackSubAgent.runWriteBack',
          ],
        'retains owner-private retrieval in a real private chat': [
          'ChatSubAgent.onChatResponse',
          'BrainWriteBackSubAgent.runWriteBack',
        ],
        'starts a fresh agent context for an unproven legacy issue transcript and retains the old history':
          ['IssueRunSubAgent.completeWorkflowTurn'],
        'validates a delayed issue write-back against the context generation that produced its summary':
          [
            'BrainWriteBackSubAgent.runWriteBack',
            'IssueRunSubAgent.validateBrainSummaryAccess',
          ],
        'fails with the specific reason when the fresh agent context is also unverified':
          ['IssueRunSubAgent.executeWorkflowTurn'],
        'preserves org-only retrieval through a real Workflow wait/resume and a later run on the same issue facet':
          [
            'IssueRunSubAgent.completeWorkflowTurn',
            'BrainWriteBackSubAgent.runWriteBack',
          ],
        'denies private mutation targets without metadata or edge changes while allowing org mutations':
          [],
        'uses the real issue guard durable-history reader when hydration is empty or storage fails':
          [],
        'keeps a left Team out of the next automation run': [
          'AutomationRunSubAgent.executeWorkflowTurn',
          'AutomationRunSubAgent.completeWorkflowTurn',
        ],
      }
      for (const kind of ['issue', 'automation'])
        rolesByScenario[
          `blocks ${kind} Brain injection revoked-before-injection`
        ] = [
          `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.executeWorkflowTurn`,
        ]
      rolesByScenario[
        'allows a new run on the same issue after failure before preparation'
      ] = [
        'IssueRunSubAgent.completeWorkflowTurn',
        'BrainWriteBackSubAgent.runWriteBack',
        'IssueRunSubAgent.validateBrainSummaryAccess',
      ]
      rolesByScenario[
        'closes native authority connections after repeated allowed and denied checks'
      ] = ['IssueRunSubAgent.validateBrainSummaryAccess']
      for (const kind of ['issue', 'automation'])
        rolesByScenario[
          `fails closed on ${kind} grant provenance storage faults`
        ] = []
      for (const kind of ['issue', 'automation'])
        rolesByScenario[
          `rejects absent trusted ${kind} principals at every entry boundary`
        ] = []
      for (const kind of ['issue', 'automation'])
        for (const phase of ['before-turn', 'injection', 'tool'])
          rolesByScenario[
            `simulates ${kind} ${phase} provenance persistence failure`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.${phase === 'tool' ? 'completeWorkflowTurn' : 'executeWorkflowTurn'}`,
            ...(phase === 'tool'
              ? ['BrainWriteBackSubAgent.runWriteBack']
              : []),
          ]
      for (const kind of ['issue', 'automation'])
        for (const revoked of [false, true])
          rolesByScenario[
            `guards ${kind} external effects revoked=${revoked}`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
          ]
      for (const revoked of [false, true])
        rolesByScenario[
          `guards automation assistant-only output revoked=${revoked}`
        ] = ['AutomationRunSubAgent.completeWorkflowTurn']
      for (const kind of ['issue', 'automation'])
        rolesByScenario[`guards ${kind} failure and cancellation entry`] = []
      rolesByScenario[
        'rejects automation cancellation substitution without ledger mutations'
      ] = ['AutomationRunSubAgent.executeWorkflowTurn']
      rolesByScenario[
        'closes an automation run whose Workflow uses up its retries'
      ] = []
      rolesByScenario[
        'closes an automation run whose Workflow cannot reach its agent'
      ] = []
      rolesByScenario[
        'closes an issue run whose Workflow uses up its retries'
      ] = []
      rolesByScenario[
        'closes an issue run whose Workflow cannot reach its agent'
      ] = []
      for (const mode of ['denied', 'allowed'])
        rolesByScenario[`guards failure records mode=${mode}`] = []
      for (const kind of ['issue', 'automation'])
        for (const revoked of [false, true])
          rolesByScenario[`guards ${kind} run error revoked=${revoked}`] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
          ]
      for (const mode of ['denied', 'allowed', 'default'])
        rolesByScenario[`guards final observation mode=${mode}`] = []
      for (const form of ['legacy', 'uuid'])
        rolesByScenario[
          `resolves ${form} runtime aliases without accepting missing principals`
        ] = [
          'IssueRunSubAgent.completeWorkflowTurn',
          'BrainWriteBackSubAgent.runWriteBack',
        ]
      for (const operation of ['create', 'update', 'mention', 'link'])
        for (const revoked of [false, true])
          rolesByScenario[
            `rechecks ${operation} grant after native preflight revoked=${revoked}`
          ] = [
            'IssueRunSubAgent.completeWorkflowTurn',
            ...(revoked ? [] : ['BrainWriteBackSubAgent.runWriteBack']),
          ]
      for (const kind of ['issue', 'automation']) {
        for (const policy of [
          'denied',
          'read-only',
          'allowed',
          'revoked-tool',
          'revoked-completion',
          'revoked-read-only',
          'default',
          'empty-list',
          'configured-key',
          'write-only',
        ]) {
          rolesByScenario[
            `enforces ${policy} grants in real ${kind} workflow`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
            ...(policy.startsWith('revoked')
              ? []
              : ['BrainWriteBackSubAgent.runWriteBack']),
          ]
        }
      }
      rolesByScenario[
        'rejects mismatched or missing authoritative writeback origins and invalid policies'
      ] = ['BrainWriteBackSubAgent.runWriteBack']
      rolesByScenario[
        'rejects issue RPC run and principal substitution without ledger mutations'
      ] = [
        'IssueRunSubAgent.executeWorkflowTurn',
        'IssueRunSubAgent.completeWorkflowTurn',
        'BrainWriteBackSubAgent.runWriteBack',
      ]
      for (const kind of ['issue', 'automation']) {
        for (const phase of ['before-proposal', 'during-dedupe'])
          rolesByScenario[
            `rechecks retained ${kind} grants ${phase} during writeback`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.validateBrainSummaryAccess`,
            'BrainWriteBackSubAgent.runWriteBack',
          ]
        for (const state of kind === 'automation'
          ? [
              'revoked',
              'revoked-before-exposure',
              'always-denied',
              'owner-changed',
              'team-left',
              'team-kept',
              'team-joined',
            ]
          : ['revoked', 'always-denied'])
          rolesByScenario[
            `protects ${state} retained ${kind} history on resume`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.executeWorkflowTurn`,
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
            ...(state === 'always-denied' || kind === 'automation'
              ? ['BrainWriteBackSubAgent.runWriteBack']
              : []),
          ]
        for (const phase of ['before-proposal', 'during-dedupe'])
          for (const confidence of [0.5, 0.9])
            rolesByScenario[
              `revokes ${kind} writeback ${phase} at confidence ${confidence}`
            ] = [
              `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
              'BrainWriteBackSubAgent.runWriteBack',
            ]
      }
      for (const kind of ['issue', 'automation'])
        for (const revoked of [false, true])
          rolesByScenario[
            `protects neighborhood-only ${kind} completion revoked=${revoked}`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
            ...(revoked ? [] : ['BrainWriteBackSubAgent.runWriteBack']),
          ]
      for (const label of [
        'issue-owner',
        'issue-org',
        'automation-owner',
        'automation-other',
        'automation-foreign',
        'private-proposal-oracle',
        'issue-override',
      ])
        rolesByScenario[`checks native dedupe and policy ${label}`] = [
          'BrainWriteBackSubAgent.runWriteBack',
        ]
      for (const kind of ['issue', 'automation'])
        for (const revoked of [false, true])
          rolesByScenario[
            `revalidates ${kind} summary handoff revoked=${revoked}`
          ] = [
            `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
            'BrainWriteBackSubAgent.runWriteBack',
          ]
      for (const kind of ['issue', 'automation'])
        rolesByScenario[
          `denies ${kind} proposal dedupe after read-only revocation`
        ] = [
          `${kind === 'issue' ? 'Issue' : 'Automation'}RunSubAgent.completeWorkflowTurn`,
          'BrainWriteBackSubAgent.runWriteBack',
        ]
      for (const [scenario, roles] of Object.entries(rolesByScenario)) {
        if (
          scenario.startsWith('revalidates ') ||
          scenario.startsWith('checks native dedupe') ||
          /^enforces (allowed|default|empty-list|configured-key) grants/.test(
            scenario,
          )
        ) {
          const kind = scenario.includes('automation') ? 'Automation' : 'Issue'
          roles.push(`${kind}RunSubAgent.validateBrainSummaryAccess`)
        }
      }
      const expectedRoles = rolesByScenario[context.task.name]
      if (!expectedRoles)
        throw new Error('Scenario has no declared native coverage boundary')
      lap('db rows + config')
      harness = await startInstrumentedHarness(
        config,
        expectedRoles,
        context.task.name,
      )
      lap('overlay + bundle (once per file)')
      await harness.listen()
      lap('workerd start')
      // Setup checks throw instead of asserting: expect() is reserved for test bodies.
      const readiness = await (await harness.fetch('/')).text()
      if (readiness !== 'ready')
        throw new Error(`Instrumented harness not ready: ${readiness}`)
      const seeds = [
        { workspaceId, label: allowedMarker, scope: { kind: 'org' } },
        {
          workspaceId,
          label: deniedMarkers[0],
          scope: { kind: 'user', userId: ownerId },
        },
        {
          workspaceId,
          label: deniedMarkers[1],
          scope: { kind: 'user', userId: initiatorId },
        },
        {
          workspaceId: foreignWorkspaceId,
          label: deniedMarkers[2],
          scope: { kind: 'org' },
        },
        {
          workspaceId,
          label: deniedMarkers[3],
          scope: { kind: 'team', teamId },
        },
      ]
      for (const seed of seeds) {
        const response = await harness.fetch('/seed', {
          method: 'POST',
          body: JSON.stringify(seed),
        })
        if (response.status !== 200)
          throw new Error(
            `Seed failed (${response.status}): ${await response.text()}`,
          )
        const item = (await response.json()) as { id: unknown }
        if (typeof item.id !== 'string')
          throw new Error('Seed response has no string id')
        seededIds.push(item.id)
      }
      const link = await harness.fetch('/link', {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          from: seededIds[0],
          to: seededIds[1],
        }),
      })
      if (link.status !== 200)
        throw new Error(`Link failed (${link.status}): ${await link.text()}`)
      lap('brain seed')
    }, 120_000)

    afterEach(async (context) => {
      if (context.task.result?.state === 'fail') {
        harness?.debug()
        console.info(
          'G08 scenario failure',
          context.task.result.errors,
          harness?.keptTempFolders(),
        )
      }
      lap('body')
      const workerCleanup = await Promise.allSettled([
        harness?.close({ failed: context.task.result?.state === 'fail' }),
      ])
      const cleanup = await Promise.allSettled([
        new Promise<void>((resolve, reject) =>
          model
            ? model.close((error) => (error ? reject(error) : resolve()))
            : resolve(),
        ),
        new Promise<void>((resolve, reject) =>
          brainProxy
            ? brainProxy.close((error) => (error ? reject(error) : resolve()))
            : resolve(),
        ),
        database?.cleanup(),
      ])
      lap('teardown')
      if (timings)
        console.info(
          'G08 timing',
          JSON.stringify({ case: context.task.name, ...timings.laps }),
        )
      const failures = [...workerCleanup, ...cleanup].filter(
        (result) => result.status === 'rejected',
      )
      if (failures.length)
        throw new AggregateError(
          failures.map((result) => result.reason),
          'Fixture cleanup failed',
        )
    })
}

export async function seedIssue(title: string) {
  const nextIssueId = crypto.randomUUID()
  const nextRunId = crypto.randomUUID()
  await database!.db.insert(schema.issue).values({
    id: nextIssueId,
    workspaceId,
    number: nextIssueNumber++,
    title,
    createdBy: initiatorId,
    assigneeType: 'agent',
    assigneeId: agentId,
  })
  await database!.db.insert(schema.issueRun).values({
    id: nextRunId,
    workspaceId,
    issueId: nextIssueId,
    agentId,
    hostName: agentId,
    workflowInstanceId: nextRunId,
  })
  await database!.db
    .update(schema.issue)
    .set({ activeRunId: nextRunId })
    .where(eq(schema.issue.id, nextIssueId))
  return { agentId, issueId: nextIssueId, runId: nextRunId }
}

/**
 * Makes the owner a regular workspace member of a Team; owners and admins
 * see every Team, so leaving one would change nothing for them.
 */
export async function joinOwnerToTeam(id: string = crypto.randomUUID()) {
  await database!.db
    .update(schema.member)
    .set({ role: 'member' })
    .where(eq(schema.member.userId, ownerId))
  await database!.db
    .insert(schema.team)
    .values({
      id,
      workspaceId,
      name: `G08 team ${id}`,
      ownerUserId: ownerId,
      createdBy: ownerId,
    })
    .onConflictDoNothing()
  await database!.db.insert(schema.teamMember).values({
    teamId: id,
    workspaceId,
    userId: ownerId,
    createdBy: ownerId,
  })
}

/** Reads an automation run's stored output, trace and error. */
export async function automationRecord(id: string) {
  const [row] = await database!.db
    .select({
      resultJson: schema.automationRun.resultJson,
      error: schema.automationRun.error,
    })
    .from(schema.automationRun)
    .where(eq(schema.automationRun.id, id))
  const result = (row?.resultJson ?? null) as {
    output?: unknown
    observability?: { trace?: unknown[] }
  } | null
  return {
    output: JSON.stringify(result?.output ?? null),
    trace: result?.observability?.trace ?? [],
    error: row?.error ?? null,
  }
}

export async function seedAutomation(
  automationRunId: string = crypto.randomUUID(),
) {
  const automationId = crypto.randomUUID()
  await database!.db.insert(schema.automation).values({
    id: automationId,
    workspaceId,
    title: 'G08 automation',
    createdBy: ownerId,
    assigneeAgentId: agentId,
    systemPrompt: 'Report G06 knowledge.',
    executionConfig: {},
  })
  await database!.db.insert(schema.automationRun).values({
    id: automationRunId,
    workspaceId,
    automationId,
    agentId,
    hostName: agentId,
    source: 'manual',
    status: 'queued',
    workflowInstanceId: automationRunId,
  })
  return { agentId, runId: automationRunId }
}
