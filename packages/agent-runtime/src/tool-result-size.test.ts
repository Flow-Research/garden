import { describe, expect, it } from 'vitest'
import { toolResultChars } from './tool-result-size'

describe('toolResultChars', () => {
  it('returns the serialized JSON length', () => {
    const result = { value: 'ok' }
    expect(toolResultChars(result)).toBe(JSON.stringify(result).length)
  })

  it('returns undefined when JSON serialization fails', () => {
    const circular: { self?: unknown } = {}
    circular.self = circular
    expect(toolResultChars(circular)).toBeUndefined()
  })
})
