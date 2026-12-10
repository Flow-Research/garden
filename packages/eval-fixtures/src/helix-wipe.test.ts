import { Client } from '@helix-db/helix-db'
import { afterEach, expect, it, vi } from 'vitest'
import { dropAllHelix, readHelixMarkers } from './helix-wipe.ts'

afterEach(() => vi.unstubAllGlobals())

function fakeHelix(countEdges: number) {
  const calls: { name: string; body: string; durable: string | null }[] = []
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    const body = String(request.body)
    const { query_name: name } = JSON.parse(body)
    calls.push({
      name,
      body,
      durable: new Headers(request.headers).get('x-helix-await-durable'),
    })
    if (name === 'eval.read_marker') {
      return Response.json({
        marker: [{ target: 'eval', marker_id: 'garden-eval-helix-v1' }],
      })
    }
    return Response.json({
      count: name === 'eval.count_edges' ? countEdges : 0,
    })
  })
  return { client: new Client('https://helix.example.test'), calls }
}

it('waits for edge writes and confirms no edges remain before dropping data nodes', async () => {
  const { client, calls } = fakeHelix(0)
  await dropAllHelix(client)
  await expect(readHelixMarkers(client)).resolves.toHaveLength(1)
  const dropped = calls.filter(({ name }) => name.startsWith('eval.drop_'))
  const edgeWrites = dropped.filter(({ name }) => name === 'eval.drop_edges')
  const nodeWrites = dropped.filter(({ name }) => name === 'eval.drop_nodes')

  expect(edgeWrites.length).toBeGreaterThan(0)
  expect(nodeWrites).toHaveLength(3)
  expect(dropped).toEqual([...edgeWrites, ...nodeWrites])
  expect(dropped.every(({ durable }) => durable === 'true')).toBe(true)
  expect(nodeWrites.every(({ body }) => !body.includes('eval_target'))).toBe(
    true,
  )
})

it('leaves nodes untouched if an unrecognized edge survives the wipe', async () => {
  const { client, calls } = fakeHelix(1)
  await expect(dropAllHelix(client)).rejects.toThrow('still contains edges')
  expect(calls.some(({ name }) => name === 'eval.drop_nodes')).toBe(false)
})
