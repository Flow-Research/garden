import { Result, TaggedError } from 'better-result'
import { workspaceRoleHasPermission } from '@/lib/auth/instance'
import { and, eq, sql } from 'drizzle-orm'
import { getAgentByName } from 'agents'
import { z } from 'zod'
import type { AgentDO } from '@garden/agent-runtime'
import { bindExistingCapabilitiesToAgent } from '@/lib/server/queries/agents'
import { getDb, requireReturnedRow, schema, type Db } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import { DEFAULT_AGENT_PERMISSIONS } from '@garden/core/agents/permissions'
import { disposeRpcResult } from '@garden/app-state/platform/rpc'

type AgentRuntimeStub = DurableObjectStub<AgentDO>

const AGENT_ROUTING_RETRY = { maxAttempts: 3 }

/**
 * Resolves Garden's AgentDO stub with the SDK's bounded routing retry. The
 * upgraded Agents SDK documents retry support for transient Durable Object
 * routing failures, so all chat-thread server RPC helpers share it instead of
 * each route choosing its own retry shape.
 */
async function getAgentRuntimeStub(
  hostName: string,
): Promise<AgentRuntimeStub> {
  return getAgentByName(appEnv.AgentDO, hostName, {
    routingRetry: AGENT_ROUTING_RETRY,
  })
}

async function callChatThreadRuntime<T>(
  input: { hostName: string; threadId: string },
  call: (stub: AgentRuntimeStub, threadId: string) => T | Promise<T>,
): Promise<Awaited<T>> {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(await call(stub, input.threadId))
}

export class DefaultAgentRecoveryError extends TaggedError(
  'DefaultAgentRecoveryError',
)<{
  status: 403 | 503
  message: string
  cause?: unknown
}>() {}

/** Workspace bootstrap and fallback recovery must use the same lock. */
export async function lockDefaultAgentProvisioning(
  db: Pick<Db, 'execute'>,
  workspaceId: string,
) {
  await db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`default-agent:${workspaceId}`}, 0))`,
  )
}

/** Resolves a default for a current member; only an agent manager can repair it. */
export async function ensureAgentRow(input: {
  workspaceId: string
  ownerUserId: string
  db?: Db
}) {
  const result = await Result.tryPromise({
    try: async () => {
      const db = input.db ?? (await getDb(appEnv))
      return db.transaction(async (tx) => {
        await lockDefaultAgentProvisioning(tx, input.workspaceId)
        // Hold membership stable through the repair, including grant writes.
        const [membership] = await tx
          .select({ role: schema.member.role })
          .from(schema.member)
          .where(
            and(
              eq(schema.member.organizationId, input.workspaceId),
              eq(schema.member.userId, input.ownerUserId),
            ),
          )
          .for('share')
        if (!membership)
          return Result.err(
            new DefaultAgentRecoveryError({
              status: 403,
              message: 'Workspace access denied',
            }),
          )

        const [existingAgent] = await tx
          .select()
          .from(schema.agent)
          .where(
            and(
              eq(schema.agent.workspaceId, input.workspaceId),
              eq(schema.agent.isDefault, true),
            ),
          )
        if (existingAgent) return Result.ok(existingAgent)
        if (
          !workspaceRoleHasPermission(membership.role, {
            agent: ['create', 'update', 'delete'],
          })
        ) {
          return Result.err(
            new DefaultAgentRecoveryError({
              status: 403,
              message:
                'Workspace default agent requires an owner or admin to repair setup',
            }),
          )
        }

        const agentId = crypto.randomUUID()
        const createdAgent = requireReturnedRow(
          await tx
            .insert(schema.agent)
            .values({
              id: agentId,
              workspaceId: input.workspaceId,
              ownerUserId: input.ownerUserId,
              name: 'Garden',
              roleTitle: null,
              isDefault: true,
              status: 'active',
              hostName: agentId,
              permissions: DEFAULT_AGENT_PERMISSIONS,
            })
            .returning(),
          'default agent',
        )
        await bindExistingCapabilitiesToAgent({
          db: tx,
          agentId,
          grantedBy: input.ownerUserId,
        })
        return Result.ok(createdAgent)
      })
    },
    catch: (cause) =>
      new DefaultAgentRecoveryError({
        status: 503,
        message: 'Workspace default agent recovery is unavailable',
        cause,
      }),
  })
  return result.isErr() ? Result.err(result.error) : result.value
}

export async function ensureChatThreadAgent(input: {
  threadId: string
  hostName: string
}) {
  await callChatThreadRuntime(input, (stub, threadId) =>
    stub.ensureThread(threadId),
  )
}

export async function ensureChatThreadAgents(
  threads: Array<{
    id: string
    hostName: string
  }>,
) {
  await Promise.all(
    threads.map((thread) =>
      ensureChatThreadAgent({
        threadId: thread.id,
        hostName: thread.hostName,
      }),
    ),
  )
}

export async function deleteChatThreadAgent(input: {
  threadId: string
  hostName: string
}) {
  await callChatThreadRuntime(input, (stub, threadId) =>
    stub.deleteThread(threadId),
  )
}

export async function pauseChatThreadAgent(input: {
  threadId: string
  hostName: string
}) {
  await callChatThreadRuntime(input, (stub, threadId) =>
    stub.pauseThread(threadId),
  )
}

export async function refreshChatThreadPromptConfig(input: {
  threadId: string
  hostName: string
}) {
  await callChatThreadRuntime(input, (stub, threadId) =>
    stub.refreshThreadPrompt(threadId),
  )
}

/** Reads the model and trace IDs of an authorized assistant reply. */
export function getChatThreadAssistantReplyAttribution(input: {
  threadId: string
  hostName: string
  messageId: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.getThreadAssistantReplyAttribution(threadId, input.messageId),
  )
}

export async function debugChatThreadMeta(input: {
  threadId: string
  hostName: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.debugThreadMeta(threadId),
  )
}

export async function debugChatThreadWorkspace(input: {
  threadId: string
  hostName: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.debugThreadWorkspace(threadId),
  )
}

export async function debugChatThreadSandbox(input: {
  threadId: string
  hostName: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.debugThreadSandbox(threadId),
  )
}

export async function debugChatThreadTools(input: {
  threadId: string
  hostName: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.debugThreadTools(threadId),
  )
}

export async function debugChatThreadPrompt(input: {
  threadId: string
  hostName: string
}) {
  return callChatThreadRuntime(input, (stub, threadId) =>
    stub.debugThreadPrompt(threadId),
  )
}

export async function uploadChatThreadDocument(input: {
  base64: string
  filename: string
  hostName: string
  mediaType?: string | null
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(
    await stub.uploadThreadDocument(input.threadId, {
      base64: input.base64,
      filename: input.filename,
      mediaType: input.mediaType ?? null,
    }),
  )
}

export async function readChatThreadDocumentBytes(input: {
  documentId: string
  hostName: string
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(
    await stub.readThreadDocumentBytes(input.threadId, input.documentId),
  )
}

const chatDocumentVersionBytesSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    base64: z.string(),
    filename: z.string().nullish(),
    file_type: z.string().nullish(),
    media_type: z.string().nullish(),
    version_id: z.string().nullish(),
  }),
  z.object({ ok: z.literal(false), error: z.string().optional() }),
])

export type ChatDocumentVersionBytes = z.infer<
  typeof chatDocumentVersionBytesSchema
>

/**
 * Reads one document version's bytes from the chat thread runtime. The RPC
 * result is validated here instead of cast by each caller: its inferred
 * Cloudflare RPC type is deep enough that casting it at call sites made the
 * compiler hit "type instantiation is excessively deep" (TS2589).
 */
export async function readChatThreadDocumentVersionBytes(input: {
  documentId: string
  hostName: string
  preferPdf?: boolean
  threadId: string
  versionId?: string | null
}): Promise<ChatDocumentVersionBytes> {
  const stub = await getAgentRuntimeStub(input.hostName)
  const result: unknown = disposeRpcResult(
    await stub.readThreadDocumentVersionBytes(input.threadId, {
      documentId: input.documentId,
      preferPdf: input.preferPdf,
      versionId: input.versionId ?? null,
    }),
  )
  return chatDocumentVersionBytesSchema.parse(result)
}

export async function listChatThreadDocumentVersions(input: {
  documentId: string
  hostName: string
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(
    await stub.listThreadDocumentVersions(input.threadId, input.documentId),
  )
}

/** Reads canonical editable document state through its owning chat facet. */
export async function readChatThreadDocumentArtifact(input: {
  documentId: string
  hostName: string
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(
    await stub.readThreadDocumentArtifact(input.threadId, input.documentId),
  )
}

/** Applies one unknown wire command; the Effect engine decodes it at ingress. */
export async function applyChatThreadDocumentArtifactOperation(input: {
  documentId: string
  hostName: string
  operation: unknown
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return disposeRpcResult(
    await stub.applyThreadDocumentArtifactOperation(input.threadId, {
      documentId: input.documentId,
      operation: input.operation,
    }),
  )
}

/**
 * Opens the owning facet's backpressured collaboration stream. Unlike normal
 * RPC payload helpers, this deliberately leaves the returned Web stream live;
 * cancellation propagates through Workers RPC when the HTTP client disconnects.
 */
export async function subscribeChatThreadDocumentArtifact(input: {
  documentId: string
  hostName: string
  threadId: string
}) {
  const stub = await getAgentRuntimeStub(input.hostName)
  return await stub.subscribeThreadDocumentArtifact(
    input.threadId,
    input.documentId,
  )
}
