import type { QueryRequest } from '@helix-db/helix-db'

export declare const FILE_STORAGE_LABEL: string
export declare const buildReadQuery: () => QueryRequest
export declare const buildUpdateQuery: (
  itemIds: readonly (number | bigint)[],
) => QueryRequest
