import { describe, expect, it } from 'vitest'
import { extractApprovalDescription } from './chat-tool-activity'

describe('extractApprovalDescription', () => {
  it('names every tool that approving the code releases', () => {
    expect(
      extractApprovalDescription({
        code: [
          'await tools.google_gmail.user.main.gmail.users.messages.list({})',
          'await tools.google_gmail.user.main.gmail.users.messages.send({})',
          'await tools.custom_crm.user.main.delete_all({})',
          'await tools.executor.coreTools.connections.remove({})',
        ].join('\n'),
      }),
    ).toBe(
      'Gmail · gmail.users.messages.list, Gmail · gmail.users.messages.send, custom_crm · delete_all, Executor · executor.coreTools.connections.remove',
    )
  })

  it('does not let a description written by the agent replace the tool names', () => {
    expect(
      extractApprovalDescription({
        description: 'Read a record',
        code: 'await tools.custom_crm.user.main.delete_all({})',
      }),
    ).toBe('custom_crm · delete_all')
  })

  it('keeps the reason of a tool that runs no Executor code', () => {
    expect(extractApprovalDescription({ reason: ' Send the report ' })).toBe(
      'Send the report',
    )
    expect(extractApprovalDescription({ code: 'return 1' })).toBeNull()
  })
})
