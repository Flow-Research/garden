import { describe, expect, it } from 'vitest'
import { readInboxView, writeInboxView } from './inbox-view'

const read = (search: string) => readInboxView(new URLSearchParams(search))

describe('Inbox view in the URL', () => {
  it('opens Needs you first', () => {
    expect(read('')).toEqual({
      tab: 'needs',
      mail: 'drafts',
      unreadOnly: false,
    })
  })

  it('keeps the old filter links working', () => {
    expect(read('?filter=unread')).toEqual({
      tab: 'needs',
      mail: 'drafts',
      unreadOnly: true,
    })
    expect(read('?filter=drafts')).toMatchObject({
      tab: 'email',
      mail: 'drafts',
    })
    expect(read('?filter=sent')).toMatchObject({ tab: 'email', mail: 'sent' })
  })

  it('reads the tab and ignores an unknown one', () => {
    expect(read('?tab=updates').tab).toBe('updates')
    expect(read('?tab=nope').tab).toBe('needs')
  })

  it('writes a view that reads back the same', () => {
    for (const view of [
      { tab: 'needs', mail: 'drafts', unreadOnly: false },
      { tab: 'updates', mail: 'drafts', unreadOnly: true },
      { tab: 'email', mail: 'sent', unreadOnly: false },
    ] as const) {
      const url = new URL('http://localhost/inbox?item=keep')
      writeInboxView(url, view)
      expect(readInboxView(url.searchParams)).toEqual(view)
      expect(url.searchParams.get('item')).toBe('keep')
    }
  })
})
