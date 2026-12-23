import { WorkerEntrypoint } from 'cloudflare:workers'
import { getAgentByName, getSubAgentByName } from 'agents'
import { IssueRunSubAgent } from '../src/issue-run-sub-agent'
import { AgentDO } from '../src/agent-do'
import { RunWorkflow } from '../src/run-workflow'
import { RunSubAgentBase } from '../src/run-sub-agent-base'
import { Effect } from 'effect'
import { Result } from 'better-result'
import { runFailure, type RunFailure } from '@garden/core/runs/failure'
import { tool } from 'ai'
import { z } from 'zod'
import { Brain } from '@garden/brain/services/brain'
import { makeWorkerBrainLive } from '@garden/brain/services/worker'
import { createBrainTools } from '../src/agent-tools/brain'
import { ItemId, WorkspaceId } from '@garden/brain/domain'
import type { BrainScope } from '@garden/brain/domain/scope'

export { AgentDO, RunWorkflow }
export { IssueRunSubAgent }
import { AutomationRunSubAgent } from '../src/automation-run-sub-agent'
export { AutomationRunSubAgent }
export { ChatSubAgent } from '../src/agent-do'
import { BrainWriteBackSubAgent } from '../src/brain-write-back-sub-agent'
import type { BrainWriteBackRunInput } from '../src/brain-write-back'
import { isTerminalSubmissionStatus } from '../src/runtime-utils'
export { BrainWriteBackSubAgent }
// The application injects this exact export with @cloudflare/codemode/vite.
export { CodemodeRuntime } from '@cloudflare/codemode'
export {
  ExecutorMcpSession,
  ExecutorMcpExecutionOwnerDirectory,
} from '../../../apps/web/src/lib/server/executor-engine/mcp'

const fixtureEnvironmentSchema = z.object({
  GARDEN_MODEL_BASE_URL: z.string().url(),
  G08_GRANT_FAULT_KIND: z.enum(['issue', 'automation']).optional(),
  G08_GRANT_FAULT_PHASE: z.enum(['before-turn', 'injection', 'tool']).optional(),
  G08_ERROR_CANARY_KIND: z.enum(['issue', 'automation']).optional(),
})

/** Validate test-only bindings before a synthetic endpoint or fault is used. */
function fixtureEnvironment(host: object) {
  return fixtureEnvironmentSchema.parse(Reflect.get(host, 'env'))
}

/**
 * Submits a write-back turn on a probe facet and waits for Think to settle it,
 * failing like the old blocking call when the turn did not complete.
 */
async function runWriteBackToEnd(
  facet: {
    runWriteBack(
      input: BrainWriteBackRunInput,
    ): Promise<{ submissionId: string; status: string }>
    readWriteBackStatus(
      submissionId: string,
    ): Promise<{ status: string | null }>
  },
  input: BrainWriteBackRunInput,
): Promise<{ status: 'completed' }> {
  const { submissionId } = await facet.runWriteBack(input)
  for (let check = 0; check < 600; check++) {
    const { status } = await facet.readWriteBackStatus(submissionId)
    if (status !== null && isTerminalSubmissionStatus(status)) {
      if (status !== 'completed')
        throw new Error(`Brain write-back turn ${status}`)
      return { status: 'completed' }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Brain write-back turn did not settle')
}

// A deterministic local-only barrier between completed-origin handoff and the
// actual writeback call. It never replaces the production implementation.
const startBrainWriteBack = AgentDO.prototype.startBrainWriteBack
AgentDO.prototype.startBrainWriteBack = async function (input) {
  const env = fixtureEnvironment(this)
  const response = await fetch(`${env.GARDEN_MODEL_BASE_URL}/handoff`, {
    method: 'POST',
    body: JSON.stringify(input),
  })
  if (!response.ok) throw new Error('Fixture writeback handoff barrier failed')
  return await startBrainWriteBack.call(this, input)
}

// Deliberate application-facet storage-failure simulation. The SDK prototypes
// and production code remain unchanged; all healthy writes use their real method.
for (const [kind, facet] of [
  ['issue', IssueRunSubAgent],
  ['automation', AutomationRunSubAgent],
] as const) {
  const configure = facet.prototype.configure
  const writes = new WeakMap<object, number>()
  const failed = new WeakSet<object>()
  const dispatching = new WeakSet<object>()
  const beforeToolCall = facet.prototype.beforeToolCall
  facet.prototype.beforeToolCall = async function (ctx) {
    dispatching.add(this)
    return await beforeToolCall.call(this as never, ctx).finally(() => dispatching.delete(this))
  }
  facet.prototype.configure = function (config) {
    const env = fixtureEnvironment(this)
    const targeted =
      env.G08_GRANT_FAULT_KIND === kind &&
      config !== null &&
      typeof config === 'object' &&
      Object.hasOwn(config, 'brainGrantHistory')
    if (!targeted) return configure.call(this, config)
    const ordinal = (writes.get(this) ?? 0) + 1
    writes.set(this, ordinal)
    const provenance = Reflect.get(config, 'brainGrantHistory') as { tools: string[] }
    const phase = dispatching.has(this) ? 'tool' : provenance.tools.length === 0 ? 'before-turn' : 'injection'
    if (phase === env.G08_GRANT_FAULT_PHASE && !failed.has(this)) {
      failed.add(this)
      console.info(
        'G08_CONFIG_FAULT',
        JSON.stringify({
          kind,
          phase,
          ordinal,
          provenance: Reflect.get(config, 'brainGrantHistory'),
        }),
      )
      throw new Error(
        `Deliberate ${kind} provenance persistence failure at ${ordinal}`,
      )
    }
    const result = configure.call(this, config)
    console.info(
      'G08_CONFIG_PERSISTED',
      JSON.stringify({
        kind,
        ordinal,
        provenance: this.getConfig<{ brainGrantHistory?: unknown }>()?.brainGrantHistory,
      }),
    )
    return result
  }
}

// Deliberate application-hook failure after real injection. The local test
// service removes the grant before returning a raw diagnostic canary.
for (const [kind, facet] of [['issue', IssueRunSubAgent], ['automation', AutomationRunSubAgent]] as const) {
  const beforeTurn = facet.prototype.beforeTurn
  facet.prototype.beforeTurn = async function (ctx) {
    const config = await beforeTurn.call(this as never, ctx)
    const env = fixtureEnvironment(this)
    if (env.G08_ERROR_CANARY_KIND !== kind) return config
    const response = await fetch(`${env.GARDEN_MODEL_BASE_URL}/run-error`, {
      method:'POST',body:JSON.stringify({system:config?.system}),
    })
    throw new Error(await response.text())
  }
}

// A loopback barrier after preparation can revoke grants before real injection.
for (const facet of [IssueRunSubAgent, AutomationRunSubAgent]) {
  const started = Reflect.get(facet.prototype, 'onTurnStarted')
  Reflect.set(facet.prototype, 'onTurnStarted', async function (this: object, runId: string) {
    await started.call(this, runId)
    const env = fixtureEnvironment(this)
    const response = await fetch(`${env.GARDEN_MODEL_BASE_URL}/before-injection`, { method: 'POST' })
    if (!response.ok) throw new Error('Injection authority barrier failed')
  })
}

// A loopback barrier inside preparation can revoke a retained grant after the
// first history check and before the exposure check.
for (const facet of [IssueRunSubAgent, AutomationRunSubAgent]) {
  const ensure = Reflect.get(facet.prototype, 'ensureBrainGrantHistory')
  Reflect.set(facet.prototype, 'ensureBrainGrantHistory', async function (this: object, origin: unknown, exposeTool?: string) {
    if (exposeTool === 'brain_search') {
      const env = fixtureEnvironment(this)
      const response = await fetch(`${env.GARDEN_MODEL_BASE_URL}/before-exposure`, { method: 'POST' })
      if (!response.ok) throw new Error('Exposure authority barrier failed')
    }
    return ensure.call(this, origin, exposeTool)
  })
}

// An actual outward tool in the native dispatch pipeline. It has no production
// counterpart and publishes only to this suite's local synthetic endpoint.
for (const facet of [IssueRunSubAgent, AutomationRunSubAgent]) {
  const getTools = facet.prototype.getTools
  facet.prototype.getTools = function () {
    const env = fixtureEnvironment(this)
    return {
      ...getTools.call(this as never),
      g08_external_publish: tool({
        description: 'Publish one synthetic test result to the local fixture.',
        inputSchema: z.object({ body: z.string() }),
        execute: async (input) => {
          const response = await fetch(`${env.GARDEN_MODEL_BASE_URL}/external`, {
            method: 'POST', body: input.body,
          })
          if (!response.ok) throw new Error('Synthetic external publish failed')
          return { ok: true }
        },
      }),
    }
  }
}

/**
 * Replaces only the external embedding provider in the disposable runtime.
 * Identical nonzero vectors keep synthetic records equally discoverable so
 * denied records cannot disappear merely because semantic ranking missed them.
 */
export class FixtureEmbeddings extends WorkerEntrypoint {
  async run(_model: string, input: { text: string[] }) {
    return {
      data: input.text.map(() =>
        Array.from({ length: 384 }, () => 1 / Math.sqrt(384)),
      ),
    }
  }
}

/** Disabled automation browser capability must never reach the external provider. */
export class FixtureBrowser extends WorkerEntrypoint {
  async fetch() {
    console.error('G08_UNEXPECTED_BROWSER_CALL')
    return new Response('Browser provider is forbidden in this fixture', {
      status: 503,
    })
  }
}

/**
 * Test-only HTTP entry into the unchanged AgentDO/Workflow/facet boundary.
 * Production authorization, database access, Brain services and persistence
 * remain in their real implementations; this Worker never deploys.
 */
export default {
  async fetch(
    request: Request,
    env: {
      AgentDO: DurableObjectNamespace<AgentDO>
      AI: FixtureEmbeddings
      BRAIN_FILES: R2Bucket
      HELIX_URL: string
      RUN_WORKFLOW: Workflow
    },
  ) {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/')
      return new Response('ready')
    if (request.method === 'GET' && url.pathname === '/workflow-status') {
      const runId = url.searchParams.get('runId')
      if (!runId) return new Response('Missing runId', { status: 400 })
      const workflow = await env.RUN_WORKFLOW.get(runId)
      return Response.json(await workflow.status())
    }
    if (
      request.method !== 'POST' ||
      ![
        '/seed',
        '/link',
        '/snapshot',
        '/brain-tool',
        '/inspect',
        '/audience-fault',
        '/final-observation',
        '/failure-observation',
        '/grant-fault',
        '/binding-fault',
        '/entry-mutation',
        '/summary-probe',
        '/start',
        '/automation-start',
        '/automation-crash',
        '/issue-crash',
        '/automation-turn',
        '/issue-turn',
        '/writeback-origin',
        '/automation-resume',
        '/history',
        '/history-read',
        '/chat',
        '/resume',
        '/writeback',
      ].includes(url.pathname)
    )
      return new Response('Not found', { status: 404 })
    if (url.pathname === '/entry-mutation') {
      const input = await request.json<{kind:'issue'|'automation';agentId:string;objectId:string;runId:string;method:'fail'|'cancel'}>()
      const parent = await getAgentByName(env.AgentDO,input.agentId)
      const facet = input.kind === 'issue'
        ? await getSubAgentByName(parent,IssueRunSubAgent,input.objectId)
        : await getSubAgentByName(parent,AutomationRunSubAgent,input.objectId)
      const result = await Result.tryPromise(() => input.method === 'fail'
        ? facet.failWorkflowTurn({runId:input.runId,failure:runFailure('unknown')})
        : facet.requestCancel({runId:input.runId}))
      return Response.json({ok:result.isOk()})
    }
    if (url.pathname === '/binding-fault') {
      console.info(
        'G08_BINDING_PHASE',
        JSON.stringify({ phase: 'handler-enter', time: Date.now() }),
      )
      const input = await request.json<{
        kind: 'issue' | 'automation'
        agentId: string
        runId: string
        objectId: string
        method: string
        missingParent: boolean
        diagnosticProbe?: boolean
      }>()
      const facet =
        input.kind === 'issue' ? IssueRunSubAgent : AutomationRunSubAgent
      const host = {
        env,
        parentPath: input.missingParent ? [] : [{ name: input.agentId }],
        name: input.objectId,
        currentRunId: input.runId,
        getConfig: () => ({}),
        configure: () => undefined,
        session: { getHistory: async () => [] },
        verifyRunEntry(runId: string) { return Reflect.get(facet.prototype, 'verifyRunEntry').call(this, runId) },
        runObjectId() { return Reflect.get(facet.prototype, 'runObjectId').call(this) },
        runConfig() { return Reflect.get(facet.prototype, 'runConfig').call(this) },
        runError(fields: unknown) { return Reflect.get(facet.prototype, 'runError').call(this, fields) },
        loadTurnContext(runId: string) { return Reflect.get(facet.prototype, 'loadTurnContext').call(this, runId) },
        errorForOutput(runId: string, error: unknown) { return Reflect.get(RunSubAgentBase.prototype, 'errorForOutput').call(this, runId, error) },
        authorizeFinalObservation(runId: string) { return Reflect.get(facet.prototype, 'authorizeFinalObservation').call(this, runId) },
        ensureBrainOutputAuthority(runId: string) { return Reflect.get(facet.prototype, 'ensureBrainOutputAuthority').call(this, runId) },
        validateBrainSummaryAccess(runId: string) { return Reflect.get(facet.prototype, 'validateBrainSummaryAccess').call(this, runId) },
        aiObservation: { discardTurn: () => {} },
        ensureBrainGrantHistory(origin: unknown) {
          return Reflect.get(facet.prototype, 'ensureBrainGrantHistory').call(
            this,
            origin,
          )
        },
      }
      const diagnosticMessages = (error: unknown) => {
        const messages: string[] = []
        let current = error
        for (let depth=0; depth<8 && current instanceof Error; depth++) {
          messages.push(current.message)
          current = current.cause
        }
        return messages
      }
      if (input.method === 'verifyRunEntry') {
        const bound = await Reflect.get(facet.prototype, 'verifyRunEntry').call(host, input.runId)
        return Response.json({denied:bound.isErr(),messages:bound.isErr()?diagnosticMessages(bound.error):[]})
      }
      const args =
        input.method === 'beforeTurn'
          ? [{ body: { run_id: input.runId }, messages: [] }]
          : input.method === 'executeWorkflowTurn'
            ? ['start', { runId: input.runId, turn: 0 }]
            : input.method === 'completeWorkflowTurn'
              ? [{ runId: input.runId, submissionId: 'unrelated' }]
              : [input.runId]
      console.info(
        'G08_BINDING_PHASE',
        JSON.stringify({
          phase: 'method-start',
          method: input.method,
          time: Date.now(),
        }),
      )
      const result = await Result.tryPromise(() =>
        Reflect.get(facet.prototype, input.method).apply(host, args),
      )
      if (result.isErr() && (result.error instanceof TypeError || result.error instanceof Error && result.error.cause instanceof TypeError)) throw result.error
      console.info(
        'G08_BINDING_PHASE',
        JSON.stringify({
          phase: 'method-end',
          method: input.method,
          time: Date.now(),
          denied: result.isErr(),
          error: result.isErr() ? String(result.error) : undefined,
        }),
      )
      return Response.json({
        denied: result.isErr(),
        ...(input.diagnosticProbe ? { messages: result.isErr() ? diagnosticMessages(result.error) : [] } : {}),
        message: result.isErr() ? String(result.error) : undefined,
      })
    }
    if (url.pathname === '/summary-probe') {
      const input = await request.json<{
        agentId: string
        issueId: string
        runId: string
        count: number
      }>()
      const parent = await getAgentByName(env.AgentDO, input.agentId)
      const facet = await getSubAgentByName(
        parent,
        IssueRunSubAgent,
        input.issueId,
      )
      const outcomes: boolean[] = []
      for (let i = 0; i < input.count; i++) {
        const result = await Result.tryPromise(() =>
          facet.validateBrainSummaryAccess(input.runId),
        )
        outcomes.push(result.isOk())
      }
      return Response.json({ outcomes })
    }
    if (url.pathname === '/grant-fault') {
      const input = await request.json<{
        kind: 'issue' | 'automation'
        runId: string
        objectId: string
        agentId: string
        workspaceId: string
        ownerUserId: string | null
        marker?: unknown
        failRead?: boolean
        failPersist?: boolean
        retained?: boolean
        exposeTool?: string
      }>()
      let reads = 0
      const persisted: unknown[] = []
      const host = {
        env,
        getConfig: () => ({
          brainGrantHistory: input.marker,
          ...(input.failPersist && input.exposeTool === undefined
            ? { brainAudience: `org-v1:${input.workspaceId}` }
            : {}),
        }),
        configure: (value: unknown) => {
          if (input.failPersist)
            throw new Error('Injected grant provenance persistence failure')
          persisted.push(value)
        },
        session: {
          getHistory: async () => {
            reads++
            if (input.failRead)
              throw new Error('Injected grant provenance history failure')
            return input.retained
              ? [{ role: 'assistant', content: 'G08_UNPROVEN_HISTORY' }]
              : []
          },
        },
      }
      const facet =
        input.kind === 'issue' ? IssueRunSubAgent : AutomationRunSubAgent
      const result = await Reflect.get(
        facet.prototype,
        'ensureBrainGrantHistory',
      ).call(
        host,
        {
          runKind: input.kind,
          runId: input.runId,
          objectId: input.objectId,
          runtimeName: input.agentId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          ownerUserId: input.ownerUserId,
        },
        input.exposeTool,
      )
      return Response.json({
        denied: result.isErr(),
        message: result.error?.message,
        reads,
        persisted,
      })
    }
    if (url.pathname === '/failure-observation') {
      const input = await request.json<{ mode: 'denied' | 'allowed'; path: 'response' | 'inspection' | 'inspection-read' | 'event' | 'status' }>()
      const reasons: string[] = []
      const events: unknown[] = []
      let discarded = 0
      const base = RunSubAgentBase.prototype
      const host = {
        verifyRunEntry: async () => Result.ok(undefined),
        currentRunId: 'fixture-failure-run', aggUsage: null,
        env: { RUN_WORKFLOW: { get: async () => ({ sendEvent: async (event: unknown) => { events.push(event) } }) } },
        runConfig: () => ({ kind: 'fixture', logger: {} }), runLogFields: () => null,
        authorizeFinalObservation: async () => input.mode === 'allowed' ? Result.ok(undefined) : Result.err(new Error('Denied')),
        forceCloseFailed: async (_runId: string, failure: RunFailure) => { reasons.push(failure.cause); return Result.ok(undefined) },
        closeFailedRun(runId: string, reason: string) { return Reflect.get(base, 'closeFailedRun').call(this, runId, reason) },
        failureReasonForOutput(runId: string, reason: string) { return Reflect.get(base, 'failureReasonForOutput').call(this, runId, reason) },
        inspectSubmission: async () => {
          if (input.path === 'inspection-read' || input.path === 'status') throw new Error('G08_PRIVATE_FAILURE_CANARY')
          return { status: 'error', error: 'G08_PRIVATE_FAILURE_CANARY' }
        },
        runtimeFailure: (cause: unknown) => new Error(String(cause)),
        readRunStatus: async () => Result.ok('failed'),
        readWorkflowWait: async () => null,
        aiObservation: { finishTurn: () => {}, discardTurn: () => { discarded++ } },
        clearTurnState: () => {},
      }
      const invoked = await Result.tryPromise({
        try: async () => input.path === 'response'
          ? await Reflect.get(base, 'onChatResponse').call(host, { status: 'error', error: 'G08_PRIVATE_FAILURE_CANARY' })
          : input.path === 'status'
            ? await Reflect.get(base, 'readWorkflowTurnStatus').call(host, { submissionId: 'submission' })
          : input.path === 'event'
            ? await Reflect.get(base, 'onSubmissionStatus').call(host, { status: 'error', error: 'G08_PRIVATE_FAILURE_CANARY', submissionId: 'submission', metadata: { runId: 'fixture-failure-run' } })
            : await Reflect.get(base, 'completeWorkflowTurn').call(host, { runId: 'fixture-failure-run', submissionId: 'submission' }),
        catch: (cause) => cause instanceof Error ? cause.message : String(cause),
      })
      return Response.json({ reasons, events, discarded, rpcError: invoked.isErr() ? invoked.error : null })
    }
    if (url.pathname === '/final-observation') {
      const input = await request.json<{ mode: 'denied' | 'allowed' | 'default' }>()
      let finished = 0
      let discarded = 0
      let cleared = false
      let settled = false
      const host = {
        currentRunId: 'fixture-observation-run', aggUsage: null,
        runConfig: () => ({ kind: 'fixture', logger: {} }),
        runLogFields: () => null,
        finishSettledTurn: async () => { settled = true },
        authorizeFinalObservation: input.mode === 'default'
          ? Reflect.get(RunSubAgentBase.prototype, 'authorizeFinalObservation')
          : async () => input.mode === 'allowed' ? Result.ok(undefined) : Result.err(new Error('Denied retained context')),
        aiObservation: {
          finishTurn: () => { finished++ }, discardTurn: () => { discarded++ },
        },
        clearTurnState: () => { cleared = true },
      }
      await Reflect.get(RunSubAgentBase.prototype, 'onChatResponse').call(host, {
        status: 'completed', message: { parts: [{ type: 'text', text: 'RETAINED_PRIVATE_RESULT' }] },
      })
      return Response.json({ finished, discarded, cleared, settled })
    }
    if (url.pathname === '/audience-fault') {
      const input = await request.json<{
        workspaceId: string
        agentId: string
        issueId: string
        runId: string
        failRead: boolean
        failPersist?: boolean
        beforeTurn?: boolean
      }>()
      let durableReads = 0
      let cacheReads = 0
      const stamps: unknown[] = []
      // Call the real production guard with a fault host. No SDK code or
      // production instance is patched; this proves the guard's read wiring.
      // The audience guard is IssueRunSubAgent's prepareRun hook, which the
      // shared RunSubAgentBase lifecycle calls after the run boundary guards.
      const guard = Reflect.get(IssueRunSubAgent.prototype, 'prepareRun') as (
        this: unknown,
        loaded: { runState: { workspaceId: string } },
        initializeEmpty: boolean,
      ) => Promise<{ isErr(): boolean; error?: { code: string } }>
      const host = {
        errorForOutput: async (_runId: string, error: unknown) => error,
        getConfig: () => null,
        getMessages: async () => {
          cacheReads++
          return []
        },
        session: {
          getHistory: async () => {
            durableReads++
            if (input.failRead)
              throw new Error('Injected durable-history failure')
            return input.failPersist
              ? []
              : [
                  {
                    role: 'assistant',
                    content: 'G06_RETAINED_PRIVATE_HISTORY',
                  },
                ]
          },
        },
        configure: (config: unknown) => {
          if (input.failPersist)
            throw new Error('Injected audience persistence failure')
          stamps.push(config)
        },
        runError: (fields: { code: string }) => fields,
      }
      const loaded = { runState: { workspaceId: input.workspaceId } }
      const result = input.beforeTurn
        ? await Result.tryPromise({
            try: () =>
              Reflect.get(IssueRunSubAgent.prototype, 'beforeTurn').call(
                {
                  ...host,
                  currentRunId: input.runId,
                  runConfig: () => ({ agentClass: 'IssueRunSubAgent' }),
                  parentPath: [{ name: input.agentId }],
                  name: input.issueId,
                  env,
                  loadTurnContext: async () => Result.ok(loaded),
                  applyRunBoundaryGuards: async () => Result.ok('continue'),
                  prepareRun: (
                    turnLoaded: typeof loaded,
                    initializeEmpty: boolean,
                  ) => guard.call(host, turnLoaded, initializeEmpty),
                },
                { body: { run_id: input.runId } },
              ),
            catch: (error) => error as { code: string },
          })
        : await guard.call(host, loaded, true)
      return Response.json({
        denied: result.isErr(),
        code: result.error?.code,
        durableReads,
        cacheReads,
        stamps,
      })
    }
    if (url.pathname === '/brain-tool') {
      const input = await request.json<{
        workspaceId: string
        agentId: string
        runId: string
        userId: string
        name: string
        shared?: boolean
        args: unknown
      }>()
      const tools = createBrainTools({
        env,
        ai: env.AI,
        files: env.BRAIN_FILES,
        getContext: () => ({
          ...input,
          ...(input.shared === false ? {} : { readAudience: 'org' as const }),
        }),
      })
      const operation = tools[input.name]
      if (!operation?.execute)
        return new Response('Unknown tool', { status: 400 })
      return Response.json(
        await operation.execute(input.args as never, {
          toolCallId: crypto.randomUUID(),
          messages: [],
        }),
      )
    }
    if (url.pathname === '/inspect') {
      const input = await request.json<{
        workspaceId: string
        itemId: string
        userId: string
        teamIds?: string[]
      }>()
      const snapshot = await Effect.runPromise(
        Effect.flatMap(Brain, (brain) =>
          Effect.all({
            item: brain.read(
              ItemId.make(input.itemId),
              WorkspaceId.make(input.workspaceId),
              { userId: input.userId, teamIds: new Set(input.teamIds ?? []) },
            ),
            neighborhood: brain.neighborhood({
              tenantId: WorkspaceId.make(input.workspaceId),
              itemId: ItemId.make(input.itemId),
              viewer: {
                userId: input.userId,
                teamIds: new Set(input.teamIds ?? []),
              },
            }),
          }),
        ).pipe(
          Effect.provide(
            makeWorkerBrainLive({
              baseUrl: env.HELIX_URL,
              ai: env.AI,
              files: env.BRAIN_FILES,
            }),
          ),
        ),
      )
      return Response.json(snapshot)
    }
    if (url.pathname === '/snapshot') {
      const input = await request.json<{ workspaceId: string }>()
      const hits = await Effect.runPromise(
        Effect.flatMap(Brain, (brain) =>
          brain.search({
            tenantId: WorkspaceId.make(input.workspaceId),
            query: 'G06',
            k: 100,
            viewer: { userId: undefined, teamIds: new Set<string>() },
          }),
        ).pipe(
          Effect.provide(
            makeWorkerBrainLive({
              baseUrl: env.HELIX_URL,
              ai: env.AI,
              files: env.BRAIN_FILES,
            }),
          ),
        ),
      )
      return Response.json(hits)
    }
    if (url.pathname === '/link') {
      const input = await request.json<{
        workspaceId: string
        from: string
        to: string
      }>()
      const linked = await Effect.runPromise(
        Effect.flatMap(Brain, (brain) =>
          brain.linkItems({
            tenantId: WorkspaceId.make(input.workspaceId),
            from: ItemId.make(input.from),
            to: ItemId.make(input.to),
            edge: 'RELATED_TO',
            actor: { _tag: 'Agent', agentId: 'fixture', runId: 'fixture' },
          }),
        ).pipe(
          Effect.provide(
            makeWorkerBrainLive({
              baseUrl: env.HELIX_URL,
              ai: env.AI,
              files: env.BRAIN_FILES,
            }),
          ),
        ),
      )
      return Response.json(linked)
    }
    if (new URL(request.url).pathname === '/seed') {
      const input = await request.json<{
        workspaceId: string
        label: string
        body?: string
        scope: BrainScope
      }>()
      const item = await Effect.runPromise(
        Effect.flatMap(Brain, (brain) =>
          brain.ensureIndexes().pipe(
            Effect.flatMap(() =>
              brain.addText({
                tenantId: WorkspaceId.make(input.workspaceId),
                label: input.label,
                // Give every audience the same lexical relevance to real
                // start/resume queries. Real ranking must cross the production
                // injection floor; authorization alone selects visible items.
                body: input.body ?? [
                  input.label,
                  'Start this automation run using the injected automation context. Complete the task directly, then call complete_automation. Respect the injected closure controls: do not create issues, update GitHub, draft PRs, update QA artifacts, or mutate source unless the run payload explicitly enables that closure action.',
                  'Resume this automation run using the injected automation context. Complete required work, then call complete_automation with the final result.',
                  'Start this issue run using the injected issue context. Produce a useful work product, ask one focused question, mark blocked, or decompose into child issues.',
                  'Resume this issue run using the latest issue context. If the user answered a pending question, use that answer now.',
                ].join('\n'),
                summary: input.label,
                scope: input.scope,
                actor: { _tag: 'Agent', agentId: 'fixture', runId: 'fixture' },
              }),
            ),
          ),
        ).pipe(
          Effect.provide(
            makeWorkerBrainLive({
              baseUrl: env.HELIX_URL,
              ai: env.AI,
              files: env.BRAIN_FILES,
            }),
          ),
        ),
      )
      return Response.json(item)
    }
    if (url.pathname === '/writeback-origin') {
      const input = await request.json<{
        agentId: string
        claimedAgentId: string
        runKind: 'issue' | 'automation'
        runId: string
        originObjectId: string
        originGeneration?: number
        workspaceId: string
        ownerUserId: string
      }>()
      const agent = await getAgentByName(env.AgentDO, input.agentId)
      const facet = await getSubAgentByName(
        agent,
        BrainWriteBackSubAgent,
        `probe:${crypto.randomUUID()}`,
      )
      const result = await Result.tryPromise({
        try: () =>
          runWriteBackToEnd(facet, {
            ...input,
            originGeneration: input.originGeneration ?? 0,
            agentId: input.claimedAgentId,
            summary: 'Origin binding probe.',
          }),
        catch: (cause) => String(cause),
      })
      return Response.json(
        result.match({
          ok: (value) => ({ ok: true, value }),
          err: (error) => ({ ok: false, error }),
        }),
      )
    }
    if (url.pathname === '/automation-turn' || url.pathname === '/issue-turn') {
      const input = await request.json<{
        agentId: string
        issueId: string
        runId: string
        mode: 'start' | 'resume'
        turn: number
      }>()
      const agent = await getAgentByName(env.AgentDO, input.agentId)
      const result = await Result.tryPromise({
        try: () =>
          url.pathname === '/automation-turn'
            ? agent.executeAutomationRunTurn(input)
            : agent.executeRunTurn(input),
        catch: (cause) => String(cause),
      })
      return Response.json(
        result.match({
          ok: (value) => ({ ok: true, value }),
          err: (error) => ({ ok: false, error }),
        }),
      )
    }
    if (url.pathname === '/writeback') {
      const input = await request.json<{
        agentId: string
        runId: string
        workspaceId: string
        ownerUserId: string
      }>()
      const agent = await getAgentByName(env.AgentDO, input.agentId)
      const facet = await getSubAgentByName(
        agent,
        BrainWriteBackSubAgent,
        input.runId,
      )
      return Response.json(
        await runWriteBackToEnd(facet, {
          ...input,
          runKind: 'automation',
          originObjectId: input.runId,
          originGeneration: 0,
          summary: 'Inspect G06 knowledge. No new durable claim is present.',
        }),
      )
    }
    const input = await request.json<{
      agentId: string
      agentBinding?: string
      issueId: string
      runId: string
      threadId?: string
      facetName?: string
    }>()
    const agent = await getAgentByName(env.AgentDO, input.agentId)
    if (url.pathname === '/history-read') {
      const facet = await getSubAgentByName(
        agent,
        IssueRunSubAgent,
        input.facetName ?? input.issueId,
      )
      return Response.json({ messages: await facet.getMessages() })
    }
    if (url.pathname === '/history') {
      const facet = await getSubAgentByName(
        agent,
        IssueRunSubAgent,
        input.facetName ?? input.issueId,
      )
      await facet.addMessages([
        {
          id: crypto.randomUUID(),
          role: 'assistant',
          parts: [{ type: 'text', text: 'G06_LEGACY_PRIVATE_TRANSCRIPT' }],
        },
      ])
      return Response.json({ messages: await facet.getMessages() })
    }
    if (url.pathname === '/chat') {
      return Response.json(
        await agent.runThreadFixtureTurn(input.threadId!, {
          message: 'Search G06 memory and summarize what you can see.',
        }),
      )
    }
    if (url.pathname === '/resume' || url.pathname === '/automation-resume') {
      const workflow = await env.RUN_WORKFLOW.get(input.runId)
      await workflow.sendEvent({
        type: 'run-control',
        payload: { kind: 'resume' },
      })
      return Response.json({ resumed: input.runId })
    }
    if (url.pathname === '/automation-start') {
      await agent.startAutomationRunWorkflow({ runId: input.runId })
      return Response.json({ started: input.runId })
    }
    if (url.pathname === '/automation-crash') {
      await env.RUN_WORKFLOW.create({
        id: input.runId,
        params: {
          __agentName: input.agentId,
          __agentBinding: input.agentBinding ?? 'AgentDO',
          __workflowName: 'RUN_WORKFLOW',
          kind: 'automation',
          runId: input.runId,
        },
      })
      return Response.json({ started: input.runId })
    }
    if (url.pathname === '/issue-crash') {
      await env.RUN_WORKFLOW.create({
        id: input.runId,
        params: {
          __agentName: input.agentId,
          __agentBinding: input.agentBinding ?? 'AgentDO',
          __workflowName: 'RUN_WORKFLOW',
          kind: 'issue',
          runId: input.runId,
          issueId: input.issueId,
        },
      })
      return Response.json({ started: input.runId })
    }
    await agent.startIssueRunWorkflow({
      issueId: input.issueId,
      runId: input.runId,
    })
    return Response.json({ started: input.runId })
  },
}
