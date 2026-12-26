export type CustomRunnerExecMode = 'terminal-orchestration' | 'exec'

export type WorktreePolicy = 'inherit' | 'current' | 'new-child'

export type OverrideMode = 'once' | 'today' | 'until' | 'locked'

export type ResetBoostScope = 'free-only' | 'all-non-rule'

export type RuleMatchField = 'both' | 'title' | 'spec'

export interface CustomRunner {
  id: string
  name: string
  command: string
  baseArgs: string[]
  modelFlag: string
  effortTemplate: string
  execMode: CustomRunnerExecMode
  execSubcommand: string
  knownModels: string[]
  notes?: string
}

export interface SubtaskProfile {
  id: string
  name: string
  description: string
  runnerId: string
  model: string
  effort: string
  worktreePolicy?: WorktreePolicy
  fallbackProfileId?: string
}

export interface RoutingRule {
  id: string
  name: string
  enabled: boolean
  pattern: string
  isRegex: boolean
  matchField: RuleMatchField
  targetProfileId: string
}

export interface ProjectOverride {
  enabled: boolean
  mode: OverrideMode
  expiresAt?: string
  profileId: string
}

export interface ResetBoostConfig {
  enabled: boolean
  profileId: string
  /** Epoch milliseconds when the quota resets and boost automatically expires. */
  expiresAt: number
  scope: ResetBoostScope
}

export interface QuotaGuardConfig {
  enabled: boolean
  /** 保留最小剩余额度百分比（0..90），默认 10。 */
  minRemainingPercent: number
  /** 档位未指定时的全局兜底档位 ID。 */
  defaultFallbackProfileId?: string
}

export interface ProjectRoutingConfig {
  projectId: string
  projectName: string
  projectPath: string
  inheritGlobal: boolean
  defaultProfileId: string
  override: ProjectOverride | null
  resetBoost?: ResetBoostConfig | null
  quotaGuard?: QuotaGuardConfig | null
  profiles: SubtaskProfile[]
  rules: RoutingRule[]
  updatedAt: number
}

export interface RouterConfig {
  version: 1
  runners: CustomRunner[]
  global: ProjectRoutingConfig
  projects: Record<string, ProjectRoutingConfig>
}

export interface AgentEffortOption {
  value: string
  label: string
  description?: string
}

export interface AgentModelOption {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  efforts: AgentEffortOption[]
  defaultEffort?: string
}

export interface DiscoveredAgent {
  agent: string
  models: AgentModelOption[]
}

export interface OrcaProjectSummary {
  id: string
  name: string
  path: string
  kind: 'git' | 'folder'
  hostId: string | null
}

export type RouteMatchSource = 'override' | 'rule' | 'reset-boost' | 'profile' | 'default' | 'fallback' | 'quota-fallback'

export interface RouteRequest {
  title: string
  spec: string
  profile?: string
  cwd?: string
  projectId?: string
  now?: Date
  quotas?: ProviderQuotaInfo[]
}

export interface RouteResolution {
  projectKey: string
  projectName: string
  source: RouteMatchSource
  sourceDetail: string
  originalProfileId?: string
  quotaFallbackReason?: string
  profile: SubtaskProfile
  runnerKind: 'builtin' | 'custom'
  customRunner?: CustomRunner
  commandPreview: string
  cliArgs: string[]
  consumedOnceOverride: boolean
}

export type FeedbackGrade = 'pass' | 'rework' | 'escalated'

export interface DispatchFeedback {
  grade: FeedbackGrade
  note?: string
  at: number
}

export interface DispatchHistoryEntry {
  id: string
  at: number
  projectKey: string
  projectName: string
  title: string
  requestedProfile?: string
  matchedProfileId: string
  matchedProfileName: string
  source: RouteMatchSource
  sourceDetail: string
  runnerId: string
  runnerKind: 'builtin' | 'custom'
  model: string
  effort: string
  execMode: 'worker-start' | 'terminal-orchestration' | 'exec' | 'dry-run'
  status: 'ok' | 'error'
  detail?: string
  taskId?: string
  dispatchId?: string
  terminal?: string
  feedback?: DispatchFeedback
}

export interface ProfileFeedbackSummary {
  profileId: string
  profileName: string
  totalRated: number
  passCount: number
  reworkCount: number
  escalatedCount: number
  passRate: number
}

export interface HistoryLesson {
  at: number
  projectKey: string
  title: string
  profileId: string
  runnerId: string
  model: string
  grade: 'rework' | 'escalated'
  note?: string
}

export interface QuotaWindowInfo {
  id: string
  label: string
  remainingPercent: number
  usedPercent: number
  windowMinutes: number | null
  resetsAt: number | null
  resetDescription?: string
}

export interface ProviderQuotaInfo {
  /** Runner/agent id this quota applies to (e.g. 'codex', 'antigravity', 'claude'). */
  provider: string
  /** Optional model matcher group: 'all' | 'gemini' | 'third-party' */
  modelGroup: 'all' | 'gemini' | 'third-party'
  label: string
  planType?: string
  status: 'ok' | 'unlimited' | 'unavailable'
  /** Lowest remaining percentage across active windows (0..100), or null when unlimited/unavailable. */
  effectiveRemainingPercent: number | null
  /** Nearest upcoming reset epoch ms among active windows, useful for auto-filling Reset Boost. */
  nearestResetsAt: number | null
  windows: QuotaWindowInfo[]
  updatedAt: number
}

export interface IntegrationStatus {
  configPath: string
  historyPath: string
  cliSourcePath: string
  cliInstalledPath: string
  cliInstalled: boolean
  skillSourcePath: string
  skillInstalledPath: string
  skillInstalled: boolean
}

export const GLOBAL_PROJECT_ID = '__global__'
