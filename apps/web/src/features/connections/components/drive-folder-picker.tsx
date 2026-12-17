import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import { Checkbox } from '@garden/ui/components/ui/checkbox'
import { Spinner } from '@garden/ui/components/ui/spinner'
import {
  getDriveSyncSelection,
  listDriveFolders,
  saveDriveSyncSelection,
  type DriveFolder,
  type DriveFolderFile,
  type DriveSyncFolder,
} from '@/lib/api/drive-sync'

const driveSyncKeys = {
  selection: (wsId: string) => ['workspaces', wsId, 'drive-sync'] as const,
  folders: (wsId: string, parentId: string) =>
    ['workspaces', wsId, 'drive-sync', 'folders', parentId] as const,
}

/** Lets a member choose which personal Drive folders Garden will copy. */
export function DriveFolderPicker() {
  const wsId = useWorkspaceId()
  const selectionQuery = useQuery({
    queryKey: driveSyncKeys.selection(wsId),
    queryFn: getDriveSyncSelection,
  })

  if (selectionQuery.isPending) {
    return (
      <section>
        <PickerHeading />
        <p className="mt-3 text-sm text-muted-foreground">
          Loading folder choice…
        </p>
      </section>
    )
  }
  if (selectionQuery.isError) {
    return (
      <section>
        <PickerHeading />
        <p className="mt-3 text-sm text-muted-foreground">
          Garden could not load the Drive folder choice.
        </p>
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          onClick={() => void selectionQuery.refetch()}
        >
          Retry
        </Button>
      </section>
    )
  }

  return (
    <DriveFolderChoiceForm
      key={selectionQuery.data.folders
        .map((folder) => folder.folderId)
        .sort()
        .join(',')}
      initialFolders={selectionQuery.data.folders}
    />
  )
}

function PickerHeading() {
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

function DriveFolderChoiceForm({
  initialFolders,
}: {
  initialFolders: readonly DriveSyncFolder[]
}) {
  const wsId = useWorkspaceId()
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState(() => foldersById(initialFolders))
  const myDrive = selected.has('root')
  const nestedTopLevelIds = nestedTopLevelFolderIds(selected)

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

  return (
    <section>
      <PickerHeading />
      <label className="mt-4 flex items-center gap-2 text-sm text-foreground">
        <Checkbox
          checked={myDrive}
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
          onToggle={(folder, checked, topLevelFolderId) => {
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
          }}
        />
      </div>
      <Button
        className="mt-4"
        size="sm"
        disabled={saveMutation.isPending}
        onClick={() => saveMutation.mutate()}
      >
        {saveMutation.isPending ? <Spinner aria-hidden="true" /> : null}
        Save folder choice
      </Button>
    </section>
  )
}

function DriveFolderBranch({
  parentId,
  topLevelFolderId,
  selected,
  nestedTopLevelIds,
  disabled,
  onToggle,
}: {
  parentId: string
  topLevelFolderId: string | undefined
  selected: ReadonlyMap<string, DriveSyncFolder>
  nestedTopLevelIds: ReadonlySet<string>
  disabled: boolean
  onToggle: (
    folder: DriveFolder,
    checked: boolean,
    topLevelFolderId: string,
  ) => void
}) {
  const wsId = useWorkspaceId()
  const [pageToken, setPageToken] = useState<string | undefined>()
  const [loadedFolders, setLoadedFolders] = useState<DriveFolder[]>([])
  const [loadedFiles, setLoadedFiles] = useState<DriveFolderFile[]>([])
  const query = useQuery({
    queryKey: [...driveSyncKeys.folders(wsId, parentId), pageToken ?? ''],
    queryFn: () =>
      listDriveFolders({
        parentId,
        ...(pageToken === undefined ? {} : { pageToken }),
      }),
  })

  const folders = mergeById(loadedFolders, query.data?.folders ?? [])
  const files = mergeById(loadedFiles, query.data?.files ?? [])

  if (query.isPending && folders.length === 0 && files.length === 0) {
    return <p className="text-sm text-muted-foreground">Loading folders…</p>
  }
  if (query.isError && folders.length === 0 && files.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Garden could not list Drive folders.{' '}
        <button
          type="button"
          className="underline"
          onClick={() => void query.refetch()}
        >
          Retry
        </button>
      </p>
    )
  }
  if (folders.length === 0 && files.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        {parentId === 'root' ? 'Nothing in My Drive.' : 'This folder is empty.'}
      </p>
    )
  }

  return (
    <ul className="space-y-1">
      {folders.map((folder) => {
        const folderTopLevelId = topLevelFolderId ?? folder.id
        return (
          <DriveFolderRow
            key={folder.id}
            folder={folder}
            selected={selected}
            nestedTopLevelIds={nestedTopLevelIds}
            topLevelFolderId={folderTopLevelId}
            disabled={disabled}
            onToggle={onToggle}
          />
        )
      })}
      {files.map((file) => (
        <DriveFolderFileRow key={file.id} file={file} />
      ))}
      {query.data?.nextPageToken ? (
        <li>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={query.isFetching}
            onClick={() => {
              setLoadedFolders(folders)
              setLoadedFiles(files)
              setPageToken(query.data.nextPageToken)
            }}
          >
            Load more
          </Button>
        </li>
      ) : null}
    </ul>
  )
}

function DriveFolderRow({
  folder,
  selected,
  nestedTopLevelIds,
  topLevelFolderId,
  disabled,
  onToggle,
}: {
  folder: DriveFolder
  selected: ReadonlyMap<string, DriveSyncFolder>
  nestedTopLevelIds: ReadonlySet<string>
  topLevelFolderId: string
  disabled: boolean
  onToggle: (
    folder: DriveFolder,
    checked: boolean,
    topLevelFolderId: string,
  ) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const checked = disabled || selected.has(folder.id)
  const nestedSelected =
    folder.id === topLevelFolderId &&
    nestedTopLevelIds.has(folder.id) &&
    !checked

  return (
    <li>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="flex size-6 items-center justify-center text-muted-foreground"
          aria-expanded={expanded}
          aria-label={
            expanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`
          }
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronRight
            className={`size-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`}
          />
        </button>
        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm text-foreground">
          <Checkbox
            checked={checked}
            disabled={disabled}
            onCheckedChange={(value) =>
              onToggle(folder, value === true, topLevelFolderId)
            }
          />
          <span className="truncate">{folder.name}</span>
          {nestedSelected ? (
            <span
              className="size-1.5 shrink-0 rounded-full bg-foreground"
              aria-label={`${folder.name} contains a selected folder`}
            />
          ) : null}
        </label>
      </div>
      {expanded ? (
        <div className="ml-6 mt-1">
          <DriveFolderBranch
            parentId={folder.id}
            topLevelFolderId={topLevelFolderId}
            selected={selected}
            nestedTopLevelIds={nestedTopLevelIds}
            disabled={disabled || selected.has(folder.id)}
            onToggle={onToggle}
          />
        </div>
      ) : null}
    </li>
  )
}

function DriveFolderFileRow({ file }: { file: DriveFolderFile }) {
  return (
    <li className="flex items-center gap-2 py-0.5 pl-7 text-sm text-muted-foreground">
      <span className="min-w-0 flex-1 truncate">{file.name}</span>
      <span className="shrink-0 text-xs">
        {file.copyable ? 'Copies' : 'Skipped'}
      </span>
    </li>
  )
}

function foldersById(folders: readonly DriveSyncFolder[]) {
  return new Map(folders.map((folder) => [folder.folderId, folder]))
}

function nestedTopLevelFolderIds(
  selected: ReadonlyMap<string, DriveSyncFolder>,
) {
  const ids = new Set<string>()
  for (const folder of selected.values()) {
    if (
      folder.topLevelFolderId !== undefined &&
      folder.topLevelFolderId !== folder.folderId
    ) {
      ids.add(folder.topLevelFolderId)
    }
  }
  return ids
}

function mergeById<T extends { id: string }>(
  loaded: readonly T[],
  page: readonly T[],
) {
  const seen = new Set(loaded.map((item) => item.id))
  return [...loaded, ...page.filter((item) => !seen.has(item.id))]
}
