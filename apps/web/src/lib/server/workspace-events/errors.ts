import { TaggedError } from 'better-result'

/** A producer tried to write an event outside the typed registry. */
export class WorkspaceEventValidationError extends TaggedError(
  'WorkspaceEventValidationError',
)<{ readonly message: string }>() {}

/** A delivery that cannot succeed by retrying. */
export class WorkspaceEventPermanentError extends TaggedError(
  'WorkspaceEventPermanentError',
)<{ readonly code: string; readonly message: string }>() {}

export class WorkspaceEventDatabaseError extends TaggedError(
  'WorkspaceEventDatabaseError',
)<{ readonly message: string; readonly cause: unknown }>() {}

export class WorkspaceEventDrainError extends TaggedError(
  'WorkspaceEventDrainError',
)<{
  readonly errorType: string
  readonly code: string
  readonly message: string
  readonly status?: number
}>() {}
