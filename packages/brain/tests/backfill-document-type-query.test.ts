import { describe, expect, it } from 'vitest'
import {
  buildReadQuery,
  buildUpdateQuery,
  FILE_STORAGE_LABEL,
} from '../../../scripts/backfill-brain-document-type-query.mjs'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const atPath = (
  value: unknown,
  path: readonly (number | string)[],
): unknown => {
  let current = value
  for (const segment of path) {
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
      continue
    }
    if (!isRecord(current)) return undefined
    current = current[segment]
  }
  return current
}

describe('Brain document type backfill queries', () => {
  it('selects File-label nodes regardless of kind', () => {
    const readRequest: unknown = JSON.parse(buildReadQuery().toJsonString())
    const updateRequest: unknown = JSON.parse(
      buildUpdateQuery([1]).toJsonString(),
    )
    const readPredicate = atPath(readRequest, [
      'query',
      'read',
      'entries',
      0,
      'query',
      'root',
      'value_map',
      'input',
      'nodes_where',
      'predicate',
    ])
    const updatePredicate = atPath(updateRequest, [
      'query',
      'write',
      'entries',
      0,
      'query',
      'root',
      'set_property',
      'input',
      'where',
      'predicate',
    ])

    for (const predicate of [readPredicate, updatePredicate]) {
      expect(atPath(predicate, ['eq', 'left', 'property'])).toBe('$label')
      expect(atPath(predicate, ['eq', 'right', 'constant', 'string'])).toBe(
        FILE_STORAGE_LABEL,
      )
      expect(JSON.stringify(predicate) ?? '').not.toContain('"property":"kind"')
    }

    expect(
      atPath(updateRequest, [
        'query',
        'write',
        'entries',
        0,
        'query',
        'root',
        'set_property',
        'name',
      ]),
    ).toBe('type')
    expect(
      atPath(updateRequest, [
        'query',
        'write',
        'entries',
        0,
        'query',
        'root',
        'set_property',
        'value',
        'value',
        'string',
      ]),
    ).toBe('document')
  })
})
