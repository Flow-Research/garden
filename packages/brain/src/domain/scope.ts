import { Schema } from 'effect'

export const OrgScope = Schema.Struct({ kind: Schema.Literal('org') })
export const TeamScope = Schema.Struct({
  kind: Schema.Literal('team'),
  teamId: Schema.String,
})
export const UserScope = Schema.Struct({
  kind: Schema.Literal('user'),
  userId: Schema.String,
})

export const MAX_MEMBERS_SCOPE_USER_IDS = 500

/** Restricts an item to an explicit list of workspace users. */
export const MembersScope = Schema.Struct({
  kind: Schema.Literal('members'),
  userIds: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_MEMBERS_SCOPE_USER_IDS),
  ),
})

export const BrainScope = Schema.Union([
  OrgScope,
  TeamScope,
  UserScope,
  MembersScope,
])
export type BrainScope = typeof BrainScope.Type

export const orgScope = (): typeof OrgScope.Type => ({ kind: 'org' })

export const teamScope = (teamId: string): typeof TeamScope.Type => ({
  kind: 'team',
  teamId,
})

export const userScope = (userId: string): typeof UserScope.Type => ({
  kind: 'user',
  userId,
})

/** Canonicalizes the user list before write-time scope validation. */
export const membersScope = (userIds: readonly string[]): BrainScope => ({
  kind: 'members',
  userIds: [...new Set(userIds)].sort(),
})

export type ScopeViewer = {
  readonly teamIds: ReadonlySet<string>
  readonly userId: string | undefined
}

export const canViewScope = (
  scope: BrainScope,
  viewer: ScopeViewer,
): boolean => {
  switch (scope.kind) {
    case 'org':
      return true
    case 'team':
      return viewer.teamIds.has(scope.teamId)
    case 'user':
      return viewer.userId !== undefined && viewer.userId === scope.userId
    case 'members':
      return (
        viewer.userId !== undefined && scope.userIds.includes(viewer.userId)
      )
  }
}

export const scopeKey = (scope: BrainScope): string => {
  switch (scope.kind) {
    case 'org':
      return 'org'
    case 'team':
      return `team:${scope.teamId}`
    case 'user':
      return `user:${scope.userId}`
    case 'members':
      return `members:${[...scope.userIds].sort().join(',')}`
  }
}

export const narrowestScope = (
  scopes: readonly BrainScope[],
): BrainScope | undefined => {
  const [head] = scopes
  if (head === undefined) return undefined
  const restricted = scopes.filter((scope) => scope.kind !== 'org')
  const [first, ...rest] = restricted
  if (first === undefined) return orgScope()
  if (first.kind === 'members') {
    // A comma inside an ID makes the joined scope key ambiguous.
    const userIds = new Set(first.userIds)
    return rest.every(
      (scope) =>
        scope.kind === 'members' &&
        new Set(scope.userIds).size === userIds.size &&
        scope.userIds.every((id) => userIds.has(id)),
    )
      ? first
      : undefined
  }
  const firstKey = scopeKey(first)
  return rest.every((scope) => scopeKey(scope) === firstKey) ? first : undefined
}
