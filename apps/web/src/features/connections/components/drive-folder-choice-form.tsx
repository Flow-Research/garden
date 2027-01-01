import { useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import { Checkbox } from '@garden/ui/components/ui/checkbox'
import { Spinner } from '@garden/ui/components/ui/spinner'
import {
  saveDriveSyncSelection,
  type DriveFolder,
  type DriveSyncFolder,
  type DriveSyncStatus,
} from '@/lib/api/drive-sync'
import { DriveFolderBranch } from './drive-folder-branch'
import {
  driveSyncKeys,
  foldersById,
  nestedTopLevelFolderIds,
  withSavedAncestry,
} from './drive-folder-query'

export function DriveFolderPickerHeading() {
  return (
    <>
      <h3 className="text-sm font-semibold text-foreground">
        What Garden knows from it
      </h3>
      <p className="mt-1 max-w-prose text-sm text-muted-foreground">
        Choose My Drive or specific folders. Garden copies Google Docs and Word
        .docx files from those folders. Other files stay in Drive.
      </p>
    </>
  )
}

export function DriveFolderPickerShell({ children }: { children: ReactNode }) {
  return (
    <section>
      <DriveFolderPickerHeading />
      {children}
    </section>
  )
}

function driveSyncCountLine(sync: DriveSyncStatus) {
  return `Copied ${sync.lastCopied}, skipped ${sync.lastSkipped}, failed ${sync.lastFailed}.`
}

function DriveSyncStatusLine({ sync }: { sync: DriveSyncStatus | undefined }) {
  if (sync === undefined || sync.status === null) return null
  if (sync.status === 'syncing') {
    return (
      <p className="mt-3 text-sm text-muted-foreground">Copying Drive files…</p>
    )
  }
  if (sync.status === 'needs_reconnect') {
    return (
      <p className="mt-3 text-sm text-muted-foreground">
        Reconnect personal Google Drive to keep copying.
      </p>
    )
  }
  if (sync.status === 'failed') {
    return (
      <p className="mt-3 text-sm text-muted-foreground">
        The last copy finished with some files failed.{' '}
        {driveSyncCountLine(sync)}
      </p>
    )
  }
  if (sync.lastSyncedAt !== null) {
    return (
      <p className="mt-3 text-sm text-muted-foreground">
        Last copy finished {new Date(sync.lastSyncedAt).toLocaleString()}.{' '}
        {driveSyncCountLine(sync)}
      </p>
    )
  }
  return null
}

export function DriveFolderChoiceForm({
  initialFolders,
  savedFolders,
  sync,
}: {
  initialFolders: readonly DriveSyncFolder[]
  savedFolders: readonly DriveSyncFolder[]
  sync?: DriveSyncStatus
}) {
  const wsId = useWorkspaceId()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState(() => foldersById(initialFolders))
  const myDrive = selected.has('root')
  const nestedTopLevelIds = nestedTopLevelFolderIds(
    withSavedAncestry(selected, savedFolders),
  )

  const saveMutation = useMutation({
    mutationFn: () => saveDriveSyncSelection([...selected.values()]),
    onSuccess: async (selection) => {
      setSelected(foldersById(selection.folders))
      await queryClient.invalidateQueries({
        queryKey: driveSyncKeys.selection(wsId),
      })
      toast.success('Drive folder choice saved')
    },
    onError: (error) => {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Could not save the Drive folder choice',
      )
    },
  })

  const toggleFolder = (
    folder: DriveFolder,
    checked: boolean,
    topLevelFolderId: string,
  ) => {
    setSelected((current) => {
      const next = new Map(current)
      next.delete('root')
      if (checked) {
        next.set(folder.id, {
          folderId: folder.id,
          name: folder.name,
          topLevelFolderId,
        })
      } else next.delete(folder.id)
      return next
    })
  }

  return (
    <DriveFolderPickerShell>
      <label
        htmlFor="drive-my-drive"
        className="mt-4 flex items-center gap-2 text-sm text-foreground"
      >
        <Checkbox
          id="drive-my-drive"
          checked={myDrive}
          disabled={saveMutation.isPending}
          onCheckedChange={(checked) => {
            setSelected(
              checked === true
                ? foldersById([{ folderId: 'root', name: 'My Drive' }])
                : new Map(),
            )
          }}
        />
        My Drive
      </label>
      <div className="mt-3">
        <DriveFolderBranch
          parentId="root"
          topLevelFolderId={undefined}
          selected={selected}
          nestedTopLevelIds={nestedTopLevelIds}
          disabled={myDrive}
          locked={saveMutation.isPending}
          onToggle={toggleFolder}
        />
      </div>
      {[...selected.values()].some((folder) => folder.folderId !== 'root') ? (
        <ul className="mt-3 space-y-1">
          {[...selected.values()]
            .filter((folder) => folder.folderId !== 'root')
            .map((folder) => (
              <li
                key={folder.folderId}
                className="flex items-center justify-between gap-2 text-sm text-foreground"
              >
                <span>{folder.name}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={saveMutation.isPending}
                  onClick={() =>
                    toggleFolder(
                      { id: folder.folderId, name: folder.name },
                      false,
                      folder.topLevelFolderId ?? folder.folderId,
                    )
                  }
                >
                  Remove {folder.name}
                </Button>
              </li>
            ))}
        </ul>
      ) : null}
      <DriveSyncStatusLine sync={sync} />
      <Button
        className="mt-4"
        size="sm"
        disabled={saveMutation.isPending}
        onClick={() => saveMutation.mutate()}
      >
        {saveMutation.isPending ? <Spinner aria-hidden="true" /> : null}
        Save folder choice
      </Button>
    </DriveFolderPickerShell>
  )
}
