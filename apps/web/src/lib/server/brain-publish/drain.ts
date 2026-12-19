import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Effect, Exit } from 'effect'
import type { BrainShape } from '@garden/brain/services/brain'
import type { Db } from '@/lib/server/db'
import { publishBrainDecision } from './publish'

export const BRAIN_PUBLISH_DEFAULTS = {
  batchSize: 25,
  leaseSeconds: 600,
} as const

type ClaimedJob = { id: string; leaseToken: string }

const claimJobs = async (db: Db, token: string): Promise<ClaimedJob[]> => {
  const result = await db.execute<{ id: string }>(sql`
    with due as (
      select id from public.brain_publish_job
      where status = 'pending' and next_attempt_at <= now()
        and (lease_until is null or lease_until < now())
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

const releaseJob = async (db: Db, job: ClaimedJob, retry: boolean) => {
  await db.execute(sql`
    update public.brain_publish_job
    set status = ${retry ? sql`'pending'` : sql`status`},
        lease_until = null, lease_token = null
      ${retry ? sql`, next_attempt_at = now() + interval '5 minutes'` : sql``}
    where id = ${job.id} and lease_token = ${job.leaseToken}
  `)
}

/** Claims and publishes one due batch; unfinished jobs remain eligible for retry. */
export const drainBrainPublishJobs = async (input: {
  db: Db
  brain: BrainShape
}): Promise<{ claimed: number; published: number }> => {
  const token = randomUUID()
  const jobs = await claimJobs(input.db, token)
  let published = 0
  for (const job of jobs) {
    const result = await Effect.runPromiseExit(
      Effect.promise(() =>
        publishBrainDecision({
          ...input,
          jobId: job.id,
          leaseToken: job.leaseToken,
        }),
      ),
    )
    const succeeded = Exit.isSuccess(result) && result.value === 'published'
    if (succeeded) published += 1
    await releaseJob(input.db, job, !succeeded)
  }
  return { claimed: jobs.length, published }
}
