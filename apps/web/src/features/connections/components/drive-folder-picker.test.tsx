import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DriveFolderPicker } from './drive-folder-picker'

const getDriveSyncSelection = vi.hoisted(() => vi.fn())
const listDriveFolders = vi.hoisted(() => vi.fn())
const saveDriveSyncSelection = vi.hoisted(() => vi.fn())

vi.mock('@garden/app-state/hooks', () => ({
  useWorkspaceId: () => 'ws',
}))
vi.mock('@/lib/api/drive-sync', () => ({
  getDriveSyncSelection,
  listDriveFolders,
  saveDriveSyncSelection,
}))

function renderPicker() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <DriveFolderPicker />
    </QueryClientProvider>,
  )
}

describe('DriveFolderPicker', () => {
  it('saves a folder choice without copying files', async () => {
    getDriveSyncSelection.mockResolvedValue({ folders: [] })
    listDriveFolders.mockResolvedValue({
      folders: [{ id: 'folder-1', name: 'Plans' }],
    })
    saveDriveSyncSelection.mockResolvedValue({
      folders: [{ folderId: 'folder-1', name: 'Plans' }],
    })

    renderPicker()

    expect(
      await screen.findByRole('heading', { name: 'What Garden knows from it' }),
    ).toBeTruthy()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Plans' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save folder choice' }))

    await waitFor(() => {
      expect(saveDriveSyncSelection).toHaveBeenCalledWith([
        { folderId: 'folder-1', name: 'Plans' },
      ])
    })
  })
})
