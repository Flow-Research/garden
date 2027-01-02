import type { GmailView } from '@/lib/api/gmail-contract'

export type InboxTab = 'needs' | 'updates' | 'email'

export const INBOX_TAB_LABELS: Record<InboxTab, string> = {
  needs: 'Needs you',
  updates: 'Updates',
  email: 'Email',
}

export function isInboxTab(value: unknown): value is InboxTab {
  return value === 'needs' || value === 'updates' || value === 'email'
}

export type InboxView = {
  tab: InboxTab
  /** The Email tab's list. */
  mail: GmailView
  /** Show only unread items in Needs you and Updates. */
  unreadOnly: boolean
}

/**
 * Reads the Inbox view from the URL. `?tab=` names the tab. `?filter=` keeps
 * the links from the email-style tabs working: `drafts` and `sent` open
 * Email, and `unread` turns on the unread toggle.
 */
export function readInboxView(params: URLSearchParams): InboxView {
  const filter = params.get('filter')
  const tab = params.get('tab')
  if (filter === 'drafts' || filter === 'sent')
    return { tab: 'email', mail: filter, unreadOnly: false }
  return {
    tab: isInboxTab(tab) ? tab : 'needs',
    mail: 'drafts',
    unreadOnly: filter === 'unread',
  }
}

/** Writes the view into `url`, leaving other parameters alone. */
export function writeInboxView(url: URL, view: InboxView) {
  if (view.tab === 'needs') url.searchParams.delete('tab')
  else url.searchParams.set('tab', view.tab)
  if (view.tab === 'email') url.searchParams.set('filter', view.mail)
  else if (view.unreadOnly) url.searchParams.set('filter', 'unread')
  else url.searchParams.delete('filter')
}
