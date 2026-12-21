import { defaultTrustLevelForRisk } from '@garden/connectors/capabilities'
import { schema, type Db } from '@/lib/server/db'

/** Seeds default-trust permission grants for every known capability onto an agent. */
export async function bindExistingCapabilitiesToAgent(input: {
  db: Pick<Db, 'select' | 'insert'>
  agentId: string
  grantedBy: string
}) {
  // FOR SHARE pairs with the FOR UPDATE lock taken by capability sync while it
  // resets grants and upserts risk. The caller must already be in a
  // transaction (agent creation is), so this holds until the grants are
  // inserted: either the sync sees this agent's rows, or this read waits for
  // the sync and sees the new risk.
  const capabilities = await input.db
    .select({
      id: schema.capability.id,
      riskClass: schema.capability.riskClass,
    })
    .from(schema.capability)
    .orderBy(schema.capability.id)
    .for('share')

  if (capabilities.length === 0) return

  await input.db
    .insert(schema.permissionGrant)
    .values(
      capabilities.map((capability) => ({
        id: crypto.randomUUID(),
        agentId: input.agentId,
        capabilityId: capability.id,
        trustLevel: defaultTrustLevelForRisk(capability.riskClass),
        grantedBy: input.grantedBy,
        grantedAt: new Date(),
        expiresAt: null,
      })),
    )
    .onConflictDoNothing()
}
