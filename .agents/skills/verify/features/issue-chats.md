# Private issue chats

Use a local or approved dev environment with migration
`0089_chat_runtime_isolation` applied, two members of one workspace, and an
issue assigned to an agent that both can see.

1. As member A, open the issue and select **Open in chat**. Send a message
   and wait for the reply.
2. Return to the issue and select **Open in chat** again. The same chat opens
   with its messages.
3. As member B, open the same issue and select **Open in chat**. The chat is
   empty and has a different ID.
4. As member B, send a message. Reload as member A. Neither member sees the
   other's messages.
5. As member B, ask the agent to create an issue. Member B is its creator.
6. As member B, open member A's `/chats/<id>` URL. The chat is not found.
7. As member A, archive the chat, then select **Open in chat**. The archived
   chat opens with its messages.
8. As member A, delete the chat, then select **Open in chat**. An empty chat
   opens, and member B's chat is unchanged.
9. As member A, open the issue in one window and delete the chat in another.
   In the first window, select **Open in chat**. A new empty chat replaces the
   deleted one.
10. Assign the issue to another agent and let it run once. As member A, select
    **Open in chat**. A new chat opens, and the earlier chat keeps its messages.
