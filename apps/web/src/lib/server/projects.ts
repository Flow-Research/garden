import { and, eq, sql } from 'drizzle-orm'
import { Result, TaggedError } from 'better-result'
import type { z } from 'zod'
import type { Project } from '@garden/core/types/project'
import { schema, type Db } from '@/lib/server/db'
import { listProjectsForViewer } from '@/lib/server/queries/projects'
import { isWorkspaceParticipant } from '@/lib/server/workspace-refs'
import type {
  createProjectBodySchema,
  updateProjectBodySchema,
} from '@/lib/server/validation/projects'

type ProjectViewer = { workspaceId: string; viewerId: string; manager: boolean }
type CreateInput = z.infer<typeof createProjectBodySchema>
type UpdateInput = z.infer<typeof updateProjectBodySchema>
type CreateProjectOutcome =
  | { kind: 'saved'; project: Project }
  | { kind: 'invalid_lead' }
type UpdateProjectOutcome = CreateProjectOutcome | { kind: 'not_found' }

export class ProjectWriteError extends TaggedError('ProjectWriteError')<{
  message: string
  cause: unknown
}>() {}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

async function validLead(
  db: Tx,
  workspaceId: string,
  type: string | null,
  id: string | null,
) {
  if (type === null && id === null) return true
  if ((type !== 'member' && type !== 'agent') || id === null) return false
  return isWorkspaceParticipant(db, workspaceId, { type, id })
}

/** Creates a project after checking its optional workspace lead. */
export async function createProject(
  db: Db,
  viewer: ProjectViewer,
  input: CreateInput,
) {
  return Result.tryPromise({
    try: () =>
      db.transaction(async (tx): Promise<CreateProjectOutcome> => {
        const leadType = input.lead_type ?? null
        const leadId = input.lead_id ?? null
        if (leadType === 'member' && leadId) {
          await tx
            .select({ id: schema.member.id })
            .from(schema.member)
            .where(
              and(
                eq(schema.member.organizationId, viewer.workspaceId),
                eq(schema.member.userId, leadId),
              ),
            )
            .for('share')
        } else if (leadType === 'agent' && leadId) {
          await tx
            .select({ id: schema.agent.id })
            .from(schema.agent)
            .where(
              and(
                eq(schema.agent.workspaceId, viewer.workspaceId),
                eq(schema.agent.id, leadId),
              ),
            )
            .for('share')
        }
        if (!(await validLead(tx, viewer.workspaceId, leadType, leadId)))
          return { kind: 'invalid_lead' }
        const [inserted] = await tx
          .insert(schema.project)
          .values({
            workspaceId: viewer.workspaceId,
            title: input.title,
            description: input.description ?? null,
            icon: input.icon ?? null,
            status: input.status,
            priority: input.priority,
            leadType,
            leadId,
          })
          .returning({ id: schema.project.id })
        if (!inserted) throw new Error('Project insert returned no row')
        const [project] = await listProjectsForViewer(tx, {
          ...viewer,
          projectId: inserted.id,
        })
        if (!project) throw new Error('Created project was not returned')
        return { kind: 'saved', project }
      }),
    catch: (cause) =>
      new ProjectWriteError({ message: 'Project creation failed', cause }),
  })
}

/** Updates a workspace project while keeping its lead type and ID consistent. */
export async function updateProject(
  db: Db,
  viewer: ProjectViewer,
  projectId: string,
  input: UpdateInput,
) {
  return Result.tryPromise({
    try: () =>
      db.transaction(async (tx): Promise<UpdateProjectOutcome> => {
        const [existing] = await tx
          .select()
          .from(schema.project)
          .where(
            and(
              eq(schema.project.id, projectId),
              eq(schema.project.workspaceId, viewer.workspaceId),
            ),
          )
          .for('update')
        if (!existing) return { kind: 'not_found' }
        const leadType =
          input.lead_type === undefined ? existing.leadType : input.lead_type
        const leadId =
          input.lead_id === undefined ? existing.leadId : input.lead_id
        const leadChanged =
          input.lead_type !== undefined || input.lead_id !== undefined
        if (leadChanged && leadType === 'member' && leadId) {
          await tx
            .select({ id: schema.member.id })
            .from(schema.member)
            .where(
              and(
                eq(schema.member.organizationId, viewer.workspaceId),
                eq(schema.member.userId, leadId),
              ),
            )
            .for('share')
        } else if (leadChanged && leadType === 'agent' && leadId) {
          await tx
            .select({ id: schema.agent.id })
            .from(schema.agent)
            .where(
              and(
                eq(schema.agent.workspaceId, viewer.workspaceId),
                eq(schema.agent.id, leadId),
              ),
            )
            .for('share')
        }
        if (
          leadChanged &&
          !(await validLead(tx, viewer.workspaceId, leadType, leadId))
        )
          return { kind: 'invalid_lead' }
        await tx
          .update(schema.project)
          .set({
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.description === undefined
              ? {}
              : { description: input.description }),
            ...(input.icon === undefined ? {} : { icon: input.icon }),
            ...(input.status === undefined ? {} : { status: input.status }),
            ...(input.priority === undefined
              ? {}
              : { priority: input.priority }),
            leadType,
            leadId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.project.id, projectId),
              eq(schema.project.workspaceId, viewer.workspaceId),
            ),
          )
        const [project] = await listProjectsForViewer(tx, {
          ...viewer,
          projectId,
        })
        if (!project) throw new Error('Updated project was not returned')
        return { kind: 'saved', project }
      }),
    catch: (cause) =>
      new ProjectWriteError({ message: 'Project update failed', cause }),
  })
}

/** Deletes a workspace project while retaining its issues and automations. */
export async function deleteProject(
  db: Db,
  workspaceId: string,
  projectId: string,
) {
  return Result.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        const [project] = await tx
          .select({ id: schema.project.id })
          .from(schema.project)
          .where(
            and(
              eq(schema.project.id, projectId),
              eq(schema.project.workspaceId, workspaceId),
            ),
          )
          .for('update')
        if (!project) return { kind: 'not_found' as const }
        await tx
          .update(schema.issue)
          .set({ projectId: null, updatedAt: sql`${schema.issue.updatedAt}` })
          .where(
            and(
              eq(schema.issue.projectId, projectId),
              eq(schema.issue.workspaceId, workspaceId),
            ),
          )
        await tx
          .update(schema.automation)
          .set({
            projectId: null,
            updatedAt: sql`${schema.automation.updatedAt}`,
          })
          .where(
            and(
              eq(schema.automation.projectId, projectId),
              eq(schema.automation.workspaceId, workspaceId),
            ),
          )
        await tx
          .delete(schema.project)
          .where(
            and(
              eq(schema.project.id, projectId),
              eq(schema.project.workspaceId, workspaceId),
            ),
          )
        return { kind: 'deleted' as const }
      }),
    catch: (cause) =>
      new ProjectWriteError({ message: 'Project deletion failed', cause }),
  })
}
