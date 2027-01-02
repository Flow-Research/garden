import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Issue } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { teamKeys } from '@/features/teams/queries'
import { useCreateIssue } from './mutations'

const api = vi.hoisted(() => ({ createIssue: vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api,
}))

const BOARDS = ['team-1', 'team-2', 'all']

/** Creates an issue with every board cached, and returns the boards it is on. */
async function boardsAfterCreate(teamId: string | null) {
  const queryClient = new QueryClient()
  for (const board of BOARDS)
    queryClient.setQueryData(teamKeys.issues('ws-1', board), [])
  api.createIssue.mockResolvedValue({ id: 'issue-1', team_id: teamId } as Issue)
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId="ws-1">{children}</WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const { result } = renderHook(() => useCreateIssue(), { wrapper })
  await act(() => result.current.mutateAsync({ title: 'New issue' }))
  return BOARDS.filter(
    (board) =>
      queryClient.getQueryData<Issue[]>(teamKeys.issues('ws-1', board))?.length,
  )
}

describe('useCreateIssue on Team boards', () => {
  it('adds a Team issue to its own board and the cross-Team list', async () => {
    expect(await boardsAfterCreate('team-1')).toEqual(['team-1', 'all'])
  })

  it('adds an issue without a Team to no board', async () => {
    expect(await boardsAfterCreate(null)).toEqual([])
  })
})
