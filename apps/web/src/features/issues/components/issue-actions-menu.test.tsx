import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Issue } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { IssueActionsMenu } from './issue-actions-menu'

const api = vi.hoisted(() => ({
  listMembers: vi.fn(),
  listAgents: vi.fn(),
  listTeamMembers: vi.fn(),
  getTeam: vi.fn(),
}))

vi.mock('@/lib/workspace/queries', () => ({
  memberListOptions: () => ({
    queryKey: ['ws-members'],
    queryFn: api.listMembers,
  }),
  agentListOptions: () => ({
    queryKey: ['ws-agents'],
    queryFn: api.listAgents,
  }),
  assigneeFrequencyOptions: () => ({
    queryKey: ['ws-freq'],
    queryFn: async () => [],
  }),
}))
vi.mock('@/features/teams/queries', () => ({
  teamDetailOptions: (_wsId: string, teamId: string) => ({
    queryKey: ['team', teamId],
    queryFn: () => api.getTeam(teamId),
  }),
  teamMemberListOptions: (_wsId: string, teamId: string) => ({
    queryKey: ['team-members', teamId],
    queryFn: () => api.listTeamMembers(teamId),
  }),
}))
vi.mock('@garden/app-state/auth', () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: 'user-1' } }),
}))
vi.mock('../../common/actor-avatar', () => ({ ActorAvatar: () => null }))

const TEAM_MEMBERS = [
  { member_type: 'user', user_id: 'user-1', name: 'Ada' },
  { member_type: 'user', user_id: 'user-2', name: 'Bob' },
  {
    member_type: 'agent',
    agent_id: 'agent-1',
    agent_status: 'active',
    name: 'Team Agent',
  },
]

/** Opens the Assignee submenu and returns its choices once they load. */
async function assigneeChoices(args: {
  teamId: string | null
  canManage: boolean
}) {
  api.getTeam.mockResolvedValue({
    id: args.teamId,
    can_manage: args.canManage,
  })
  const issue = {
    id: 'issue-1',
    status: 'todo',
    priority: 'none',
    team_id: args.teamId,
    assignee_type: null,
    assignee_id: null,
  } as Issue
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceIdProvider wsId="ws-1">
        <IssueActionsMenu
          issue={issue}
          onUpdate={vi.fn()}
          onOpenChat={vi.fn()}
          openChatPending={false}
          onCreateSubIssue={vi.fn()}
          onSetParent={vi.fn()}
          onAddSubIssue={vi.fn()}
          onCopyLink={vi.fn()}
          onDelete={vi.fn()}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Issue actions' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Assignee' }))
  const ada = await screen.findByRole('menuitem', { name: 'Ada' })
  const menu = ada.closest('[role="menu"]')
  return Array.from(menu?.querySelectorAll('[role="menuitem"]') ?? [], (item) =>
    item.textContent?.replace('✓', ''),
  )
}

describe('IssueActionsMenu assignees', () => {
  beforeEach(() => {
    api.listTeamMembers.mockResolvedValue(TEAM_MEMBERS)
    api.listMembers.mockResolvedValue([
      { user_id: 'user-1', name: 'Ada', role: 'member' },
      { user_id: 'user-9', name: 'Outsider', role: 'member' },
    ])
    api.listAgents.mockResolvedValue([])
  })

  it('offers a normal Team member only themselves', async () => {
    expect(
      await assigneeChoices({ teamId: 'team-1', canManage: false }),
    ).toEqual(['Ada'])
  })

  it('offers the whole Team, and nobody outside it, to those who may assign others', async () => {
    expect(
      await assigneeChoices({ teamId: 'team-1', canManage: true }),
    ).toEqual(['Unassigned', 'Ada', 'Bob', 'Team Agent'])
  })

  it('offers the workspace on an issue without a Team', async () => {
    expect(await assigneeChoices({ teamId: null, canManage: false })).toEqual([
      'Unassigned',
      'Ada',
      'Outsider',
    ])
  })
})
