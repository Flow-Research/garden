import { useQuery } from '@tanstack/react-query'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { Button } from '@garden/ui/components/ui/button'
import {
  DriveFolderChoiceForm,
  DriveFolderPickerShell,
} from './drive-folder-choice-form'
import { driveSyncSelectionOptions } from './drive-folder-query'

/** Lets a member choose which personal Drive folders Garden will copy. */
export function DriveFolderPicker() {
  const wsId = useWorkspaceId()
  const selectionQuery = useQuery(driveSyncSelectionOptions(wsId))

  if (selectionQuery.isPending) {
    return (
      <DriveFolderPickerShell>
        <p className="mt-3 text-sm text-muted-foreground">
          Loading folder choice…
        </p>
      </DriveFolderPickerShell>
    )
  }
  if (selectionQuery.isError) {
    return (
      <DriveFolderPickerShell>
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
      </DriveFolderPickerShell>
    )
  }

  return (
    <DriveFolderChoiceForm
      key={selectionQuery.data.folders
        .map((folder) => folder.folderId)
        .sort()
        .join(',')}
      initialFolders={selectionQuery.data.folders}
      savedFolders={selectionQuery.data.folders}
      sync={selectionQuery.data.sync}
    />
  )
}
