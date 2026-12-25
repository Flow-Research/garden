import { z } from 'zod'

/**
 * The tools one Executor `execute` call may dispatch: the literal paths Garden
 * read in its code and cleared by grant or by a person's approval. Garden's
 * runtime wrapper sends it as trusted MCP `_meta.garden`; the model never
 * supplies it. Executor checks every dispatched tool against it, because code
 * can reach a tool in ways that reading its source beforehand cannot find.
 */
export const executorCallAuthoritySchema = z.object({
  paths: z.array(z.string().min(1)),
})

export type ExecutorCallAuthority = z.infer<typeof executorCallAuthoritySchema>
