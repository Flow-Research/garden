import { Result } from 'better-result'

/** Returns the JSON text length of a tool result when it can be serialized. */
export function toolResultChars(result: unknown): number | undefined {
  return Result.try({
    try: () => JSON.stringify(result),
    catch: () => undefined,
  }).match({
    ok: (json) => json?.length,
    err: () => undefined,
  })
}
