import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { Issue } from '@garden/core/types'
import { IssuePickerDialog } from './issue-picker-dialog'

const results = [
  { id: 'a', identifier: 'GAR-1', title: 'Same Team', team_id: 'team-1' },
  { id: 'b', identifier: 'GAR-2', title: 'Other Team', team_id: 'team-2' },
].map((issue) => ({ ...issue, status: 'todo' })) as Issue[]

vi.mock('../hooks/use-issue-search', () => ({
  useIssueSearch: () => ({
    query: 'team',
    results,
    isLoading: false,
    setQuery: vi.fn(),
    reset: vi.fn(),
  }),
}))

it('leaves out issues that cannot be linked', () => {
  render(
    <IssuePickerDialog
      open
      onOpenChange={vi.fn()}
      title="Set parent issue"
      description="Pick one"
      excludeIds={[]}
      canSelect={(issue) => issue.team_id === 'team-1'}
      onSelect={vi.fn()}
    />,
  )

  expect(screen.getByText('Same Team')).toBeTruthy()
  expect(screen.queryByText('Other Team')).toBeNull()
})
