import {
  DeleteObjectsCommand,
  type ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3'
import { describe, expect, it } from 'vitest'
import { countObjects, emptyBucket } from './reset-r2.ts'

type Command = ListObjectsV2Command | DeleteObjectsCommand

/** An in-memory bucket that pages listings like R2's S3 API. */
function fakeR2(keys: string[], pageSize = 2, failDelete = false) {
  const objects = new Map([['garden-files-eval', new Set(keys)]])
  const sent: Command[] = []
  const client = {
    send: async (command: Command) => {
      sent.push(command)
      const bucket = objects.get(command.input.Bucket ?? '')
      if (!bucket) throw new Error('unexpected bucket')
      if (command instanceof DeleteObjectsCommand) {
        if (failDelete) return { Errors: [{ Key: 'a' }] }
        for (const { Key } of command.input.Delete?.Objects ?? [])
          bucket.delete(Key ?? '')
        return {}
      }
      const all = [...bucket].sort()
      const start = Number(command.input.ContinuationToken ?? 0)
      const page = all.slice(start, start + pageSize)
      const next = start + pageSize
      return {
        Contents: page.map((Key) => ({ Key })),
        IsTruncated: next < all.length,
        NextContinuationToken: next < all.length ? String(next) : undefined,
      }
    },
  }
  return { client: client as Pick<S3Client, 'send'> as S3Client, sent, objects }
}

describe('eval R2 reset', () => {
  const keys = [
    'ws-a/file',
    'ws-b/file',
    'no-workspace-key',
    'blob/1',
    'blob/2',
  ]

  it('counts objects across listing pages', async () => {
    const { client } = fakeR2(keys)
    expect(await countObjects(client, 'garden-files-eval')).toBe(5)
  })

  it('empties the whole bucket, including keys without a workspace prefix', async () => {
    const { client, objects, sent } = fakeR2(keys)
    await emptyBucket(client, 'garden-files-eval')
    expect(objects.get('garden-files-eval')?.size).toBe(0)
    expect(
      sent.every(({ input }) => input.Bucket === 'garden-files-eval'),
    ).toBe(true)
  })

  it('stops when R2 reports a failed delete', async () => {
    const { client } = fakeR2(keys, 2, true)
    await expect(emptyBucket(client, 'garden-files-eval')).rejects.toThrow(
      'did not delete every object',
    )
  })
})
