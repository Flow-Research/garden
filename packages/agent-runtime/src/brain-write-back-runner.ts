import { Context, Effect, Layer, Schema } from 'effect'
import type { BrainWriteBackRunInput } from './brain-write-back'

type BrainWriteBackFacet = {
  runWriteBack(
    input: BrainWriteBackRunInput,
  ): Promise<{ submissionId: string; status: string }>
  readWriteBackStatus(submissionId: string): Promise<{ status: string | null }>
  readWriteBackOutcome(
    submissionId: string,
  ): Promise<{ ok: boolean; reason?: string }>
}

export class BrainWriteBackRunError extends Schema.TaggedError<BrainWriteBackRunError>()(
  'BrainWriteBackRunError',
  {
    operation: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
    agentId: Schema.optional(Schema.String),
  },
) {}

export interface BrainWriteBackRunnerService {
  readonly submit: (
    input: Omit<BrainWriteBackRunInput, 'agentId'>,
  ) => Effect.Effect<
    {
      readonly agentId: string
      readonly submissionId: string
      readonly status: string
    },
    BrainWriteBackRunError
  >
  readonly finish: (
    input: Pick<BrainWriteBackRunInput, 'runKind' | 'runId'> & {
      readonly submissionId: string
    },
  ) => Effect.Effect<{ readonly status: string | null }, BrainWriteBackRunError>
  readonly readWriteBackOutcome: (
    input: Pick<BrainWriteBackRunInput, 'runKind' | 'runId'> & {
      readonly submissionId: string
    },
  ) => Effect.Effect<
    { readonly ok: boolean; readonly reason?: string },
    BrainWriteBackRunError
  >
}

export class BrainWriteBackRunner extends Context.Service<
  BrainWriteBackRunner,
  BrainWriteBackRunnerService
>()('@garden/agent-runtime/BrainWriteBackRunner') {}

export type BrainWriteBackRunnerDependencies = {
  readonly authorize: (workspaceId: string) => Promise<void>
  readonly resolveAgentId: () => Promise<string>
  readonly acquire: (facetName: string) => Promise<BrainWriteBackFacet>
  readonly release: (facetName: string) => Promise<void>
  readonly onStarted: (input: {
    agentId: string
    runId: string
    workspaceId: string
  }) => void
  readonly onCleanupFailure: (input: { runId: string; cause: unknown }) => void
}

const facetNameOf = (
  input: Pick<BrainWriteBackRunInput, 'runKind' | 'runId'>,
): string => `${input.runKind}:${input.runId}`

/**
 * Owns authorization, the write-back facet, and its reclamation. `submit`
 * starts one idempotent write-back turn and returns while it runs; `finish`
 * reads how it ended and releases the facet. Splitting them lets RunWorkflow
 * wait for the turn the way it waits for run turns, so a retried step
 * reattaches to the same submission instead of starting a second pass. The
 * facet is per run, so a later attempt acquires a fresh one.
 */
export const makeBrainWriteBackRunnerLayer = (
  dependencies: BrainWriteBackRunnerDependencies,
): Layer.Layer<BrainWriteBackRunner> => {
  const operation = <A>(
    name: string,
    run: () => Promise<A>,
    agentId?: string,
  ): Effect.Effect<A, BrainWriteBackRunError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        new BrainWriteBackRunError({
          operation: name,
          message: `Brain write-back failed to ${name}.`,
          cause,
          ...(agentId === undefined ? {} : { agentId }),
        }),
    })

  const submit = Effect.fn('BrainWriteBackRunner.submit')(function* (
    input: Omit<BrainWriteBackRunInput, 'agentId'>,
  ) {
    yield* operation('authorize workspace access', () =>
      dependencies.authorize(input.workspaceId),
    )
    const agentId = yield* operation('resolve runtime agent', () =>
      dependencies.resolveAgentId(),
    )
    yield* Effect.sync(() => {
      dependencies.onStarted({
        agentId,
        runId: input.runId,
        workspaceId: input.workspaceId,
      })
    })
    const facet = yield* operation(
      'acquire write-back facet',
      () => dependencies.acquire(facetNameOf(input)),
      agentId,
    )
    const submitted = yield* operation(
      'submit write-back turn',
      () => facet.runWriteBack({ ...input, agentId }),
      agentId,
    )
    return { agentId, ...submitted }
  })

  const finish = Effect.fn('BrainWriteBackRunner.finish')(function* (
    input: Pick<BrainWriteBackRunInput, 'runKind' | 'runId'> & {
      readonly submissionId: string
    },
  ) {
    const facetName = facetNameOf(input)
    const facet = yield* operation('acquire write-back facet', () =>
      dependencies.acquire(facetName),
    )
    return yield* operation('read write-back status', () =>
      facet.readWriteBackStatus(input.submissionId),
    ).pipe(
      Effect.ensuring(
        operation('release write-back facet', () =>
          dependencies.release(facetName),
        ).pipe(
          Effect.catch((failure) =>
            Effect.sync(() => {
              dependencies.onCleanupFailure({
                runId: input.runId,
                cause: failure.cause,
              })
            }),
          ),
        ),
      ),
    )
  })

  const readWriteBackOutcome = Effect.fn(
    'BrainWriteBackRunner.readWriteBackOutcome',
  )(function* (
    input: Pick<BrainWriteBackRunInput, 'runKind' | 'runId'> & {
      readonly submissionId: string
    },
  ) {
    const facetName = facetNameOf(input)
    const facet = yield* operation('acquire write-back facet', () =>
      dependencies.acquire(facetName),
    )
    return yield* operation('read write-back outcome', () =>
      facet.readWriteBackOutcome(input.submissionId),
    ).pipe(
      Effect.ensuring(
        operation('release write-back facet', () =>
          dependencies.release(facetName),
        ).pipe(
          Effect.catch((failure) =>
            Effect.sync(() => {
              dependencies.onCleanupFailure({
                runId: input.runId,
                cause: failure.cause,
              })
            }),
          ),
        ),
      ),
    )
  })

  return Layer.succeed(
    BrainWriteBackRunner,
    BrainWriteBackRunner.of({ submit, finish, readWriteBackOutcome }),
  )
}
