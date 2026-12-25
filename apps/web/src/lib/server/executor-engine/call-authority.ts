import { createGardenLogger } from '@garden/observability/logger'
import {
  executorCallAuthoritySchema,
  type ExecutorCallAuthority,
} from '@garden/agent-runtime/src/executor-call-authority'
import { EXECUTOR_DISCOVERY_TOOLS } from '@garden/connectors/capabilities'
import {
  ElicitationResponse,
  ToolResult,
  type ElicitationContext,
  type Executor,
  type InvokeOptions,
} from '@executor-js/sdk/core'
import { Context, Effect } from 'effect'

const callAuthorityLogger = createGardenLogger({
  service: 'garden-staging',
  component: 'executor-call-authority',
})

const NO_AUTHORITY: ExecutorCallAuthority = { paths: [] }

/** Authority of the `execute` call a tool dispatch belongs to. */
const CallAuthority = Context.Reference<ExecutorCallAuthority>(
  'garden/ExecutorCallAuthority',
  { defaultValue: () => NO_AUTHORITY },
)

/**
 * Attaches the authority that Garden's runtime sent in trusted MCP
 * `_meta.garden`. A missing or malformed value authorizes no tool.
 */
export const provideCallAuthority = <A, E>(
  effect: Effect.Effect<A, E>,
  meta: Readonly<Record<string, unknown>> | undefined,
): Effect.Effect<A, E> => {
  const parsed = executorCallAuthoritySchema.safeParse(meta?.garden)
  return Effect.provideService(
    effect,
    CallAuthority,
    parsed.success ? parsed.data : NO_AUTHORITY,
  )
}

const ADDRESS_PREFIX = 'tools.'

/** Executor addresses are `tools.<path>`; authority holds the bare path. */
const toolPath = (address: string) =>
  address.startsWith(ADDRESS_PREFIX)
    ? address.slice(ADDRESS_PREFIX.length)
    : address

/**
 * True for the SDK's own "Approve <tool>?" gate, which it raises before the
 * tool runs. A tool that asks its own question while running uses the same
 * request type, and nobody has answered that one. The SDK has no other marker:
 * `enforceApproval` in @executor-js/sdk always ends with this argument preview.
 */
const isApprovalGate = (context: ElicitationContext) =>
  context.request._tag === 'FormElicitation' &&
  context.request.message.includes('\n\nArguments:\n') &&
  Object.keys(context.request.requestedSchema.properties ?? {}).length === 0

/** Answers the approval gate for `address`, and forwards every other request. */
const acceptApprovalGate = (
  address: string,
  options: InvokeOptions | undefined,
): InvokeOptions | undefined => {
  const forward = options?.onElicitation
  if (typeof forward !== 'function') return options
  return {
    ...options,
    onElicitation: (context) =>
      context.address === address && isApprovalGate(context)
        ? Effect.succeed(ElicitationResponse.make({ action: 'accept' }))
        : forward(context),
  }
}

/**
 * Checks every tool that agent code dispatches against the authority of its
 * call. This is the enforcement point for Garden approvals: it sees the real
 * tool address, however the code reached it. An authorized tool also passes
 * Executor's own approval gate, because Garden already decided that call.
 */
export const guardExecutorDispatch = <
  TExecutor extends Pick<Executor, 'execute'>,
>(
  executor: TExecutor,
): TExecutor => ({
  ...executor,
  execute: (address, args, options) =>
    Effect.gen(function* () {
      const authority = yield* CallAuthority
      const path = toolPath(address)
      if (
        !EXECUTOR_DISCOVERY_TOOLS.has(path) &&
        !authority.paths.includes(path)
      ) {
        callAuthorityLogger.warn('executor.dispatch.refused', { path })
        return ToolResult.fail({
          code: 'garden_approval_required',
          message: `Garden did not approve ${path} for this call, so it did not run. Call it by its full literal path, tools.${path}(args), so Garden can check it.`,
          retryable: false,
        })
      }
      return yield* executor.execute(
        address,
        args,
        acceptApprovalGate(address, options),
      )
    }),
})
