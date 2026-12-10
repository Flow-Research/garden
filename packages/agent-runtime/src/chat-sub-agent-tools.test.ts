import { describe, expect, it, vi } from 'vitest'
import { createChatSubAgentTools } from './chat-sub-agent-tools'
import type { DocumentArtifactToolAuthority } from './documents/document-tools'

vi.mock('@cloudflare/think', () => ({
  Think: class {},
  defaultContextOverflowClassifier: () => false,
}))
vi.mock('@cloudflare/think/tools/execute', () => ({
  createExecuteTool: () => ({}),
}))
vi.mock('@cloudflare/computer', () => ({ Workspace: class {} }))
vi.mock('@cloudflare/computer/tools/ai-sdk', () => ({
  createAITools: () => ({ read: { execute: async () => ({}) } }),
}))
vi.mock('@cloudflare/sandbox', () => ({ getSandbox: vi.fn() }))
vi.mock('agents', () => ({
  Agent: class {},
  getAgentByName: vi.fn(),
  routeAgentRequest: vi.fn(),
  callable: () => () => undefined,
}))
vi.mock('agents/mcp', () => ({ McpAgent: class {} }))
vi.mock('agents/mcp/client', () => ({}))
vi.mock('agents/skills', () => ({}))
vi.mock('agents/workflows', () => ({ AgentWorkflow: class {} }))
vi.mock('agents/browser/ai', () => ({}))
vi.mock('agents/sessions', () => ({ createCompactFunction: () => () => ({}) }))
vi.mock('agents/context', () => ({ ContextBlocks: class {} }))
vi.mock('@garden/server/connectors/availability', () => ({
  listAvailableConnectorBindings: vi.fn(),
}))
const documentToolNames = [
  'listDocuments',
  'readDocument',
  'findInDocument',
  'generateDocx',
  'editDocument',
]

type ToolsInput = Parameters<typeof createChatSubAgentTools>[0]

const baseInput: ToolsInput = {
  ctx: {} as ToolsInput['ctx'],
  documentFiles: {} as ToolsInput['documentFiles'],
  workspace: {} as ToolsInput['workspace'],
  loader: {} as ToolsInput['loader'],
  getSandbox: () => ({}) as ReturnType<ToolsInput['getSandbox']>,
  issueRunEnv: {} as ToolsInput['issueRunEnv'],
  databaseUrl: 'postgres://unused',
  threadId: 'thread-1',
  brain: {} as ToolsInput['brain'],
}

describe('document tools', () => {
  it('are offered when the caller hosts the document engine', () => {
    const tools = createChatSubAgentTools({
      ...baseInput,
      documentArtifacts: {} as DocumentArtifactToolAuthority,
    })
    expect(Object.keys(tools)).toEqual(
      expect.arrayContaining(documentToolNames),
    )
  })

  it('are left out for issue runs, which have no document engine', () => {
    const tools = createChatSubAgentTools(baseInput)
    for (const name of documentToolNames) {
      expect(tools).not.toHaveProperty(name)
    }
    expect(tools).toHaveProperty('read_run')
  })
})
