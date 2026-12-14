export type { AutomationsQueryDb } from './db'
export {
  listWorkspaceAutomations,
  type ListWorkspaceAutomationsInput,
  type WorkspaceAutomationListRow,
} from './list'
export {
  archiveAutomationById,
  findActiveAgentInWorkspace,
  getAutomationById,
  insertAutomation,
  updateAutomationById,
} from './rows'
export {
  deleteAutomationTriggerById,
  getAutomationTriggerById,
  insertAutomationTrigger,
  listAutomationTriggersByAutomationId,
  updateAutomationTriggerById,
} from './triggers'
export {
  listAutomationRunsByAutomationId,
  listDecideAnalysisRunIdsForAutomationRuns,
} from './runs'
