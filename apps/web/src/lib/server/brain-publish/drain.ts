import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { BrainShape } from '@garden/brain/services/brain'
import type { Db } from '@/lib/server/db'
import { publishApprovedProposal } from './publish'

export const BRAIN_PUBLISH_DEFAULTS = {
  batchSize: 25,
  leaseSeconds: 600,
} as const

type ClaimedJob = { id: string; leaseToken: string }

const claimJobs = async (
  db: Db,
  token: string,
  workspaceId?: string,
): Promise<ClaimedJob[]> => {
  const result = await db.execute<{ id: string }>(sql`
    with due as (
      select id from public.brain_publish_job
      where status = 'pending' and next_attempt_at <= now()
        and (lease_until is null or lease_until < now())
      ${workspaceId === undefined ? sql`` : sql`and workspace_id = ${workspaceId}`}
      order by next_attempt_at limit ${BRAIN_PUBLISH_DEFAULTS.batchSize}
      for update skip locked
    )
    update public.brain_publish_job job
    set lease_until = now() + make_interval(secs => ${BRAIN_PUBLISH_DEFAULTS.leaseSeconds}),
        lease_token = ${token}, attempts = job.attempts + 1
    from due where job.id = due.id returning job.id
  `)
  return result.rows.map((row) => ({ id: row.id, leaseToken: token }))
}

/** Claims and publishes one due batch; unfinished jobs remain eligible for retry. */
export const drainBrainPublishJobs = async (input: {
  db: Db
  brain: BrainShape
  workspaceId?: string
}): Promise<{ claimed: number; published: number }> => {
  const token = randomUUID()
  const jobs = await claimJobs(input.db, token, input.workspaceId)
  let published = 0
  for (const job of jobs) {
    const result = await publishApprovedProposal({
      ...input,
      jobId: job.id,
      leaseToken: job.leaseToken,
    })
    if (result === 'published') published += 1
  }
  return { claimed: jobs.length, published }
}
