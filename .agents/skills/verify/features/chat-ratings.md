# Chat response ratings

Use a local or approved dev environment with migration
`0079_chat_message_ratings` applied. For local verification, run
`pnpm --filter @garden/db db:migrate` against your local database. Preview
shares the staging database and does not run migrations. Only use preview
after the normal staging deploy has applied this migration.

1. Sign in and open a private chat with an assistant reply.
2. Select **Good response** and reload. Good response is still selected.
3. Select **Bad response** and reopen the chat. Only Bad response is selected.
4. Select **Bad response** again and reload. Neither rating is selected.
5. Open another chat and check that its replies retain their own ratings.
6. Use a second account to request the first chat's rating URL. It cannot read
   or change the first account's ratings.

## Reopening chats and retrying

- Start a save in chat A, switch to chat B and start another save, then return
  to A before its save finishes. A's thumbs should stay disabled until A's
  save finishes and show A's pending choice throughout.
- Change a rating in another signed-in browser, then return to the chat.
  The rating should refresh.
- Simulate a failed ratings GET. The reload button should be visible below
  the conversation and reload the ratings when clicked.
- Rate a reply as soon as its stream completes. Think uses the same assistant
  message ID for the stream and the persisted reply, and saves that reply
  before broadcasting the terminal frame.
- Retry a failed turn. Garden sends a new turn. Any earlier reply still in
  the transcript keeps its own rating.
