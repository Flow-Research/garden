import { g, Predicate, readBatch, writeBatch } from '@helix-db/helix-db'

export const FILE_STORAGE_LABEL = 'file'

export const buildReadQuery = () =>
  readBatch()
    .varAs(
      'items',
      g().nWithLabel(FILE_STORAGE_LABEL).valueMap(['$id', 'type']),
    )
    .returning(['items'])
    .toQueryRequest({ queryName: 'brain.backfill_document_type.read' })

export const buildUpdateQuery = (itemIds) =>
  writeBatch()
    .varAs(
      'updated',
      g()
        .n(itemIds)
        .where(Predicate.eq('$label', FILE_STORAGE_LABEL))
        .setProperty('type', 'document'),
    )
    .returning(['updated'])
    .toQueryRequest({ queryName: 'brain.backfill_document_type.update' })
