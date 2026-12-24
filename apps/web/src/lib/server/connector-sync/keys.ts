/** Brain key for one member's private C6 copy of a connector item. */
export const connectorSyncBrainKey = (
  connector: string,
  userId: string,
  itemId: string,
) => `c6:${connector}:${userId}:${itemId}`
