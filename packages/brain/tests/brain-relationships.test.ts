import { describe, expect, it } from 'vitest'
import {
  CORE_RELATIONSHIPS,
  isCoreRelationshipName,
  isCoreRelationshipTypePair,
} from '../src/domain/relationships.ts'
import {
  buildCountLinkNamesQuery,
  countAgentLinkNames,
} from '../scripts/count-link-names.ts'

describe('core relationships', () => {
  it('defines the 13 Garden-owned relationship names once', () => {
    expect(CORE_RELATIONSHIPS).toHaveLength(13)
    expect(isCoreRelationshipName('DECIDED_BY')).toBe(true)
    expect(isCoreRelationshipName('REFERENCES')).toBe(false)
  })

  it('recognizes listed endpoint pairs in either direction', () => {
    expect(isCoreRelationshipTypePair('task', 'project')).toBe(true)
    expect(isCoreRelationshipTypePair('project', 'task')).toBe(true)
    expect(isCoreRelationshipTypePair('document', 'document')).toBe(false)
    expect(isCoreRelationshipTypePair('person', 'project')).toBe(false)
  })
})

describe('agent link name count', () => {
  it('builds a read-only edge query', () => {
    const query = buildCountLinkNamesQuery().toJsonString()
    expect(query).toContain('brain.count_agent_link_names')
    expect(query).toContain('edges_where')
    expect(query).toContain('read')
    expect(query).not.toContain('write')
    expect(query).not.toContain('set_property')
  })

  it('groups agent edges by name and flags reserved names', () => {
    expect(
      countAgentLinkNames([
        {
          name: 'DECIDED_BY',
          origin: { actor: { _tag: 'Agent' } },
        },
        {
          name: 'DECIDED_BY',
          origin: JSON.stringify({ actor: { _tag: 'Agent' } }),
        },
        {
          name: 'REFERENCES',
          origin: { actor: { _tag: 'Agent' } },
        },
        {
          name: 'DECIDED_BY',
          origin: { actor: { _tag: 'Human' } },
        },
      ]),
    ).toEqual([
      { name: 'DECIDED_BY', count: 2, collidesWithCoreRelationship: true },
      { name: 'REFERENCES', count: 1, collidesWithCoreRelationship: false },
    ])
  })
})
