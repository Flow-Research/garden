import { Button } from '@garden/ui/components/ui/button'

export function InboxFooter({ onNewEmail }: { onNewEmail: () => void }) {
  return (
    <Button className="w-full cursor-pointer py-5" onClick={onNewEmail}>
      + Start Email
    </Button>
  )
}
