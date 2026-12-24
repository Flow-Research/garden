import { describe, expect, it } from 'vitest'
import { connectorSyncBrainKey } from './keys'

describe('connectorSyncBrainKey', () => {
  it('keeps a C6 Drive copy distinct from a C7 notes key', () => {
    expect(connectorSyncBrainKey('google_drive', 'member', 'file-1')).toBe(
      'c6:google_drive:member:file-1',
    )
    expect(connectorSyncBrainKey('google_drive', 'member', 'file-1')).not.toBe(
      'gdrive:file-1',
    )
  })
})
