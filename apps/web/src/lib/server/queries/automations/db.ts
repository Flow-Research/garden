import type { Db } from '@/lib/server/db'

/** Request Db or a client from `db.transaction` (e.g. writeWithScheduleSync). */
export type AutomationsQueryDb =
  | Db
  | Parameters<Parameters<Db['transaction']>[0]>[0]
