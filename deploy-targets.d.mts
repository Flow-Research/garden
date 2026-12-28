export interface DeploymentTarget {
  readonly key: 'staging' | 'dev' | 'preview' | 'eval'
  readonly branch: 'main' | 'dev' | null
  readonly stackName: string
  readonly stage: string
  readonly workerId: string
  readonly workerName: string
  readonly tailWorkerId: string
  readonly tailWorkerName: string
  readonly filesId: string
  readonly filesBucket: string
  readonly brainFilesId: string
  readonly brainFilesBucket: string
  readonly databaseId: string
  readonly databaseName: string
  readonly databaseUrlEnv: string
  readonly executorDatabaseId: string
  readonly executorDatabaseName: string
  readonly executorBlobsId: string
  readonly executorBlobsBucket: string
  readonly agentDoId: string
  readonly workspaceRealtimeId: string
  readonly automationTriggerId: string
  readonly workflowId: string
  readonly workflowName: string
  readonly decideAnalysisWorkflowId: string
  readonly decideAnalysisWorkflowName: string
  readonly githubRepoImportWorkflowId: string
  readonly githubRepoImportWorkflowName: string
  readonly calendarSyncWorkflowId: string
  readonly calendarSyncWorkflowName: string
  readonly sandboxId: string
  readonly sandboxName: string
  readonly aiGatewayId: string
  readonly aiGatewayAuthentication: boolean
  readonly environment: 'production' | 'development'
  readonly bindConfiguredBetterAuthUrl: boolean
  readonly emptyBucketsOnDestroy: boolean
  /** Brain sync drain cron, or null for no drain cron on this target. */
  readonly brainSyncCron: string | null
  /**
   * Seconds the Brain sync ticker waits between drains, or null for no
   * ticker. A target with a ticker needs a cron to arm it.
   */
  readonly brainSyncTickSeconds: number | null
  readonly helixUrlEnv?: string
  readonly helixApiKeyEnv?: string
  readonly helixHostSha256?: string
  readonly neonEndpointId?: string
  readonly neonHosts?: readonly string[]
  readonly neonDatabaseName?: string
}

export const deploymentTargets: Readonly<
  Record<'staging' | 'dev' | 'preview' | 'eval', DeploymentTarget>
>

/** Every distinct non-null `brainSyncCron`. */
export const brainSyncCrons: readonly string[]

export function deploymentTargetFromEnv(value?: string): DeploymentTarget

export function deploymentTargetFromBranch(branch?: string): DeploymentTarget

export function databaseEnvForTarget(
  target: DeploymentTarget,
  env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv

export function helixUrlRefusal(
  url: string,
  expectedHostSha256: string | undefined,
): string | null

export function helixEnvForTarget(
  target: DeploymentTarget,
  env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv

export const EVAL_WORKSPACE_SLUG: string
export const EVAL_WORKSPACE_SLUG_PREFIX: string
export function isEvalWorkspaceSlug(slug: string): boolean
