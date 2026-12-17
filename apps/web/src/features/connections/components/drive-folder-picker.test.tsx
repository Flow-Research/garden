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
      files: [],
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
        { folderId: 'folder-1', name: 'Plans', topLevelFolderId: 'folder-1' },
      ])
    })
  })

  it('marks a top-level folder that contains a nested choice', async () => {
    getDriveSyncSelection.mockResolvedValue({
      folders: [
        {
          folderId: 'nested-1',
          name: '05-market',
          topLevelFolderId: 'folder-1',
        },
      ],
    })
    listDriveFolders.mockImplementation(
      async ({ parentId }: { parentId: string }) => {
        if (parentId === 'root') {
          return {
            folders: [{ id: 'folder-1', name: 'Elioe Data Room' }],
            files: [],
          }
        }
        return {
          folders: [{ id: 'nested-1', name: '05-market' }],
          files: [
            { id: 'pdf-1', name: 'deck.pdf', copyable: false },
            { id: 'doc-1', name: 'Notes', copyable: true },
          ],
        }
      },
    )

    renderPicker()

    expect(
      await screen.findByLabelText(
        'Elioe Data Room contains a selected folder',
      ),
    ).toBeTruthy()
    fireEvent.click(
      screen.getByRole('button', { name: 'Expand Elioe Data Room' }),
    )
    expect(await screen.findByText('deck.pdf')).toBeTruthy()
    expect(screen.getByText('Skipped')).toBeTruthy()
    expect(screen.getByText('Notes')).toBeTruthy()
    expect(screen.getByText('Copies')).toBeTruthy()
  })

  it('keeps Load more after an empty Drive page', async () => {
    getDriveSyncSelection.mockResolvedValue({ folders: [] })
    listDriveFolders.mockResolvedValue({
      folders: [],
      files: [],
      nextPageToken: 'page-2',
    })

    renderPicker()

    expect(
      await screen.findByRole('button', { name: 'Load more' }),
    ).toBeTruthy()
  })

  it('lets a member remove a saved folder that is not in the tree', async () => {
    getDriveSyncSelection.mockResolvedValue({
      folders: [{ folderId: 'gone-1', name: 'Archived' }],
    })
    listDriveFolders.mockResolvedValue({
      folders: [{ id: 'folder-1', name: 'Plans' }],
      files: [],
    })

    renderPicker()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove Archived' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save folder choice' }))

    await waitFor(() => {
      expect(saveDriveSyncSelection).toHaveBeenCalledWith([])
    })
  })
})
