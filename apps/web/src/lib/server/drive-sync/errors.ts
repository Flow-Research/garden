import { TaggedError } from 'better-result'

export class DriveSyncError extends TaggedError('DriveSyncError')<{
  message: string
  status: number
}>() {}
