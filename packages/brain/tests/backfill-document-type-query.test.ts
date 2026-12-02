import { describe, expect, it } from 'vitest'
import {
  buildReadQuery,
  buildUpdateQuery,
  FILE_STORAGE_LABEL,
} from '../../../scripts/backfill-brain-document-type-query.mjs'

describe('Brain document type backfill queries', () => {
  it('selects File-label nodes regardless of kind', () => {
    const renamedFile = {
      id: 1,
      storageLabel: FILE_STORAGE_LABEL,
      kind: 'renamed-file',
    }
    const noteWithFileKind = {
      id: 2,
      storageLabel: 'note',
      kind: 'file',
    }
    const fixture = [renamedFile, noteWithFileKind]
    const selectedFixture = fixture.filter(
      (node) => node.storageLabel === FILE_STORAGE_LABEL,
    )

    expect(selectedFixture).toEqual([renamedFile])

    const readRequest = buildReadQuery().toJsonString()
    expect(readRequest).toContain('"property":"$label"')
    expect(readRequest).toContain('"string":"file"')
    expect(readRequest).not.toContain('"property":"kind"')

    const updateRequest = buildUpdateQuery([renamedFile.id]).toJsonString()
    expect(updateRequest).toContain('"property":"$label"')
    expect(updateRequest).toContain('"string":"file"')
    expect(updateRequest).not.toContain('"property":"kind"')
    expect(updateRequest).toContain('"name":"type"')
    expect(updateRequest).toContain('"string":"document"')
  })
})
