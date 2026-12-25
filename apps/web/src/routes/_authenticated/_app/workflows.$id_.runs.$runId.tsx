import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { AutomationRunPage } from '@/features/automations'
import { useWorkspaceStore } from '@garden/app-state/workspace'

export const Route = createFileRoute(
  '/_authenticated/_app/workflows/$id_/runs/$runId',
)({
  component: AutomationRunRoute,
})

function AutomationRunRoute() {
  const params = Route.useParams()
  const navigate = useNavigate()
  const workspaceId = useWorkspaceStore((state) => state.workspace?.id ?? null)

  if (!workspaceId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        Workspace not found
      </div>
    )
  }

  return (
    <AutomationRunPage
      automationId={params.id}
      runId={params.runId}
      onBack={() => {
        void navigate({ to: '/workflows/$id', params: { id: params.id } })
      }}
    />
  )
}
