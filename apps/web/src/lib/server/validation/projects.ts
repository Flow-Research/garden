import { uuidSchema } from '@garden/db/validation'
import {
  projectPriorityValues,
  projectStatusValues,
} from '@garden/db/schema/project-values'
import { z } from 'zod'

export const projectStatusSchema = z.enum(projectStatusValues)
export const projectPrioritySchema = z.enum(projectPriorityValues)
const leadTypeSchema = z.enum(['member', 'agent']).nullable()
const textWithoutNul = z.string().refine((value) => !value.includes('\\0'), {
  message: 'Text cannot contain NUL characters',
})
const projectFields = {
  title: textWithoutNul.trim().min(1).max(300),
  description: textWithoutNul.max(50_000).nullable(),
  icon: textWithoutNul.trim().min(1).max(100).nullable(),
  status: projectStatusSchema,
  priority: projectPrioritySchema,
  lead_type: leadTypeSchema,
  lead_id: uuidSchema.nullable(),
}

export const projectListQuerySchema = z.object({
  status: projectStatusSchema.optional(),
})

export const createProjectBodySchema = z
  .object({
    ...projectFields,
    description: projectFields.description.optional(),
    icon: projectFields.icon.optional(),
    status: projectFields.status.optional(),
    priority: projectFields.priority.optional(),
    lead_type: projectFields.lead_type.optional(),
    lead_id: projectFields.lead_id.optional(),
  })
  .strict()
  .refine(
    (value) => (value.lead_type == null) === (value.lead_id == null),
    'Lead type and ID must both be provided or both be empty',
  )

export const updateProjectBodySchema = z
  .object(projectFields)
  .partial()
  .strict()
  .refine(
    (value) => Object.keys(value).length > 0,
    'No valid project changes submitted',
  )
