/**
 * Workspace size. A workspace holds its owner plus up to `MAX_TEAMMATES`
 * other people, and pending invitations hold a seat until they are accepted,
 * canceled or expire. The server enforces this through Better Auth's
 * organization limits (see `lib/auth/instance.ts`); screens use the same
 * numbers so they never offer more seats than the server will allow.
 */
export const MAX_TEAMMATES = 4

/** Owner plus teammates. */
export const MAX_WORKSPACE_MEMBERS = MAX_TEAMMATES + 1

/** Shown when an invite is refused because the workspace is full. */
export const WORKSPACE_FULL_MESSAGE = `A workspace can have up to ${MAX_TEAMMATES} teammates, and pending invitations count toward that. Cancel an invitation or remove a member to invite someone else.`
