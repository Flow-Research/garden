import { Input } from '@garden/ui/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@garden/ui/components/ui/tabs'
import { Toggle } from '@garden/ui/components/ui/toggle'
import { Search } from 'lucide-react'
import type { GmailView } from '@/lib/api/gmail-contract'
import {
  INBOX_TAB_LABELS,
  isInboxTab,
  type InboxTab,
  type InboxView,
} from '../../inbox-view'

const TABS: readonly InboxTab[] = ['needs', 'updates', 'email']
const MAIL_VIEWS: readonly { view: GmailView; label: string }[] = [
  { view: 'drafts', label: 'Drafts' },
  { view: 'sent', label: 'Sent' },
]

type InboxListHeaderV2Props = {
  search: string
  onSearchChange: (value: string) => void
  view: InboxView
  needsYouCount: number
  onTabChange: (tab: InboxTab) => void
  onUnreadOnlyChange: (unreadOnly: boolean) => void
  onMailChange: (mail: GmailView) => void
  onPrefetchMail?: (mail: GmailView) => void
}

export const InboxListHeaderV2 = ({
  search,
  onSearchChange,
  view,
  needsYouCount,
  onTabChange,
  onUnreadOnlyChange,
  onMailChange,
  onPrefetchMail,
}: InboxListHeaderV2Props) => (
  <div className="w-full space-y-2 pb-2">
    <div className="px-3 pt-3">
      <Input
        value={search}
        onChange={(event) => onSearchChange(event.target.value)}
        placeholder="Search"
        aria-label="Search inbox"
        className="h-10 bg-background shadow-none"
        leftIcon={<Search className="size-4 text-muted-foreground" />}
      />
    </div>

    <Tabs
      value={view.tab}
      onValueChange={(value) => {
        if (isInboxTab(value)) onTabChange(value)
      }}
      className="px-3"
    >
      <TabsList aria-label="Inbox" className="h-10 w-full">
        {TABS.map((tab) => (
          <TabsTrigger
            key={tab}
            value={tab}
            onPointerEnter={
              tab === 'email' ? () => onPrefetchMail?.(view.mail) : undefined
            }
          >
            {INBOX_TAB_LABELS[tab]}
            {tab === 'needs' && needsYouCount > 0 && (
              <span className="rounded-full bg-primary px-1.5 text-[11px] leading-4 font-semibold text-primary-foreground">
                {needsYouCount}
              </span>
            )}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>

    <div className="flex items-center gap-1 px-3">
      {view.tab === 'email' ? (
        MAIL_VIEWS.map(({ view: mail, label }) => (
          <Toggle
            key={mail}
            size="sm"
            pressed={view.mail === mail}
            onPressedChange={() => onMailChange(mail)}
            onPointerEnter={() => onPrefetchMail?.(mail)}
          >
            {label}
          </Toggle>
        ))
      ) : (
        <Toggle
          size="sm"
          variant="outline"
          pressed={view.unreadOnly}
          onPressedChange={onUnreadOnlyChange}
        >
          Unread only
        </Toggle>
      )}
    </div>
  </div>
)
