import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DriveFolderPicker } from './drive-folder-picker'
import { foldersById, withSavedAncestry } from './drive-folder-query'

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
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Infinity,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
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

  it('locks folder checks while a save is in flight', async () => {
    getDriveSyncSelection.mockResolvedValue({ folders: [] })
    listDriveFolders.mockResolvedValue({
      folders: [{ id: 'folder-1', name: 'Plans' }],
      files: [],
    })
    let finishSave: ((value: { folders: [] }) => void) | undefined
    saveDriveSyncSelection.mockImplementation(
      () =>
        new Promise<{ folders: [] }>((resolve) => {
          finishSave = resolve
        }),
    )

    renderPicker()

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Plans' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save folder choice' }))

    await waitFor(() => {
      expect(
        screen
          .getByRole('checkbox', { name: 'Plans' })
          .getAttribute('aria-disabled'),
      ).toBe('true')
    })
    expect(
      screen
        .getByRole('checkbox', { name: 'My Drive' })
        .getAttribute('aria-disabled'),
    ).toBe('true')
    finishSave?.({ folders: [] })
  })

  it('refreshes a folder listing when the branch reopens', async () => {
    getDriveSyncSelection.mockResolvedValue({ folders: [] })
    let nestedReads = 0
    listDriveFolders.mockImplementation(
      async ({ parentId }: { parentId: string }) => {
        if (parentId === 'root') {
          return {
            folders: [{ id: 'folder-1', name: 'Plans' }],
            files: [],
          }
        }
        nestedReads += 1
        return nestedReads === 1
          ? { folders: [], files: [] }
          : {
              folders: [{ id: 'folder-2', name: 'Later' }],
              files: [],
            }
      },
    )

    renderPicker()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Plans' }))
    expect(await screen.findByText('This folder is empty.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Plans' }))
    fireEvent.click(screen.getByRole('button', { name: 'Expand Plans' }))
    expect(await screen.findByText('Later')).toBeTruthy()
  })

  it('fills missing saved ancestry without dropping unsaved checks', () => {
    const selected = foldersById([
      {
        folderId: 'nested-1',
        name: '05-market',
      },
      { folderId: 'unsaved', name: 'New', topLevelFolderId: 'folder-a' },
    ])
    const merged = withSavedAncestry(selected, [
      {
        folderId: 'nested-1',
        name: '05-market',
        topLevelFolderId: 'folder-b',
      },
    ])
    expect(merged.get('nested-1')?.topLevelFolderId).toBe('folder-b')
    expect(merged.get('unsaved')?.topLevelFolderId).toBe('folder-a')
  })

  it('keeps branch ancestry over saved ancestry', () => {
    const selected = foldersById([
      {
        folderId: 'nested-1',
        name: '05-market',
        topLevelFolderId: 'folder-a',
      },
    ])
    const merged = withSavedAncestry(selected, [
      {
        folderId: 'nested-1',
        name: '05-market',
        topLevelFolderId: 'folder-b',
      },
    ])
    expect(merged.get('nested-1')?.topLevelFolderId).toBe('folder-a')
  })
})
