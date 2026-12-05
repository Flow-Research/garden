import { DateTime, Option, Schema } from 'effect'
import { describe, expect, it } from 'vitest'
import {
  Kind,
  NewBrainItemForWrite,
  WorkspaceId,
  readBrainItemTypeFields,
} from '../src/domain/items.ts'

const baseItem = {
  tenantId: WorkspaceId.make('workspace-1'),
  kind: Kind.make('note'),
  label: 'Typed item',
  origin: {
    actor: { _tag: 'Human' as const, userId: 'user-1' },
    at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
  },
}

describe('Brain item types', () => {
  it('allows untyped notes without task fields', () => {
    expect(
      Option.isSome(Schema.decodeUnknownOption(NewBrainItemForWrite)(baseItem)),
    ).toBe(true)
  })

  it('allows task status and agent assignee on tasks', () => {
    expect(
      Option.isSome(
        Schema.decodeUnknownOption(NewBrainItemForWrite)({
          ...baseItem,
          type: 'task',
          taskStatus: 'in_review',
          assigneeAgentId: 'agent-1',
        }),
      ),
    ).toBe(true)
  })

  it('rejects unknown semantic types on write', () => {
    expect(
      Option.isSome(
        Schema.decodeUnknownOption(NewBrainItemForWrite)({
          ...baseItem,
          type: 'custom',
        }),
      ),
    ).toBe(false)
  })

  it.each([{ taskStatus: 'todo' }, { assigneeAgentId: 'agent-1' }])(
    'rejects task-only fields on other types: %o',
    (taskFields) => {
      expect(
        Option.isSome(
          Schema.decodeUnknownOption(NewBrainItemForWrite)({
            ...baseItem,
            type: 'document',
            ...taskFields,
          }),
        ),
      ).toBe(false)
    },
  )

  it('treats unknown types and malformed task fields as absent on read', () => {
    expect(
      readBrainItemTypeFields({
        type: 'custom',
        taskStatus: 'todo',
        assigneeAgentId: 'agent-1',
      }),
    ).toEqual({})
    expect(
      readBrainItemTypeFields({
        type: 'task',
        taskStatus: { invalid: true },
        assigneeAgentId: 123,
      }),
    ).toEqual({ type: 'task' })
    expect(
      readBrainItemTypeFields({
        type: 'person',
        taskStatus: 'done',
        assigneeAgentId: 'agent-1',
      }),
    ).toEqual({ type: 'person' })
  })
})
