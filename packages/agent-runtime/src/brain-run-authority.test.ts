import { describe, expect, it, vi } from 'vitest'
import { AgentPermissionsSchema } from '@garden/core/agents/permissions'
import {
  HISTORY_UNVERIFIED_MESSAGES,
  ensureBrainRunHistory,
  loadBrainRunTeamIds,
  isBrainRunToolAllowed,
} from './brain-run-authority'

describe('Brain run grant semantics', () => {
  it.each([
    [{ full_access: true, allowed_tools: ['post_comment'] }, true],
    [{ full_access: false, allowed_tools: [] }, true],
    [{}, true],
    [{ full_access: false, allowed_tools: ['post_comment'] }, false],
    [{ full_access: false, allowed_tools: ['brain_search'] }, true],
  ])('preserves the existing policy %j', (policy, allowed) => {
    expect(
      isBrainRunToolAllowed(
        AgentPermissionsSchema.parse(policy),
        'brain_search',
      ),
    ).toBe(allowed)
  })
  it('read access does not imply write access', () => {
    const policy = AgentPermissionsSchema.parse({
      full_access: false,
      allowed_tools: ['brain_search'],
    })
    expect(isBrainRunToolAllowed(policy, 'add_to_brain')).toBe(false)
  })
})

describe('durable Brain history provenance', () => {
  const identity = 'issue:workspace:agent:owner'
  const allowed = AgentPermissionsSchema.parse({})
  const denied = AgentPermissionsSchema.parse({
    full_access: false,
    allowed_tools: ['post_comment'],
  })
  it('records possible exposure before a permitted turn and blocks revoked history', async () => {
    let marker: unknown
    const persist = (next: unknown) => {
      marker = next
    }
    const readDurableHistory = vi
      .fn(async (): Promise<unknown[]> => [])
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ role: 'assistant', content: 'sensitive' }])
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: allowed,
          exposeTool: 'brain_search',
          marker,
          persist,
          readDurableHistory,
        })
      ).isOk(),
    ).toBe(true)
    expect(marker).toEqual({ identity, tools: ['brain_search'], teamIds: [] })
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: denied,
          marker,
          persist,
          readDurableHistory,
        })
      ).isErr(),
    ).toBe(true)
  })
  it('tracks full-file exposure and blocks a resume after its grant is removed', async () => {
    let marker: unknown
    const persist = (next: unknown) => {
      marker = next
    }
    const permission = AgentPermissionsSchema.parse({
      full_access: false,
      allowed_tools: ['brain_read_file', 'brain_search'],
    })
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: permission,
          exposeTool: 'brain_read_file',
          marker,
          persist,
          readDurableHistory: async () => [],
        })
      ).isOk(),
    ).toBe(true)
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: AgentPermissionsSchema.parse({
            full_access: false,
            allowed_tools: ['brain_search'],
          }),
          marker,
          persist,
          readDurableHistory: async () => ['retained'],
        })
      ).isErr(),
    ).toBe(true)
  })
  it('allows an always-denied new session and retained Brain-free resume', async () => {
    let marker: unknown
    const persist = (next: unknown) => {
      marker = next
    }
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: denied,
          marker,
          persist,
          readDurableHistory: async () => [],
        })
      ).isOk(),
    ).toBe(true)
    const readDurableHistory = vi.fn(async () => [
      { role: 'assistant', content: 'ordinary work' },
    ])
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: denied,
          marker,
          persist,
          readDurableHistory,
        })
      ).isOk(),
    ).toBe(true)
    expect(readDurableHistory).not.toHaveBeenCalled()
    expect(marker).toEqual({ identity, tools: [], teamIds: [] })
  })
  it.each([
    undefined,
    null,
    {},
    { identity: 'other', tools: [] },
    { identity, tools: 'invalid', teamIds: [] },
    { identity, tools: ['brain_search'] },
  ])('rejects unproven nonempty history %j', async (marker) => {
    const persist = vi.fn()
    expect(
      (
        await ensureBrainRunHistory({
          identity,
          teamIds: [],
          permissions: allowed,
          marker,
          persist,
          readDurableHistory: async () => ['retained'],
        })
      ).isErr(),
    ).toBe(true)
    expect(persist).not.toHaveBeenCalled()
  })
  it('denies a new exposure without marking verified history unverified', async () => {
    const persist = vi.fn()
    const exposed = await ensureBrainRunHistory({
      identity,
      teamIds: [],
      permissions: denied,
      exposeTool: 'brain_search',
      marker: { identity, tools: [], teamIds: [] },
      persist,
      readDurableHistory: async () => ['retained'],
    })
    expect(exposed.isErr()).toBe(true)
    expect(exposed.isErr() && exposed.error.code).not.toBe('history_unverified')
    expect(persist).not.toHaveBeenCalled()
  })
  it('keeps a revoked retained grant unverified when a new exposure is requested', async () => {
    const exposed = await ensureBrainRunHistory({
      identity,
      teamIds: [],
      permissions: denied,
      exposeTool: 'brain_search',
      marker: { identity, tools: ['brain_read_file'], teamIds: [] },
      persist: vi.fn(),
      readDurableHistory: async () => ['retained'],
    })
    expect(exposed.isErr() && exposed.error.code).toBe('history_unverified')
  })
  it('records the owner Teams on exposure and refuses after one is left', async () => {
    let marker: unknown
    const persist = (next: unknown) => {
      marker = next
    }
    const check = (teamIds: string[], exposeTool?: string) =>
      ensureBrainRunHistory({
        identity,
        teamIds,
        permissions: allowed,
        exposeTool,
        marker,
        persist,
        readDurableHistory: async () => ['retained'],
      })
    marker = { identity, tools: [], teamIds: [] }
    expect((await check(['team-a', 'team-b'], 'brain_search')).isOk()).toBe(
      true,
    )
    expect(marker).toMatchObject({ teamIds: ['team-a', 'team-b'] })
    expect((await check(['team-a', 'team-b', 'team-c'])).isOk()).toBe(true)
    expect(marker).toMatchObject({ teamIds: ['team-a', 'team-b'] })
    const left = await check(['team-a'])
    expect(left.isErr() && left.error.code).toBe('history_unverified')
    expect(left.isErr() && left.error.message).toBe(
      HISTORY_UNVERIFIED_MESSAGES.teamUnavailable,
    )
  })
  it('starts a new run with no Teams to record', async () => {
    // No user means no Team lookup, so an unreachable database is never used.
    const teamIds = await loadBrainRunTeamIds(
      'postgres://unreachable.invalid',
      {
        workspaceId: 'workspace',
        agentId: 'agent',
        runId: 'run',
      },
    )
    expect(teamIds.isOk() && teamIds.value).toEqual([])
    let marker: unknown
    const result = await ensureBrainRunHistory({
      identity,
      teamIds: [],
      permissions: allowed,
      exposeTool: 'brain_search',
      marker,
      persist: (next) => {
        marker = next
      },
      readDurableHistory: async () => [],
    })
    expect(result.isOk()).toBe(true)
    expect(marker).toEqual({ identity, tools: ['brain_search'], teamIds: [] })
  })
  it('fails closed when history or provenance storage fails', async () => {
    const history = await ensureBrainRunHistory({
      identity,
      teamIds: [],
      permissions: denied,
      marker: undefined,
      persist: vi.fn(),
      readDurableHistory: async () => {
        throw new Error('storage')
      },
    })
    expect(history.isErr()).toBe(true)
    const write = await ensureBrainRunHistory({
      identity,
      teamIds: [],
      permissions: allowed,
      exposeTool: 'brain_search',
      marker: undefined,
      persist: () => {
        throw new Error('storage')
      },
      readDurableHistory: async () => [],
    })
    expect(write.isErr()).toBe(true)
  })
})
