import { DateTime, Effect } from 'effect'
import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'
import { ItemId, Kind, WorkspaceId } from '@garden/brain/domain'
import { CORE_RELATIONSHIP_NAMES } from '@garden/brain/domain/relationships'
import {
  brainToolViewer,
  createBrainTools,
  type BrainToolOperations,
} from './brain'

const execute = async (
  tool: { execute?: (input: never, options: never) => unknown } | undefined,
  input: unknown,
) =>
  (await tool?.execute?.(
    input as never,
    {
      toolCallId: 'call-1',
      messages: [],
    } as never,
  )) as Record<string, unknown>

describe('brainToolViewer', () => {
  it('reads with the run user and Teams', () => {
    const viewer = brainToolViewer({
      workspaceId: 'workspace-1',
      agentId: 'agent-1',
      runId: 'run-1',
      userId: 'user-1',
      teamIds: ['team-1', 'team-2'],
    })

    expect(viewer.userId).toBe('user-1')
    expect([...viewer.teamIds]).toEqual(['team-1', 'team-2'])
  })

  it('drops the user and Teams for the org audience', () => {
    const viewer = brainToolViewer({
      workspaceId: 'workspace-1',
      agentId: 'agent-1',
      runId: 'run-1',
      userId: 'user-1',
      teamIds: ['team-1'],
      readAudience: 'org',
    })

    expect(viewer.userId).toBeUndefined()
    expect(viewer.teamIds.size).toBe(0)
  })
})

describe('createBrainTools', () => {
  it('passes the context Teams to search, item reads and neighborhood', async () => {
    const seen: string[][] = []
    const record = (viewer: Parameters<BrainToolOperations['read']>[2]) => {
      seen.push([...(viewer?.teamIds ?? [])])
    }
    const brain: BrainToolOperations = {
      read: (id, tenantId, viewer) => {
        record(viewer)
        return Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('note'),
          type: 'task',
          label: 'Ship invoice export',
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
        })
      },
      ensureIndexes: () => Effect.void,
      search: (input) => {
        record(input.viewer)
        return Effect.succeed([])
      },
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: (input) =>
        Effect.succeed({
          from: input.from,
          to: input.to,
          edge: input.edge,
          created: true,
        }),
      neighborhood: (input) => {
        record(input.viewer)
        return Effect.succeed({ items: [], edges: [] })
      },
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'user-1',
        teamIds: ['team-payments'],
      }),
      brain,
    })

    await execute(tools.brain_search, { query: 'invoice', k: 3 })
    await execute(tools.brain_link, { from: '1', to: '2', edge: 'REFERENCES' })
    await execute(tools.brain_neighborhood, { itemId: '1' })

    expect(seen.length).toBeGreaterThanOrEqual(3)
    for (const teamIds of seen) expect(teamIds).toEqual(['team-payments'])
  })

  it('rejects Garden-owned relationship names before calling linkItems', async () => {
    let linkCalls = 0
    const brain: BrainToolOperations = {
      read: () => Effect.die('unused read'),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => {
        linkCalls += 1
        return Effect.die('must reject before service call')
      },
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
      }),
      brain,
    })

    for (const edge of CORE_RELATIONSHIP_NAMES) {
      const result = await execute(tools.brain_link, {
        from: '1',
        to: '2',
        edge,
      })

      expect(result).toMatchObject({
        ok: false,
        error: `Garden code owns the ${edge} relationship; agents cannot write listed relationship names.`,
      })
    }
    expect(linkCalls).toBe(0)
  })

  it('passes an unlisted free-text name to linkItems', async () => {
    let receivedEdge: string | undefined
    const brain: BrainToolOperations = {
      read: (id, tenantId) =>
        Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('file'),
          type: 'document',
          label: `Document ${id}`,
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
        }),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: (input) => {
        receivedEdge = input.edge
        return Effect.succeed({
          from: input.from,
          to: input.to,
          edge: input.edge,
          created: true,
        })
      },
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'user-1',
      }),
      brain,
    })

    const result = await execute(tools.brain_link, {
      from: '1',
      to: '2',
      edge: 'REFERENCES',
    })

    expect(result).toMatchObject({ ok: true, edge: 'REFERENCES' })
    expect(receivedEdge).toBe('REFERENCES')
  })

  it('passes an exact one-name direction filter to neighborhood', async () => {
    let receivedNeighborhoodInput:
      | Parameters<BrainToolOperations['neighborhood']>[0]
      | undefined
    const brain: BrainToolOperations = {
      read: () => Effect.die('unused read'),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: (input) => {
        receivedNeighborhoodInput = input
        return Effect.succeed({ items: [], edges: [] })
      },
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
      }),
      brain,
    })

    const result = await execute(tools.brain_neighborhood, {
      itemId: '9',
      edge: 'ABOUT',
      direction: 'incoming',
    })

    expect(result).toEqual({ ok: true, items: [], edges: [] })
    expect(receivedNeighborhoodInput).toMatchObject({
      itemId: ItemId.make('9'),
      edge: 'ABOUT',
      direction: 'incoming',
    })
  })

  it('pages long neighborhood bodies with bodyOffset metadata', async () => {
    const body = `${'a'.repeat(4_000)}tail`
    const brain: BrainToolOperations = {
      read: () => Effect.die('unused read'),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () =>
        Effect.succeed({
          items: [
            {
              id: ItemId.make('7'),
              tenantId: WorkspaceId.make('workspace-1'),
              kind: Kind.make('note'),
              label: 'Long meeting notes',
              indexed: true,
              origin: {
                actor: { _tag: 'Human', userId: 'user-1' },
                at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
              },
              body,
            },
          ],
          edges: [],
        }),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'user-1',
      }),
      brain,
    })

    const first = (await execute(tools.brain_neighborhood, {
      itemId: '7',
    })) as {
      ok: boolean
      items: Array<Record<string, unknown>>
    }
    expect(first).toMatchObject({ ok: true })
    expect(first.items[0]).toMatchObject({
      id: ItemId.make('7'),
      body: body.slice(0, 4_000),
      bodyOffset: 0,
      bodyLength: body.length,
      nextBodyOffset: 4_000,
    })

    const second = (await execute(tools.brain_neighborhood, {
      itemId: '7',
      bodyOffset: 4_000,
    })) as {
      ok: boolean
      items: Array<Record<string, unknown>>
    }
    expect(second).toMatchObject({ ok: true })
    expect(second.items[0]).toMatchObject({
      body: 'tail',
      bodyOffset: 4_000,
      bodyLength: body.length,
    })
    expect(second.items[0]).not.toHaveProperty('nextBodyOffset')
  })

  it('round-trips an agent-invented free-text kind through add_to_brain', async () => {
    let receivedKind: Kind | undefined
    const brain: BrainToolOperations = {
      read: (id, tenantId) =>
        Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('note'),
          label: 'Authorized fixture',
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
        }),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: (input) => {
        receivedKind = input.kind
        return Effect.succeed({
          id: ItemId.make('42'),
          tenantId: input.tenantId,
          kind: input.kind ?? Kind.make('note'),
          label: input.label,
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          indexed: true,
          origin: {
            actor: input.actor,
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
          body: input.body,
        })
      },
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
      }),
      brain,
    })

    expect(Object.keys(tools).sort()).toEqual([
      'add_to_brain',
      'brain_link',
      'brain_neighborhood',
      'brain_observe_mention',
      'brain_read_file',
      'brain_search',
    ])
    const result = await execute(tools.add_to_brain, {
      mode: 'create',
      label: 'Network steward',
      content: 'Alice maintains partner relationships.',
      kind: 'relationship-steward',
    })

    expect(receivedKind).toBe(Kind.make('relationship-steward'))
    expect(result).toMatchObject({
      ok: true,
      id: ItemId.make('42'),
      kind: Kind.make('relationship-steward'),
    })
  })

  it('returns the complete extracted body for a Brain file', async () => {
    const brain: BrainToolOperations = {
      read: () => Effect.succeed(null),
      readFileItem: (id, tenantId) =>
        Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('file'),
          label: 'Revenue.xlsx',
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
          body: '## Revenue\nMonth\tRevenue\nJan\t100',
        }),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'user-1',
      }),
      brain,
    })

    const result = await execute(tools.brain_read_file, { itemId: '42' })

    expect(result).toEqual({
      ok: true,
      id: ItemId.make('42'),
      label: 'Revenue.xlsx',
      text: '## Revenue\nMonth\tRevenue\nJan\t100',
    })
  })

  it('returns task status and agent assignee in search results', async () => {
    const task = {
      id: ItemId.make('42'),
      tenantId: WorkspaceId.make('workspace-1'),
      kind: Kind.make('issue'),
      type: 'task' as const,
      taskStatus: 'in_review',
      assigneeAgentId: 'agent-1',
      label: 'Review the release plan',
      indexed: true,
      origin: {
        actor: { _tag: 'Human' as const, userId: 'user-1' },
        at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
      },
    }
    const brain: BrainToolOperations = {
      read: () => Effect.succeed(task),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([{ item: task, score: 1 }]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
      }),
      brain,
    })

    const result = await execute(tools.brain_search, { query: 'release plan' })

    expect(result).toMatchObject({
      ok: true,
      hits: [
        {
          type: 'task',
          taskStatus: 'in_review',
          assigneeAgentId: 'agent-1',
        },
      ],
    })
  })

  it('updates an indexed item through add_to_brain without ensuring indexes', async () => {
    let metadataInput:
      | {
          itemId: ItemId
          kind: Kind
          summary: string
        }
      | undefined
    let ensureCount = 0
    const brain: BrainToolOperations = {
      read: (id, tenantId) =>
        Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('note'),
          label: 'Authorized fixture',
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
        }),
      ensureIndexes: () => {
        ensureCount += 1
        return Effect.void
      },
      search: () => Effect.succeed([]),
      addText: () => Effect.die('unused addText'),
      updateItemMetadata: (input) => {
        metadataInput = input
        return Effect.succeed({
          id: input.itemId,
          tenantId: input.tenantId,
          kind: input.kind,
          label: 'Acme brief',
          summary: input.summary,
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
          body: 'Acme and Alice are launching Atlas.',
        })
      },
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'brain-audit:42',
      }),
      brain,
    })

    const result = await execute(tools.add_to_brain, {
      mode: 'update',
      itemId: '42',
      kind: 'partner-brief',
      summary: 'Acme partnership brief naming Alice and Atlas.',
    })

    expect(metadataInput).toMatchObject({
      itemId: ItemId.make('42'),
      kind: Kind.make('partner-brief'),
      summary: 'Acme partnership brief naming Alice and Atlas.',
    })
    expect(ensureCount).toBe(0)
    expect(result).toMatchObject({
      ok: true,
      id: ItemId.make('42'),
      kind: Kind.make('partner-brief'),
      indexed: true,
    })
  })

  it('exposes every brain tool as an object-typed schema for strict providers', async () => {
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => null,
    })

    for (const [name, tool] of Object.entries(tools)) {
      if (tool === undefined) continue
      const json = (await asSchema(tool.inputSchema).jsonSchema) as {
        type?: string
        properties?: Record<string, unknown>
      }
      expect(json.type, name).toBe('object')

      if (name === 'add_to_brain') {
        expect(json.properties).not.toHaveProperty('type')
        expect(json.properties).not.toHaveProperty('taskStatus')
        expect(json.properties).not.toHaveProperty('assigneeAgentId')
      }
    }
  })

  it('rejects user scope without a user context', async () => {
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
      }),
      brain: {
        read: (id, tenantId) =>
          Effect.succeed({
            id,
            tenantId,
            kind: Kind.make('note'),
            label: 'Authorized fixture',
            indexed: true,
            origin: {
              actor: { _tag: 'Human', userId: 'user-1' },
              at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
            },
          }),
        ensureIndexes: () => Effect.void,
        search: () => Effect.succeed([]),
        addText: () => Effect.die('unused addText'),
        updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
        observeMention: () => Effect.die('unused observeMention'),
        linkItems: () => Effect.die('unused linkItems'),
        neighborhood: () => Effect.die('unused neighborhood'),
      },
    })

    const result = await execute(tools.add_to_brain, {
      mode: 'create',
      label: 'Alice preference',
      content: 'Alice prefers short replies.',
      scope: 'user',
    })

    expect(result).toMatchObject({
      ok: false,
      error: 'scope "user" needs a user context.',
    })
  })

  it('writes org scope by default and user scope with a user context', async () => {
    let receivedScope: unknown
    const brain: BrainToolOperations = {
      read: (id, tenantId) =>
        Effect.succeed({
          id,
          tenantId,
          kind: Kind.make('note'),
          label: 'Authorized fixture',
          indexed: true,
          origin: {
            actor: { _tag: 'Human', userId: 'user-1' },
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
        }),
      ensureIndexes: () => Effect.void,
      search: () => Effect.succeed([]),
      addText: (input) => {
        receivedScope = input.scope
        return Effect.succeed({
          id: ItemId.make('42'),
          tenantId: input.tenantId,
          kind: input.kind ?? Kind.make('note'),
          label: input.label,
          indexed: true,
          origin: {
            actor: input.actor,
            at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
          },
          body: input.body,
        })
      },
      updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
      observeMention: () => Effect.die('unused observeMention'),
      linkItems: () => Effect.die('unused linkItems'),
      neighborhood: () => Effect.die('unused neighborhood'),
    }
    const tools = createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'user-1',
      }),
      brain,
    })

    const orgResult = await execute(tools.add_to_brain, {
      mode: 'create',
      label: 'Team decision',
      content: 'The team chose D1.',
    })
    expect(orgResult).toMatchObject({ ok: true })
    expect(receivedScope).toEqual({ kind: 'org' })

    const userResult = await execute(tools.add_to_brain, {
      mode: 'create',
      label: 'Alice preference',
      content: 'Alice prefers short replies.',
      scope: 'user',
    })
    expect(userResult).toMatchObject({ ok: true })
    expect(receivedScope).toEqual({ kind: 'user', userId: 'user-1' })
  })
})
