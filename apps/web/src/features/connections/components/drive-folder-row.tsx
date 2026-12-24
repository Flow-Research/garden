import { useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { Checkbox } from '@garden/ui/components/ui/checkbox'
import type {
  DriveFolder,
  DriveFolderFile,
  DriveSyncFolder,
} from '@/lib/api/drive-sync'

export type FolderToggle = (
  folder: DriveFolder,
  checked: boolean,
  topLevelFolderId: string,
) => void

export function DriveFolderRow({
  folder,
  selected,
  nestedTopLevelIds,
  topLevelFolderId,
  disabled,
  locked,
  onToggle,
  children,
}: {
  folder: DriveFolder
  selected: ReadonlyMap<string, DriveSyncFolder>
  nestedTopLevelIds: ReadonlySet<string>
  topLevelFolderId: string
  disabled: boolean
  locked: boolean
  onToggle: FolderToggle
  children: ReactNode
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
            disabled={disabled || locked}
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
      {expanded ? <div className="ml-6 mt-1">{children}</div> : null}
    </li>
  )
}

export function DriveFolderFileRow({ file }: { file: DriveFolderFile }) {
  return (
    <li className="flex items-center gap-2 py-0.5 pl-7 text-sm text-muted-foreground">
      <span className="min-w-0 flex-1 truncate">{file.name}</span>
      <span className="shrink-0 text-xs">
        {file.copyable ? 'Copies' : 'Skipped'}
      </span>
    </li>
  )
}
