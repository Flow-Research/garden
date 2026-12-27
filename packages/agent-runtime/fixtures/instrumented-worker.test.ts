import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  finishCaseDirectory,
  missingNativeBoundaries,
  tempFolderPlan,
} from './instrumented-worker'

describe('native coverage receipt integrity', () => {
  const expected = [
    { role: 'issue', runId: 'resumed', invocation: '0:start', count: 1 },
    { role: 'issue', runId: 'resumed', invocation: '1:resume', count: 1 },
    { role: 'writeback', runId: 'resumed', invocation: 'writeback', count: 1 },
    { role: 'issue', runId: 'later', invocation: '0:start', count: 1 },
    { role: 'writeback', runId: 'later', invocation: 'writeback', count: 1 },
  ]
  const receipts = expected.map(({ role, runId, invocation }, index) => ({
    role,
    runId,
    invocation,
    isolate: 'native-isolate',
    sequence: index + 1,
  }))

  it('accepts all declared turn and completion receipts', () => {
    expect(missingNativeBoundaries(receipts, expected)).toEqual([])
  })

  it('detects a dropped writeback receipt despite another run with that role', () => {
    const dropped = receipts.filter(
      ({ role, runId }) => role !== 'writeback' || runId !== 'later',
    )
    expect(missingNativeBoundaries(dropped, expected)).toEqual([expected[4]])
  })

  it('does not count duplicate log delivery as the missing resumed turn', () => {
    const duplicate = [
      ...receipts.filter((receipt) => receipt.invocation !== '1:resume'),
      receipts[0]!,
    ]
    expect(missingNativeBoundaries(duplicate, expected)).toEqual([expected[1]])
  })

  it('does not count a genuine retried start as the missing resumed turn', () => {
    const retry = [
      ...receipts.filter((receipt) => receipt.invocation !== '1:resume'),
      { ...receipts[0]!, sequence: 99 },
    ]
    expect(missingNativeBoundaries(retry, expected)).toEqual([expected[1]])
  })
  it('requires every explicit repeated writeback, without counting duplicate delivery', () => {
    const boundary = {
      role: 'BrainWriteBackSubAgent.runWriteBack',
      runId: 'same-run',
      invocation: 'runWriteBack',
      count: 2,
    }
    const first = { ...boundary, isolate: 'one', sequence: 1 }
    expect(missingNativeBoundaries([first, first], [boundary])).toEqual([
      boundary,
    ])
    expect(
      missingNativeBoundaries([first, { ...first, sequence: 2 }], [boundary]),
    ).toEqual([])
  })
  it('requires automation resume independently from its start or issue completion', () => {
    const boundary = {
      role: 'AutomationRunSubAgent.executeWorkflowTurn',
      runId: 'automation',
      invocation: '1:resume',
      count: 1,
    }
    const start = {
      ...boundary,
      invocation: '0:start',
      isolate: 'one',
      sequence: 1,
    }
    expect(
      missingNativeBoundaries(
        [
          start,
          {
            ...start,
            role: 'IssueRunSubAgent.executeWorkflowTurn',
            invocation: '1:resume',
            sequence: 2,
          },
        ],
        [boundary],
      ),
    ).toEqual([boundary])
    expect(
      missingNativeBoundaries(
        [{ ...start, invocation: '1:resume' }],
        [boundary],
      ),
    ).toEqual([])
  })
})

describe('temp folder plan', () => {
  it('removes a passed case when keeping is off', () => {
    expect(tempFolderPlan(false, false)).toEqual({
      caseFolder: 'remove',
      bundleFolder: 'remove',
    })
  })

  it('removes a passed case even when keeping is on', () => {
    expect(tempFolderPlan(false, true)).toEqual({
      caseFolder: 'remove',
      bundleFolder: 'remove',
    })
  })

  it('removes a failed case when keeping is off', () => {
    expect(tempFolderPlan(true, false)).toEqual({
      caseFolder: 'remove',
      bundleFolder: 'remove',
    })
  })

  it('keeps a failed case and its bundle when keeping is on', () => {
    expect(tempFolderPlan(true, true)).toEqual({
      caseFolder: 'keep',
      bundleFolder: 'keep',
    })
  })
})

describe.skipIf(process.env.GARDEN_ITEST_KEEP_TMP === '1')(
  'case folder on disk',
  () => {
    it('removes a failed case folder and its contents', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'garden-g06-case-'))
      await mkdir(join(directory, 'nested'))
      await writeFile(join(directory, 'nested', 'log.txt'), 'case output')

      await finishCaseDirectory(directory, true)

      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' })
    })
  },
)
