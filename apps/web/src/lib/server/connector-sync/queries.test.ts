import { describe, expect, it } from 'vitest'
import { connectorClaimDecision } from './queries'

describe('connectorClaimDecision', () => {
  it('lets a retry of the current run continue', () => {
    expect(
      connectorClaimDecision({
        currentRunId: 'run-1',
        currentUpdatedAt: new Date(50),
        runId: 'run-1',
        startedAt: 10,
      }),
    ).toBe('claimed')
  })

  it('rejects an older retry after a newer run claimed the row', () => {
    expect(
      connectorClaimDecision({
        currentRunId: 'run-2',
        currentUpdatedAt: new Date(50),
        runId: 'run-1',
        startedAt: 10,
      }),
    ).toBe('superseded')
  })

  it('rejects an older retry after disconnect claimed the row', () => {
    expect(
      connectorClaimDecision({
        currentRunId: 'disconnect:abc',
        currentUpdatedAt: new Date(50),
        runId: 'run-1',
        startedAt: 10,
      }),
    ).toBe('superseded')
  })

  it('lets a newer start take over an older finished run', () => {
    expect(
      connectorClaimDecision({
        currentRunId: 'run-1',
        currentUpdatedAt: new Date(20),
        runId: 'run-2',
        startedAt: 30,
      }),
    ).toBe('claimed')
  })

  it('lets disconnect claim even when its start is older than the row', () => {
    expect(
      connectorClaimDecision({
        currentRunId: 'run-1',
        currentUpdatedAt: new Date(50),
        runId: 'disconnect:abc',
        startedAt: 10,
      }),
    ).toBe('claimed')
  })
})
