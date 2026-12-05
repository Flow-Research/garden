import { and, eq } from 'drizzle-orm'
import { schema, type Db } from '@/lib/server/db'

export type ConnectedGitHubInstallation = {
  id: string
  installationId: string
}

/**
 * Connected GitHub App installation for a workspace, if any. Used by the
 * install redirect to skip a fresh App install when one is already linked.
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

/** Marks one installation row degraded after GitHub returns 404 for it. */
export async function setGitHubInstallationStatusById(
  db: Db,
  input: { installationRowId: string; status: string },
) {
  await db
    .update(schema.githubAppInstallation)
    .set({ status: input.status, updatedAt: new Date() })
    .where(eq(schema.githubAppInstallation.id, input.installationRowId))
}

/**
 * Marks every installation row for a workspace with the given status. Used
 * when capability sync fails after a successful App callback.
 */
export async function setGitHubInstallationStatusByWorkspace(
  db: Db,
  input: { workspaceId: string; status: string },
) {
  await db
    .update(schema.githubAppInstallation)
    .set({ status: input.status, updatedAt: new Date() })
    .where(eq(schema.githubAppInstallation.workspaceId, input.workspaceId))
}
