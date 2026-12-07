import { describe, expect, it } from 'vitest'
import { Schema } from 'effect'
import {
  BrainScope,
  canViewScope,
  membersScope,
  narrowestScope,
  orgScope,
  scopeKey,
  teamScope,
  userScope,
  type ScopeViewer,
} from '../src/domain/scope.ts'

const viewer = (input: {
  teamIds?: readonly string[]
  userId?: string
}): ScopeViewer => ({
  teamIds: new Set(input.teamIds ?? []),
  userId: input.userId,
})

describe('canViewScope', () => {
  it('shows org scope to every viewer', () => {
    expect(canViewScope(orgScope(), viewer({}))).toBe(true)
  })

  it('shows team scope only to team members', () => {
    const scope = teamScope('t1')
    expect(canViewScope(scope, viewer({ teamIds: ['t1'] }))).toBe(true)
    expect(canViewScope(scope, viewer({ teamIds: ['t2'] }))).toBe(false)
    expect(canViewScope(scope, viewer({}))).toBe(false)
  })

  it('shows user scope only to the matching user', () => {
    const scope = userScope('u1')
    expect(canViewScope(scope, viewer({ userId: 'u1' }))).toBe(true)
    expect(canViewScope(scope, viewer({ userId: 'u2' }))).toBe(false)
    expect(canViewScope(scope, viewer({}))).toBe(false)
  })

  it('shows members scope only to users in the list', () => {
    const scope = membersScope(['u1', 'u2'])
    expect(canViewScope(scope, viewer({ userId: 'u1' }))).toBe(true)
    expect(canViewScope(scope, viewer({ userId: 'u3' }))).toBe(false)
    expect(canViewScope(scope, viewer({}))).toBe(false)
    expect(canViewScope(scope, viewer({ userId: 'u3', teamIds: ['u1'] }))).toBe(
      false,
    )
  })
})

describe('members scope', () => {
  it('deduplicates and sorts the user IDs', () => {
    expect(membersScope(['u2', 'u1', 'u2'])).toEqual({
      kind: 'members',
      userIds: ['u1', 'u2'],
    })
  })

  it.each([
    { userIds: [], valid: false },
    { userIds: ['u1'], valid: true },
    { userIds: Array.from({ length: 50 }, (_, i) => `u${i}`), valid: true },
    { userIds: Array.from({ length: 51 }, (_, i) => `u${i}`), valid: false },
    { userIds: [''], valid: false },
  ])('validates the list of user IDs %j', ({ userIds, valid }) => {
    expect(Schema.is(BrainScope)({ kind: 'members', userIds })).toBe(valid)
  })

  it('canonicalizes a hand-built scope the same as membersScope on decode', () => {
    const decode = Schema.decodeUnknownSync(BrainScope)
    expect(decode({ kind: 'members', userIds: ['u2', 'u1', 'u2'] })).toEqual(
      membersScope(['u2', 'u1', 'u2']),
    )
  })

  it('checks the cap after dedup, not before', () => {
    const decode = Schema.decodeUnknownSync(BrainScope)
    const fiftyUnique = Array.from({ length: 50 }, (_, i) => `u${i}`)
    const withDuplicates = [...fiftyUnique, ...fiftyUnique]
    expect(decode({ kind: 'members', userIds: withDuplicates })).toEqual(
      membersScope(fiftyUnique),
    )
    expect(() =>
      decode({ kind: 'members', userIds: [...fiftyUnique, 'u50'] }),
    ).toThrow('length of at most 50')
  })
})

describe('scopeKey', () => {
  it('distinguishes scope kinds and their targets', () => {
    expect(scopeKey(orgScope())).toBe('org')
    expect(scopeKey(teamScope('t1'))).toBe('team:t1')
    expect(scopeKey(userScope('u1'))).toBe('user:u1')
  })

  it('uses the same members key regardless of order', () => {
    expect(scopeKey(membersScope(['u1', 'u2']))).toBe('members:u1,u2')
    expect(scopeKey({ kind: 'members', userIds: ['u2', 'u1'] })).toBe(
      'members:u1,u2',
    )
  })
})

describe('narrowestScope', () => {
  it('fails closed for no sources and returns org for org-only', () => {
    expect(narrowestScope([])).toBeUndefined()
    expect(narrowestScope([orgScope()])).toEqual(orgScope())
  })

  it('drops org scopes in favor of a narrower source', () => {
    expect(narrowestScope([orgScope(), teamScope('t1')])).toEqual(
      teamScope('t1'),
    )
    expect(narrowestScope([orgScope(), userScope('u1')])).toEqual(
      userScope('u1'),
    )
  })

  it('keeps a single shared restricted scope', () => {
    expect(narrowestScope([teamScope('t1'), teamScope('t1')])).toEqual(
      teamScope('t1'),
    )
    expect(narrowestScope([userScope('u1'), userScope('u1')])).toEqual(
      userScope('u1'),
    )
  })

  it('keeps a members scope shared by all restricted sources', () => {
    const scope = membersScope(['u1', 'u2'])
    expect(narrowestScope([orgScope(), scope])).toEqual(scope)
    expect(
      narrowestScope([scope, { kind: 'members', userIds: ['u2', 'u1'] }]),
    ).toEqual(scope)
  })

  it('refuses to derive when two incomparable scopes are mixed', () => {
    const cases: readonly BrainScope[][] = [
      [teamScope('t1'), teamScope('t2')],
      [userScope('u1'), userScope('u2')],
      [teamScope('t1'), userScope('u1')],
      [orgScope(), teamScope('t1'), userScope('u1')],
      [membersScope(['u1']), membersScope(['u2'])],
      [userScope('u1'), membersScope(['u1'])],
      [membersScope(['u1']), userScope('u1')],
      [membersScope(['a,b', 'c']), membersScope(['a', 'b,c'])],
    ]
    for (const scopes of cases) {
      expect(narrowestScope(scopes)).toBeUndefined()
    }
  })
})
