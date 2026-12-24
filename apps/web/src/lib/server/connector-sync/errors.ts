import { TaggedError } from 'better-result'

export class ConnectorSyncError extends TaggedError('ConnectorSyncError')<{
  message: string
  code:
    | 'unknown_connector'
    | 'needs_reconnect'
    | 'unavailable'
    | 'changed'
    | 'persistence'
    | 'brain'
    | 'start'
}>() {}
