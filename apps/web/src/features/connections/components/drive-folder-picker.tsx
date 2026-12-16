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
  type DriveSyncFolder,
} from '@/lib/api/drive-sync'

const driveSyncKeys = {
  selection: (wsId: string) => ['workspaces', wsId, 'drive-sync'] as const,
  folders: (wsId: string, parentId: string) =>
    ['workspaces', wsId, 'drive-sync', 'folders', parentId] as const,
}

/** Lets a member choose which personal Drive folders Garden will copy later. */
export function DriveFolderPicker() {
  const wsId = useWorkspaceId()
  const selectionQuery = useQuery({
    queryKey: driveSyncKeys.selection(wsId),
    queryFn: getDriveSyncSelection,
  })

  if (selectionQuery.isPending) {
    return (
      <section className="mt-8 border-t pt-6">
        <PickerHeading />
        <p className="mt-3 text-sm text-muted-foreground">
          Loading folder choice…
        </p>
      </section>
    )
  }
  if (selectionQuery.isError) {
    return (
      <section className="mt-8 border-t pt-6">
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
        Choose My Drive or specific folders. Garden stores the choice now and
        copies files in a later step.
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
    <section className="mt-8 border-t pt-6">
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
          selected={selected}
          disabled={myDrive}
          onToggle={(folder, checked) => {
            setSelected((current) => {
              const next = new Map(current)
              next.delete('root')
              if (checked)
                next.set(folder.id, { folderId: folder.id, name: folder.name })
              else next.delete(folder.id)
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
  selected,
  disabled,
  onToggle,
}: {
  parentId: string
  selected: ReadonlyMap<string, DriveSyncFolder>
  disabled: boolean
  onToggle: (folder: DriveFolder, checked: boolean) => void
}) {
  const wsId = useWorkspaceId()
  const [pageToken, setPageToken] = useState<string | undefined>()
  const [loaded, setLoaded] = useState<DriveFolder[]>([])
  const query = useQuery({
    queryKey: [...driveSyncKeys.folders(wsId, parentId), pageToken ?? ''],
    queryFn: () =>
      listDriveFolders({
        parentId,
        ...(pageToken === undefined ? {} : { pageToken }),
      }),
  })

  const folders = mergeFolders(loaded, query.data?.folders ?? [])

  if (query.isPending && folders.length === 0) {
    return <p className="text-sm text-muted-foreground">Loading folders…</p>
  }
  if (query.isError && folders.length === 0) {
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
  if (folders.length === 0) {
    return parentId === 'root' ? (
      <p className="text-sm text-muted-foreground">No folders in My Drive.</p>
    ) : null
  }

  return (
    <ul className="space-y-1">
      {folders.map((folder) => (
        <DriveFolderRow
          key={folder.id}
          folder={folder}
          selected={selected}
          disabled={disabled}
          onToggle={onToggle}
        />
      ))}
      {query.data?.nextPageToken ? (
        <li>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={query.isFetching}
            onClick={() => {
              setLoaded(folders)
              setPageToken(query.data.nextPageToken)
            }}
          >
            Load more folders
          </Button>
        </li>
      ) : null}
    </ul>
  )
}

function DriveFolderRow({
  folder,
  selected,
  disabled,
  onToggle,
}: {
  folder: DriveFolder
  selected: ReadonlyMap<string, DriveSyncFolder>
  disabled: boolean
  onToggle: (folder: DriveFolder, checked: boolean) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const checked = disabled || selected.has(folder.id)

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
            onCheckedChange={(value) => onToggle(folder, value === true)}
          />
          <span className="truncate">{folder.name}</span>
        </label>
      </div>
      {expanded ? (
        <div className="ml-6 mt-1">
          <DriveFolderBranch
            parentId={folder.id}
            selected={selected}
            disabled={disabled || selected.has(folder.id)}
            onToggle={onToggle}
          />
        </div>
      ) : null}
    </li>
  )
}

function foldersById(folders: readonly DriveSyncFolder[]) {
  return new Map(folders.map((folder) => [folder.folderId, folder]))
}

function mergeFolders(
  loaded: readonly DriveFolder[],
  page: readonly DriveFolder[],
) {
  const seen = new Set(loaded.map((folder) => folder.id))
  return [...loaded, ...page.filter((folder) => !seen.has(folder.id))]
}
