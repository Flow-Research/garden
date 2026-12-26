import { deploymentTargets } from '../../../deploy-targets.mjs'
import type { EvalDatabaseIdentity } from './database-identity.ts'

/** The eval deploy target. Bucket names and the database identity come from here, never from the environment. */
export const evalTarget = deploymentTargets.eval

/** The pinned eval database identity from `deploy-targets.mjs`. */
export function evalDatabaseIdentity(): EvalDatabaseIdentity {
  return {
    hosts: evalTarget.neonHosts ?? [],
    databaseName: evalTarget.neonDatabaseName ?? '',
  }
}
