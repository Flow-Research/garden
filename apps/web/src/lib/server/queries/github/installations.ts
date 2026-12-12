import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type ConnectedGitHubInstallation = {
  id: string
  installationId: string
}

/**
 * Connected GitHub App installation for a workspace, if any. Used by the
 * install redirect to skip a fresh App install when one is already linked.
 * Status writes go through `updateGithubInstallationStatus` in
 * `queries/connections` so install, setup, and Connections share one update.
 */
export async function getConnectedGitHubInstallation(
  db: Db,
  workspaceId: string,
): Promise<ConnectedGitHubInstallation | null> {
  const [installation] = await db
    .select({
      id: schema.githubAppInstallation.id,
      installationId: schema.githubAppInstallation.installationId,
    })
    .from(schema.githubAppInstallation)
    .where(
      and(
        eq(schema.githubAppInstallation.workspaceId, workspaceId),
        eq(schema.githubAppInstallation.status, 'connected'),
      ),
    )
    .limit(1)

  return installation ?? null
}
