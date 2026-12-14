import type { BrainItemType } from './items.ts'

export type RelationshipOriginClass = 'garden' | 'source' | 'content'

export type CoreRelationshipDefinition = {
  readonly name: string
  readonly sourceTypes: readonly BrainItemType[]
  readonly targetType: BrainItemType
  readonly originClass: RelationshipOriginClass
}

/** Canonical list of typed relationships that Garden code owns. */
export const CORE_RELATIONSHIPS = [
  {
    name: 'MEMBER_OF',
    sourceTypes: ['person'],
    targetType: 'team',
    originClass: 'garden',
  },
  {
    name: 'ASSIGNED_TO',
    sourceTypes: ['task'],
    targetType: 'person',
    originClass: 'garden',
  },
  {
    name: 'BELONGS_TO',
    sourceTypes: ['task'],
    targetType: 'team',
    originClass: 'garden',
  },
  {
    name: 'SUBTASK_OF',
    sourceTypes: ['task'],
    targetType: 'task',
    originClass: 'garden',
  },
  {
    name: 'PART_OF',
    sourceTypes: ['task'],
    targetType: 'project',
    originClass: 'garden',
  },
  {
    name: 'FOLLOWS_FROM',
    sourceTypes: ['task'],
    targetType: 'decision',
    originClass: 'garden',
  },
  {
    name: 'DECIDED_IN',
    sourceTypes: ['decision'],
    targetType: 'meeting',
    originClass: 'garden',
  },
  {
    name: 'MIRRORS',
    sourceTypes: ['task'],
    targetType: 'task',
    originClass: 'garden',
  },
  {
    name: 'ATTENDED_BY',
    sourceTypes: ['meeting'],
    targetType: 'person',
    originClass: 'source',
  },
  {
    name: 'HAS_NOTES',
    sourceTypes: ['meeting'],
    targetType: 'document',
    originClass: 'source',
  },
  {
    name: 'AUTHORED_BY',
    sourceTypes: ['document'],
    targetType: 'person',
    originClass: 'source',
  },
  {
    name: 'ABOUT',
    sourceTypes: ['meeting', 'decision'],
    targetType: 'project',
    originClass: 'content',
  },
  {
    name: 'DECIDED_BY',
    sourceTypes: ['decision'],
    targetType: 'person',
    originClass: 'content',
  },
] as const satisfies readonly CoreRelationshipDefinition[]

export type CoreRelationshipName = (typeof CORE_RELATIONSHIPS)[number]['name']

export const CORE_RELATIONSHIP_NAMES: readonly CoreRelationshipName[] =
  CORE_RELATIONSHIPS.map(({ name }) => name)

export const isCoreRelationshipName = (
  name: string,
): name is CoreRelationshipName =>
  CORE_RELATIONSHIP_NAMES.some((coreName) => coreName === name)

export const findCoreRelationship = (name: string) =>
  CORE_RELATIONSHIPS.find((relationship) => relationship.name === name)

const sourceTypesInclude = (
  sourceTypes: readonly BrainItemType[],
  itemType: BrainItemType,
) => sourceTypes.some((sourceType) => sourceType === itemType)

/** Returns true when the list covers this type pair in either direction. */
export const isCoreRelationshipTypePair = (
  fromType: BrainItemType,
  toType: BrainItemType,
): boolean =>
  CORE_RELATIONSHIPS.some(
    ({ sourceTypes, targetType }) =>
      (sourceTypesInclude(sourceTypes, fromType) && targetType === toType) ||
      (sourceTypesInclude(sourceTypes, toType) && targetType === fromType),
  )
