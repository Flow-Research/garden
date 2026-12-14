import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  type S3Client,
} from '@aws-sdk/client-s3'

/** Counts every object in an eval bucket. */
export async function countObjects(client: S3Client, bucket: string) {
  let count = 0
  let token: string | undefined
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    )
    count += page.Contents?.length ?? 0
    if (
      page.IsTruncated &&
      (!page.NextContinuationToken || page.NextContinuationToken === token)
    ) {
      throw new Error('R2 did not advance the listing.')
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (token)
  return count
}

/** Empties one eval bucket, including objects with no workspace prefix. */
export async function emptyBucket(client: S3Client, bucket: string) {
  // List from the start after each deletion to avoid moving a key past a continuation boundary.
  while (true) {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket }))
    const objects = page.Contents ?? []
    if (objects.length === 0 && !page.IsTruncated) return
    if (objects.length === 0 || objects.some(({ Key }) => !Key)) {
      throw new Error('R2 returned an incomplete object listing.')
    }
    const result = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: objects.map(({ Key }) => ({ Key })), Quiet: true },
      }),
    )
    if (result.Errors?.length)
      throw new Error('R2 did not delete every object.')
  }
}
