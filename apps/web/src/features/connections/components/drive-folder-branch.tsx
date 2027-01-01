import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import type { DriveSyncFolder } from '@/lib/api/drive-sync'
import { driveFolderContentsOptions, driveSyncKeys } from './drive-folder-query'
import {
  DriveFolderFileRow,
  DriveFolderRow,
  type FolderToggle,
} from './drive-folder-row'

export function DriveFolderBranch({
  parentId,
  topLevelFolderId,
  selected,
  nestedTopLevelIds,
  disabled,
  locked,
  onToggle,
}: {
  parentId: string
  topLevelFolderId: string | undefined
  selected: ReadonlyMap<string, DriveSyncFolder>
  nestedTopLevelIds: ReadonlySet<string>
  disabled: boolean
  locked: boolean
  onToggle: FolderToggle
}) {
  const wsId = useWorkspaceId()
  const queryClient = useQueryClient()
  const query = useInfiniteQuery(driveFolderContentsOptions(wsId, parentId))
  const folders = query.data?.pages.flatMap((page) => page.folders) ?? []
  const files = query.data?.pages.flatMap((page) => page.files) ?? []
  const restartListing = () =>
    void queryClient.resetQueries({
      queryKey: driveSyncKeys.folders(wsId, parentId),
    })

  if (query.isPending) {
    return <p className="text-sm text-muted-foreground">Loading folders…</p>
  }
  if (query.isError && folders.length === 0 && files.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Garden could not list Drive folders.{' '}
        <button type="button" className="underline" onClick={restartListing}>
          Retry
        </button>
      </p>
    )
  }
  if (
    folders.length === 0 &&
    files.length === 0 &&
    !query.hasNextPage &&
    !query.isError
  ) {
    return (
      <p className="text-sm text-muted-foreground">
        {parentId === 'root' ? 'Nothing in My Drive.' : 'This folder is empty.'}
      </p>
    )
  }

  return (
    <ul className="space-y-1">
      {folders.map((folder) => (
        <DriveFolderRow
          key={folder.id}
          folder={folder}
          selected={selected}
          nestedTopLevelIds={nestedTopLevelIds}
          topLevelFolderId={topLevelFolderId ?? folder.id}
          disabled={disabled}
          locked={locked}
          onToggle={onToggle}
        >
          <DriveFolderBranch
            parentId={folder.id}
            topLevelFolderId={topLevelFolderId ?? folder.id}
            selected={selected}
            nestedTopLevelIds={nestedTopLevelIds}
            disabled={disabled || selected.has(folder.id)}
            locked={locked}
            onToggle={onToggle}
          />
        </DriveFolderRow>
      ))}
      {files.map((file) => (
        <DriveFolderFileRow key={file.id} file={file} />
      ))}
      {query.isError ? (
        <li className="text-sm text-muted-foreground">
          Garden could not load more Drive folders.{' '}
          <button type="button" className="underline" onClick={restartListing}>
            Reload
          </button>
        </li>
      ) : null}
      {query.hasNextPage && !query.isError ? (
        <li>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Load more
          </Button>
        </li>
      ) : null}
    </ul>
  )
}
