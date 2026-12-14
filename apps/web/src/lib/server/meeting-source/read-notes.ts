import { Effect, Result } from 'effect'
import type { StorageFailure } from '@executor-js/sdk/core'
import {
  executorProgramForEnv,
  type ExecutorRuntimeEnv,
} from '../executor-runtime'
import {
  GoogleDriveReadError,
  readGoogleDriveNotes,
} from '../google-drive-reader'

type MeetingNotesInput = {
  readonly workspaceId: string
  readonly memberIds: readonly string[]
  readonly fileId: string
  readonly organizerEmail: string
  readonly lastModifiedTime?: string | null
}

const sanitizeStorageFailure = (error: GoogleDriveReadError | StorageFailure) =>
  error instanceof GoogleDriveReadError
    ? error
    : new GoogleDriveReadError({
        message: 'Google Drive session could not be opened.',
      })

/** Reads Gemini notes using only the caller's ordered list of eligible members. */
export const readMeetingNotes = Effect.fn('MeetingSource.readNotes')(function* (
  env: ExecutorRuntimeEnv,
  {
    workspaceId,
    memberIds,
    fileId,
    organizerEmail,
    lastModifiedTime,
  }: MeetingNotesInput,
) {
  let failure: GoogleDriveReadError | undefined
  for (const memberId of memberIds) {
    const result = yield* executorProgramForEnv(
      env,
      { tenant: workspaceId, subject: memberId },
      (executor) =>
        readGoogleDriveNotes(executor, {
          fileId,
          organizerEmail,
          lastModifiedTime,
        }),
    ).pipe(Effect.mapError(sanitizeStorageFailure), Effect.result)

    if (Result.isFailure(result)) {
      failure ??= result.failure
      continue
    }
    const outcome = result.success
    if (outcome.kind === 'notes') return { ...outcome, memberId }
    if (outcome.kind === 'unchanged') return outcome
  }
  return failure ? yield* failure : ({ kind: 'unavailable' } as const)
})
