const loggableMessages = new Set([
  'CalendarSyncError',
  'GoogleCalendarReadError',
])

/**
 * Describes a failure by its error types and codes. Database and provider
 * messages can quote titles and guest emails, so they stay out of the log.
 */
export function failureFields(cause: unknown) {
  const errors: string[] = []
  for (
    let error = cause;
    error instanceof Error && errors.length < 5;
    error = error.cause
  ) {
    const name =
      '_tag' in error && typeof error._tag === 'string'
        ? error._tag
        : error.name
    const code =
      'code' in error && typeof error.code === 'string'
        ? error.code
        : 'status' in error && typeof error.status === 'number'
          ? error.status
          : undefined
    const detail = loggableMessages.has(name) ? error.message : code
    errors.push(detail === undefined ? name : `${name}: ${detail}`)
  }
  return { errors }
}
