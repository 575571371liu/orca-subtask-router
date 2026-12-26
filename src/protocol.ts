import type {
  CustomRunner,
  DiscoveredAgent,
  DispatchHistoryEntry,
  FeedbackGrade,
  IntegrationStatus,
  OrcaProjectSummary,
  ProjectOverride,
  ProviderQuotaInfo,
  QuotaGuardConfig,
  ResetBoostConfig,
  RouteResolution,
  RouterConfig,
  RoutingRule,
  SubtaskProfile
} from './types.ts'

export interface PanelBootstrapState {
  config: RouterConfig
  agents: DiscoveredAgent[]
  projects: OrcaProjectSummary[]
  activeProjectId: string
  history: DispatchHistoryEntry[]
  integration: IntegrationStatus
  quotas: ProviderQuotaInfo[]
}

declare module 'orca' {
  interface PluginRequests {
    'router.bootstrap': {
      input?: { refreshModels?: boolean }
      output: PanelBootstrapState
    }
    'router.setProjectMode': {
      input: { projectId: string; projectName: string; projectPath: string; inheritGlobal: boolean }
      output: { config: RouterConfig }
    }
    'router.saveProfile': {
      input: { projectId: string; profile: SubtaskProfile; previousId?: string }
      output: { config: RouterConfig }
    }
    'router.deleteProfile': {
      input: { projectId: string; profileId: string }
      output: { config: RouterConfig }
    }
    'router.setDefaultProfile': {
      input: { projectId: string; profileId: string }
      output: { config: RouterConfig }
    }
    'router.setOverride': {
      input: { projectId: string; override: ProjectOverride | null }
      output: { config: RouterConfig }
    }
    'router.setResetBoost': {
      input: { projectId: string; resetBoost: ResetBoostConfig | null }
      output: { config: RouterConfig }
    }
    'router.setQuotaGuard': {
      input: { projectId: string; quotaGuard: QuotaGuardConfig | null }
      output: { config: RouterConfig }
    }
    'router.saveRule': {
      input: { projectId: string; rule: RoutingRule }
      output: { config: RouterConfig }
    }
    'router.deleteRule': {
      input: { projectId: string; ruleId: string }
      output: { config: RouterConfig }
    }
    'router.moveRule': {
      input: { projectId: string; ruleId: string; direction: 'up' | 'down' }
      output: { config: RouterConfig }
    }
    'router.saveRunner': {
      input: { runner: CustomRunner; previousId?: string }
      output: { config: RouterConfig }
    }
    'router.deleteRunner': {
      input: { runnerId: string }
      output: { config: RouterConfig }
    }
    'router.preview': {
      input: { projectId: string; title: string; spec: string; profile?: string }
      output: RouteResolution
    }
    'router.getHistory': {
      output: { history: DispatchHistoryEntry[] }
    }
    'router.getQuotas': {
      output: { quotas: ProviderQuotaInfo[] }
    }
    'router.rateHistory': {
      input: { entryId?: string; dispatchId?: string; grade: FeedbackGrade; note?: string }
      output: { history: DispatchHistoryEntry[] }
    }
    'router.clearHistory': {
      output: { history: DispatchHistoryEntry[] }
    }
    'router.installIntegration': {
      output: { integration: IntegrationStatus }
    }
  }

  interface PluginPanelEvents {
    'router.stateChanged': {
      config?: RouterConfig
      activeProjectId?: string
      history?: DispatchHistoryEntry[]
    }
  }
}
