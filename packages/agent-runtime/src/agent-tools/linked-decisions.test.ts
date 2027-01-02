import { DateTime, Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  ItemId,
  Kind,
  WorkspaceId,
  type BrainItem,
  type BrainItemType,
} from '@garden/brain/domain'
import { HelixError } from '@garden/brain/errors'
import type { ScopeViewer } from '@garden/brain/domain/scope'
import { createBrainTools, type BrainToolOperations } from './brain'
import { MAX_LINKED_DECISIONS, linkedDecisions } from './linked-decisions'

const tenantId = WorkspaceId.make('workspace-1')
const me: ScopeViewer = { userId: 'me', teamIds: new Set() }

type Node = BrainItem & { readers: 'all' | readonly string[] }
type Edge = { from: string; to: string; edge: string }

const node = (
  id: string,
  type: BrainItemType,
  label: string,
  extra: { readers?: Node['readers']; occurredAt?: string; body?: string } = {},
): Node => ({
  id: ItemId.make(id),
  tenantId,
  kind: Kind.make(type === 'decision' ? 'decision' : 'note'),
  type,
  label,
  indexed: true,
  origin: {
    actor: { _tag: 'Human', userId: 'me' },
    at: DateTime.makeUnsafe(new Date('2026-12-01T00:00:00Z')),
  },
  ...(extra.body === undefined ? {} : { body: extra.body }),
  ...(extra.occurredAt === undefined
    ? {}
    : { occurredAt: DateTime.makeUnsafe(new Date(extra.occurredAt)) }),
  readers: extra.readers ?? 'all',
})

/**
 * Mirrors `Brain.neighborhood` for one incoming edge: hidden items and their
 * edges are dropped, and a hidden root fails exactly like a missing one.
 */
function graph(
  nodes: Node[],
  edges: Edge[],
  fail?: (itemId: string) => boolean,
) {
  const byId = new Map(nodes.map((n) => [n.id as string, n]))
  const sees = (n: Node | undefined, viewer: ScopeViewer | null | undefined) =>
    n !== undefined &&
    (n.readers === 'all' || n.readers.includes(viewer?.userId ?? ''))
  const calls: string[] = []
  const neighborhood: BrainToolOperations['neighborhood'] = (input) => {
    calls.push(`${input.itemId}:${input.edge}`)
    const root = byId.get(input.itemId)
    if (fail?.(input.itemId) || !sees(root, input.viewer))
      return Effect.fail(
        new HelixError({ message: `item not found: ${input.itemId}` }),
      )
    const inbound = edges.filter(
      (e) =>
        e.to === input.itemId &&
        e.edge === input.edge &&
        sees(byId.get(e.from), input.viewer),
    )
    return Effect.succeed({
      items: [root!, ...inbound.map((e) => byId.get(e.from)!)],
      edges: inbound.map((e, i) => ({
        id: `e${i}`,
        from: ItemId.make(e.from),
        to: ItemId.make(e.to),
        edge: e.edge,
      })),
    })
  }
  return { brain: { neighborhood }, calls }
}

const hit = (n: Node) => ({ item: n })
const run = (
  g: ReturnType<typeof graph>,
  hits: Node[],
  viewer: ScopeViewer = me,
) =>
  Effect.runPromise(
    linkedDecisions({ brain: g.brain, tenantId, viewer, hits: hits.map(hit) }),
  )

const meetup = node('m22', 'meeting', 'Team Leads Meetup', {
  occurredAt: '2026-12-22T16:00:00Z',
})
const notes = node('n22', 'document', 'Notes by Gemini')
const decision = node('d1', 'decision', 'Adopt weekly demos', {
  body: 'Adopt weekly demos',
})
const base = {
  nodes: [meetup, notes, decision],
  edges: [
    { from: 'm22', to: 'n22', edge: 'HAS_NOTES' },
    { from: 'd1', to: 'm22', edge: 'DECIDED_IN' },
  ],
}

describe('linkedDecisions', () => {
  it('returns a Decision found through its Meeting, with the Meeting title and date', async () => {
    const result = await run(graph(base.nodes, base.edges), [meetup])
    expect(result).toEqual([
      {
        id: 'd1',
        label: 'Adopt weekly demos',
        body: 'Adopt weekly demos',
        meeting: {
          id: 'm22',
          label: 'Team Leads Meetup',
          occurredAt: '2026-12-22T16:00:00.000Z',
        },
      },
    ])
  })

  it('returns a Decision found through its notes only', async () => {
    const result = await run(graph(base.nodes, base.edges), [notes])
    expect(result.map((d) => [d.id, d.meeting.id])).toEqual([['d1', 'm22']])
  })

  it('uses the Meeting’s current title after a rename', async () => {
    const renamed = { ...meetup, label: 'Leads Sync' }
    const result = await run(graph([renamed, notes, decision], base.edges), [
      notes,
    ])
    expect(result[0]?.meeting.label).toBe('Leads Sync')
  })

  it('keeps two Meetings with the same title apart by date', async () => {
    const earlier = node('m15', 'meeting', 'Team Leads Meetup', {
      occurredAt: '2026-12-15T16:00:00Z',
    })
    const older = node('d0', 'decision', 'Move standup to 10am')
    const g = graph(
      [...base.nodes, earlier, older],
      [...base.edges, { from: 'd0', to: 'm15', edge: 'DECIDED_IN' }],
    )
    const result = await run(g, [meetup, earlier])
    expect(result.map((d) => [d.id, d.meeting.occurredAt])).toEqual([
      ['d1', '2026-12-22T16:00:00.000Z'],
      ['d0', '2026-12-15T16:00:00.000Z'],
    ])
  })

  it('leaves out a Decision the reader cannot see', async () => {
    const hidden = { ...decision, readers: ['someone-else'] }
    const result = await run(graph([meetup, notes, hidden], base.edges), [
      meetup,
    ])
    expect(result).toEqual([])
  })

  it('does not follow notes through a Meeting the reader cannot see', async () => {
    const hiddenMeeting = { ...meetup, readers: ['someone-else'] }
    const g = graph([hiddenMeeting, notes, decision], base.edges)
    const result = await run(g, [notes])
    expect(result).toEqual([])
    expect(g.calls).toEqual(['n22:HAS_NOTES'])
  })

  it('returns nothing for a Meeting with no Decisions', async () => {
    const result = await run(graph([meetup], []), [meetup])
    expect(result).toEqual([])
  })

  it('removes duplicates and skips Decisions already in the hits', async () => {
    const result = await run(graph(base.nodes, base.edges), [
      meetup,
      notes,
      decision,
    ])
    expect(result).toEqual([])
    const twice = await run(graph(base.nodes, base.edges), [meetup, notes])
    expect(twice.map((d) => d.id)).toEqual(['d1'])
  })

  it('caps linked Decisions', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      node(`d${i + 10}`, 'decision', `Decision ${i}`),
    )
    const g = graph(
      [meetup, ...many],
      many.map((d) => ({ from: d.id, to: 'm22', edge: 'DECIDED_IN' })),
    )
    expect(await run(g, [meetup])).toHaveLength(MAX_LINKED_DECISIONS)
  })

  it('skips a failed lookup and keeps the rest', async () => {
    const other = node('m29', 'meeting', 'Planning', {
      occurredAt: '2026-12-29T10:00:00Z',
    })
    const later = node('d2', 'decision', 'Ship in January')
    const g = graph(
      [...base.nodes, other, later],
      [...base.edges, { from: 'd2', to: 'm29', edge: 'DECIDED_IN' }],
      (id) => id === 'm22',
    )
    expect((await run(g, [meetup, other])).map((d) => d.id)).toEqual(['d2'])
  })
})

describe('brain_search with linked Decisions', () => {
  const tools = (neighborhood: BrainToolOperations['neighborhood']) =>
    createBrainTools({
      env: {},
      ai: { run: async () => ({ data: [] }) },
      files: { get: async () => null },
      getContext: () => ({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        runId: 'run-1',
        userId: 'me',
      }),
      brain: {
        read: () => Effect.die('unused'),
        ensureIndexes: () => Effect.void,
        search: () => Effect.succeed([{ item: meetup, score: 0.9 }]),
        addText: () => Effect.die('unused'),
        updateItemMetadata: () => Effect.die('unused'),
        observeMention: () => Effect.die('unused'),
        linkItems: () => Effect.die('unused'),
        neighborhood,
      },
    })
  const execute = async (set: ReturnType<typeof tools>) => {
    const search:
      | { execute?: (input: never, options: never) => unknown }
      | undefined = set.brain_search
    return (await search?.execute?.(
      { query: 'Team Leads Meetup' } as never,
      { toolCallId: 't', messages: [] } as never,
    )) as Record<string, unknown>
  }

  it('returns the direct hits first and the linked Decisions beside them', async () => {
    const output = await execute(
      tools(graph(base.nodes, base.edges).brain.neighborhood),
    )
    expect(output).toMatchObject({
      ok: true,
      hits: [{ id: 'm22' }],
      linkedDecisions: [{ id: 'd1', meeting: { label: 'Team Leads Meetup' } }],
    })
  })

  it('still returns the search hits when the link lookup fails', async () => {
    const logged: string[] = []
    for (const level of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      })
    const output = await execute(
      tools(() => Effect.fail(new HelixError({ message: 'helix down' }))),
    )
    expect(output).toEqual({
      ok: true,
      hits: [expect.objectContaining({ id: 'm22' })],
    })
    expect(logged.some((line) => line.includes('linked lookup failed'))).toBe(
      true,
    )
    vi.restoreAllMocks()
  })
})
