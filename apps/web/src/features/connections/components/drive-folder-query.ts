import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import {
  getDriveSyncSelection,
  listDriveFolders,
  type DriveSyncFolder,
} from '@/lib/api/drive-sync'

export const driveSyncKeys = {
  selection: (wsId: string) => ['workspaces', wsId, 'drive-sync'] as const,
  folders: (wsId: string, parentId: string) =>
    ['workspaces', wsId, 'drive-sync', 'folders', parentId] as const,
}

export function driveSyncSelectionOptions(wsId: string) {
  return queryOptions({
    queryKey: driveSyncKeys.selection(wsId),
    queryFn: getDriveSyncSelection,
  })
}

export function driveFolderContentsOptions(wsId: string, parentId: string) {
  return infiniteQueryOptions({
    queryKey: driveSyncKeys.folders(wsId, parentId),
    queryFn: ({ pageParam }) =>
      listDriveFolders({
        parentId,
        ...(pageParam === undefined ? {} : { pageToken: pageParam }),
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextPageToken,
    refetchOnMount: 'always',
  })
}

export function foldersById(folders: readonly DriveSyncFolder[]) {
  return new Map(folders.map((folder) => [folder.folderId, folder]))
}

/** Keeps unsaved checks and applies the latest saved ancestry for markers. */
export function withSavedAncestry(
  selected: ReadonlyMap<string, DriveSyncFolder>,
  savedFolders: readonly DriveSyncFolder[],
) {
  const saved = foldersById(savedFolders)
  const next = new Map(selected)
  for (const [folderId, folder] of selected) {
    const latest = saved.get(folderId)
    if (latest?.topLevelFolderId === undefined) continue
    next.set(folderId, {
      ...folder,
      topLevelFolderId: latest.topLevelFolderId,
    })
  }
  return next
}

export function nestedTopLevelFolderIds(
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
