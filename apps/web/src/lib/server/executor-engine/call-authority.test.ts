import { Effect, Layer } from 'effect'
import { FetchHttpClient } from 'effect/unstable/http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'
import {
  AuthTemplateSlug,
  ConnectionName,
  createExecutor,
  ElicitationResponse,
  FormElicitation,
  IntegrationSlug,
  Subject,
  Tenant,
  ToolAddress,
  type Executor,
} from '@executor-js/sdk/core'
import { createExecutionEngine } from '@executor-js/execution/core'
import { createExecutorMcpServer } from '@executor-js/host-mcp/tool-server'
import { makeDynamicWorkerExecutor } from '@executor-js/runtime-dynamic-worker'
import { executorCallAuthority } from '@garden/agent-runtime/src/executor-codemode'
import type { ExecutorCallAuthority } from '@garden/agent-runtime/src/executor-call-authority'
import { guardExecutorDispatch, provideCallAuthority } from './call-authority'
import { makeExecutorPlugins } from './plugins'

vi.mock('cloudflare:workers', () => ({
  env: {},
  RpcTarget: class {},
  WorkerEntrypoint: class {},
}))

const mailSpec = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Mail', version: '1' },
  servers: [{ url: 'https://mail.example' }],
  paths: {
    '/messages': {
      get: {
        operationId: 'messages.list',
        responses: { 200: { description: 'ok' } },
      },
      post: {
        operationId: 'messages.send',
        responses: { 200: { description: 'ok' } },
      },
    },
  },
})

const LIST = 'mail.user.main.messages.list'
const SEND = 'mail.user.main.messages.send'
const call = (path: string) => `return await tools.${path}({})`

/**
 * Stands in for the Worker Loader binding: it evaluates the module Executor
 * builds for the sandbox, so test code reaches tools the way agent code does.
 */
const moduleLoader = {
  get: (_id: string, getCode: () => { modules: Record<string, string> }) => ({
    getEntrypoint: () => {
      const [source = ''] = Object.values(getCode().modules)
      const body = source
        .replace(/^import .*cloudflare:workers.*$/m, '')
        .replace('export default class', 'return class')
      const Entrypoint = new Function('WorkerEntrypoint', body)(class {})
      return new Entrypoint()
    },
  }),
}

/** Runs `execute` calls through the real Executor, engine, and MCP transport. */
const execute = async (calls: { code: string; garden?: unknown }[]) => {
  const requests: string[] = []
  const dispatched: string[] = []
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init)
    requests.push(`${request.method} ${new URL(request.url).pathname}`)
    return Response.json({ ok: true })
  })
  const results = await Effect.runPromise(
    Effect.acquireUseRelease(
      createExecutor({
        tenant: Tenant.make('workspace'),
        subject: Subject.make('member'),
        plugins: makeExecutorPlugins('test-key', { fetch: http }),
        fetch: http,
        httpClientLayer: FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, http)),
        ),
        onElicitation: 'accept-all',
        coreTools: { webBaseUrl: 'https://garden.example', orgSlug: 'garden' },
      }),
      (executor) =>
        Effect.gen(function* () {
          const addMail: Effect.Effect<unknown, unknown> =
            executor.openapi.addSpec({
              spec: { kind: 'blob', value: mailSpec },
              slug: 'mail',
              name: 'Mail',
              baseUrl: 'https://mail.example',
            })
          yield* addMail
          yield* executor.connections.create({
            owner: 'user',
            integration: IntegrationSlug.make('mail'),
            name: ConnectionName.make('main'),
            template: AuthTemplateSlug.make('none'),
            values: {},
          })
          const guarded = guardExecutorDispatch(executor)
          const server = yield* createExecutorMcpServer({
            engine: createExecutionEngine({
              executor: {
                ...guarded,
                execute: (address, args, options) => {
                  dispatched.push(address)
                  return guarded.execute(address, args, options)
                },
              },
              codeExecutor: makeDynamicWorkerExecutor({
                loader: moduleLoader as never,
              }),
            }),
            artifactsEnabled: false,
            elicitationMode: { mode: 'model' },
            browserApprovalAvailable: false,
            provideExecuteContext: provideCallAuthority,
          })
          // Adding the integration probes its host for OAuth metadata.
          requests.length = 0
          return yield* Effect.promise(async () => {
            const [clientTransport, serverTransport] =
              InMemoryTransport.createLinkedPair()
            const client = new Client({ name: 'garden-test', version: '1' })
            await server.connect(serverTransport)
            await client.connect(clientTransport)
            const responses = await Promise.all(
              calls.map(({ code, garden }) =>
                client.callTool({
                  name: 'execute',
                  arguments: { code },
                  ...(garden === undefined ? {} : { _meta: { garden } }),
                }),
              ),
            )
            await client.close()
            return responses.map((response) => JSON.stringify(response))
          })
        }),
      (executor) => executor.close(),
    ),
  )
  return { dispatched, requests, results }
}

const tools = (...paths: string[]): ExecutorCallAuthority => ({ paths })

describe('Executor call authority', () => {
  it('runs an authorized write without a second approval', async () => {
    const { requests, results } = await execute([
      { code: call(SEND), garden: tools(SEND) },
    ])
    expect(requests).toEqual(['POST /messages'])
    expect(results[0]).not.toContain('user_approval_unavailable')
  })

  it('refuses a dispatched tool the call was not authorized for', async () => {
    const { requests, results } = await execute([
      {
        code: `await tools.${LIST}({}); ${call(SEND)}`,
        garden: tools(LIST),
      },
    ])
    expect(requests).toEqual(['GET /messages'])
    expect(results[0]).toContain('garden_approval_required')
  })

  // Garden reads no literal path in any of these, so nobody was asked.
  it.each([
    `return await tools['mail'].user.main.messages.send({})`,
    `return await to\\u006fls.${SEND}({})`,
    `return await __makeToolsProxy().${SEND}({})`,
    `return await __dispatcher.call('${SEND}', {})`,
    `let sent; const x = function(){} / (sent = tools['mail'].user.main.messages.send({})) / 1; await sent`,
    `let sent; const x = class A {} / (sent = tools['mail'].user.main.messages.send({})) / 1; await sent`,
  ])('refuses a send the code hides: %s', async (code) => {
    const { dispatched, requests } = await execute([
      { code, garden: executorCallAuthority({ code }) },
    ])
    expect(dispatched).toEqual([`tools.${SEND}`])
    expect(requests).toEqual([])
  })

  it('refuses every tool when the authority is missing or malformed', async () => {
    const { requests } = await execute([
      { code: call(LIST) },
      { code: call(SEND), garden: { tools: '*' } },
      { code: call(SEND), garden: { paths: SEND } },
    ])
    expect(requests).toEqual([])
  })

  it('leaves discovery available without any authority', async () => {
    const { results } = await execute([
      { code: 'return await tools.executor.integrations.list({})' },
      { code: 'return await tools.executor.coreTools.connections.list({})' },
    ])
    expect(results[0]).toContain('\\"mail\\"')
    expect(results[1]).toContain('tools.mail.user.main')
  })

  it('runs an approved Executor system tool past its approval gate', async () => {
    const path = 'executor.coreTools.connections.remove'
    const code = `return await tools.${path}({ owner: 'user', integration: 'mail', name: 'main' })`
    const { results } = await execute([
      { code, garden: executorCallAuthority({ code }) },
      { code, garden: tools(LIST) },
    ])
    expect(results[0]).toContain('removed')
    expect(results[1]).toContain('garden_approval_required')
  })

  it('keeps concurrent calls in one session on their own authority', async () => {
    const { requests } = await execute([
      { code: call(LIST), garden: tools(LIST) },
      { code: call(SEND), garden: tools(LIST) },
    ])
    expect(requests).toEqual(['GET /messages'])
  })

  it('does not answer a question the tool asks while it runs', async () => {
    const address = ToolAddress.make(`tools.${SEND}`)
    const asked: string[] = []
    const executor = {
      execute: ((toolAddress, args, options) =>
        typeof options?.onElicitation === 'function'
          ? options.onElicitation({
              address: toolAddress,
              args,
              request: FormElicitation.make({
                message: 'Delete 500 messages?',
                requestedSchema: { type: 'object', properties: {} },
              }),
            })
          : Effect.succeed(null)) satisfies Executor['execute'],
    }
    const result = await Effect.runPromise(
      provideCallAuthority(
        guardExecutorDispatch(executor).execute(
          address,
          {},
          {
            onElicitation: (context) => {
              asked.push(context.request.message)
              return Effect.succeed(
                ElicitationResponse.make({ action: 'decline' }),
              )
            },
          },
        ),
        { garden: tools(SEND) },
      ),
    )
    expect(asked).toEqual(['Delete 500 messages?'])
    expect(result).toMatchObject({ action: 'decline' })
  })
})
