import { describe, expect, it } from 'vitest'
import { isProjectReferenceError } from './workspace-refs'

describe('project reference errors', () => {
  it('recognizes only project foreign key errors through nested causes', () => {
    expect(
      isProjectReferenceError({
        cause: { code: '23503', constraint: 'issue_project_workspace_fk' },
      }),
    ).toBe(true)
    expect(
      isProjectReferenceError({
        code: '23503',
        constraint: 'automation_project_workspace_fk',
      }),
    ).toBe(true)
    expect(
      isProjectReferenceError({
        code: '23503',
        constraint: 'issue_team_workspace_fk',
      }),
    ).toBe(false)
    expect(
      isProjectReferenceError({
        code: '23505',
        constraint: 'issue_project_workspace_fk',
      }),
    ).toBe(false)
    const cyclic: { cause?: unknown } = {}
    cyclic.cause = cyclic
    expect(isProjectReferenceError(cyclic)).toBe(false)
  })
})
