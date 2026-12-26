import { parseAccountQuotas } from './defaults.mjs'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  cloneProjectFromGlobal,
  createDefaultConfig,
  formatRemainingDuration,
  isOverrideActive,
  isResetBoostActive,
  resolveRoute
} from './router.ts'
import {
  clearDispatchHistory,
  getConfigPaths,
  inspectIntegrationStatus,
  installCliAndSkill,
  rateDispatchHistory,
  readDispatchHistory,
  readRouterConfig,
  syncInstalledIntegrationIfPresent,
  writeRouterConfig,
  writeQuotasCache
} from './store.ts'
import type {
  CustomRunner,
  DiscoveredAgent,
  DispatchHistoryEntry,
  OrcaProjectSummary,
  ProjectRoutingConfig,
  ProviderQuotaInfo,
  RouterConfig
} from './types.ts'
import { GLOBAL_PROJECT_ID } from './types.ts'

const execFileAsync = promisify(execFile)
const STORAGE_TEST_MODE_KEY = '__testMode'
const STORAGE_CONFIG_KEY = '__mockConfig'
const STORAGE_HISTORY_KEY = '__mockHistory'
const STORAGE_AGENTS_KEY = '__mockAgents'
const STORAGE_PROJECTS_KEY = '__mockProjects'
const STORAGE_ACTIVE_PROJECT_KEY = '__mockActiveProjectId'
const STORAGE_QUOTAS_KEY = '__mockQuotas'

function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function getPluginRoot(): string {
  try {
    const currentFile = fileURLToPath(import.meta.url)
    return resolve(dirname(currentFile), '..')
  } catch {
    return process.cwd()
  }
}

function getFallbackAgents(): DiscoveredAgent[] {
  return [
    {
      agent: 'codex',
      models: [
        {
          id: 'gpt-6.3-astra',
          label: 'GPT-6.3-Astra',
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra high' },
            { value: 'max', label: 'Max' }
          ],
          defaultEffort: 'medium'
        },
        {
          id: 'gpt-6.2-sol',
          label: 'GPT-6.2-Sol',
          isDefault: true,
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra high' }
          ],
          defaultEffort: 'low'
        }
      ]
    },
    {
      agent: 'antigravity',
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          isDefault: true,
          efforts: []
        }
      ]
    }
  ]
}

function resolveOrcaBin(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const candidates = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

async function probeLocalQuotas(orca: OrcaWorkerApi, config: RouterConfig): Promise<ProviderQuotaInfo[]> {
  try {
    const { stdout } = await execFileAsync(resolveOrcaBin(), ['account', 'list', '--json'], {
      timeout: 8000, maxBuffer: 4 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout)
    if (parsed?.ok === false) throw new Error('account list failed')
    const quotas = parseAccountQuotas(parsed, config.runners) as ProviderQuotaInfo[]
    try { writeQuotasCache(quotas) } catch { /* Cache is best effort. */ }
    return quotas
  } catch (err) {
    orca.log(`probeLocalQuotas fallback: ${err instanceof Error ? err.message : String(err)}`)
    return parseAccountQuotas({}, config.runners) as ProviderQuotaInfo[]
  }
}

async function probeLocalAgentModels(orca: OrcaWorkerApi): Promise<DiscoveredAgent[]> {
  const orcaBin = resolveOrcaBin()
  try {
    const { stdout } = await execFileAsync(orcaBin, ['agent', 'models', '--json'], {
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024
    })
    const parsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: Array<{
        agent?: string
        models?: Array<{
          id?: string
          label?: string
          description?: string
          isDefault?: boolean
          defaultEffort?: string
          efforts?: Array<{ value?: string; label?: string; description?: string }>
        }>
      }>
    }
    if (!parsed?.ok || !Array.isArray(parsed.result)) {
      return getFallbackAgents()
    }
    const agents: DiscoveredAgent[] = []
    for (const item of parsed.result) {
      if (!item?.agent) continue
      const models = Array.isArray(item.models)
        ? item.models
            .filter((m): m is NonNullable<typeof m> & { id: string } => Boolean(m?.id))
            .map((m) => ({
              id: m.id,
              label: m.label || m.id,
              description: m.description,
              isDefault: Boolean(m.isDefault),
              defaultEffort: m.defaultEffort,
              efforts: Array.isArray(m.efforts)
                ? m.efforts
                    .filter((e): e is NonNullable<typeof e> & { value: string } => Boolean(e?.value))
                    .map((e) => ({
                      value: e.value,
                      label: e.label || e.value,
                      description: e.description
                    }))
                : []
            }))
        : []
      agents.push({ agent: item.agent, models })
    }
    return agents.length > 0 ? agents : getFallbackAgents()
  } catch (err) {
    orca.log(`probeLocalAgentModels fallback: ${err instanceof Error ? err.message : String(err)}`)
    return getFallbackAgents()
  }
}

let activeWatcher: FSWatcher | null = null
let watchDebounceTimer: ReturnType<typeof setTimeout> | null = null

export function deactivate(): void {
  if (watchDebounceTimer) {
    clearTimeout(watchDebounceTimer)
    watchDebounceTimer = null
  }
  if (activeWatcher) {
    try {
      activeWatcher.close()
    } catch {
      // ignore close errors
    }
    activeWatcher = null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const pluginRoot = getPluginRoot()
  let cachedAgents: DiscoveredAgent[] | null = null
  let cachedQuotas: ProviderQuotaInfo[] | null = null
  let currentActiveProjectId = GLOBAL_PROJECT_ID
  let lastOwnWriteAt = 0

  async function isTestMode(): Promise<boolean> {
    const flag = await orca.storage.get(STORAGE_TEST_MODE_KEY)
    return Boolean(flag)
  }

  async function loadConfig(): Promise<RouterConfig> {
    if (await isTestMode()) {
      const stored = await orca.storage.get(STORAGE_CONFIG_KEY)
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        return stored as unknown as RouterConfig
      }
      return createDefaultConfig()
    }
    return readRouterConfig()
  }

  async function saveConfig(config: RouterConfig): Promise<void> {
    if (await isTestMode()) {
      await orca.storage.set(STORAGE_CONFIG_KEY, config as unknown as Record<string, never>)
      return
    }
    lastOwnWriteAt = Date.now()
    writeRouterConfig(config)
  }

  async function loadHistory(): Promise<DispatchHistoryEntry[]> {
    if (await isTestMode()) {
      const stored = await orca.storage.get(STORAGE_HISTORY_KEY)
      return Array.isArray(stored) ? (stored as unknown as DispatchHistoryEntry[]) : []
    }
    return readDispatchHistory()
  }

  async function clearHistoryData(): Promise<DispatchHistoryEntry[]> {
    if (await isTestMode()) {
      await orca.storage.set(STORAGE_HISTORY_KEY, [])
      return []
    }
    clearDispatchHistory()
    return []
  }

  async function loadAgents(refresh = false): Promise<DiscoveredAgent[]> {
    if (await isTestMode()) {
      const stored = await orca.storage.get(STORAGE_AGENTS_KEY)
      if (Array.isArray(stored)) return stored as unknown as DiscoveredAgent[]
      return getFallbackAgents()
    }
    if (!cachedAgents || refresh) {
      cachedAgents = await probeLocalAgentModels(orca)
    }
    return cachedAgents
  }

  async function loadQuotas(config: RouterConfig, refresh = false): Promise<ProviderQuotaInfo[]> {
    if (await isTestMode()) {
      const stored = await orca.storage.get(STORAGE_QUOTAS_KEY)
      if (Array.isArray(stored)) return stored as unknown as ProviderQuotaInfo[]
      return config.runners.map((r) => ({
        provider: r.id,
        modelGroup: 'all',
        label: r.name,
        planType: '免费 CLI',
        status: 'unlimited',
        effectiveRemainingPercent: null,
        nearestResetsAt: null,
        windows: [],
        updatedAt: Date.now()
      }))
    }
    if (!cachedQuotas || refresh) {
      cachedQuotas = await probeLocalQuotas(orca, config)
    }
    return cachedQuotas
  }

  async function listProjectsAndActive(): Promise<{
    projects: OrcaProjectSummary[]
    activeProjectId: string
  }> {
    if (await isTestMode()) {
      const storedProjects = await orca.storage.get(STORAGE_PROJECTS_KEY)
      const storedActive = await orca.storage.get(STORAGE_ACTIVE_PROJECT_KEY)
      const projects = Array.isArray(storedProjects)
        ? (storedProjects as unknown as OrcaProjectSummary[])
        : []
      const activeProjectId =
        typeof storedActive === 'string' && storedActive ? storedActive : GLOBAL_PROJECT_ID
      currentActiveProjectId = activeProjectId
      return { projects, activeProjectId }
    }

    let projects: OrcaProjectSummary[] = []
    let activeProjectId = currentActiveProjectId
    try {
      if (orca.host.has('project.list')) {
        const res = await orca.host.call('project.list')
        projects = res.projects
          .filter((p) => !p.hidden)
          .map((p) => ({
            id: p.id,
            name: p.name,
            path: p.path,
            kind: p.kind,
            hostId: p.hostId
          }))
      }
      if (orca.host.has('workspace.readContext') && orca.host.has('workspace.list')) {
        const [ctx, wsList] = await Promise.all([
          orca.host.call('workspace.readContext'),
          orca.host.call('workspace.list')
        ])
        if (ctx?.workspaceId) {
          const matched = wsList.workspaces.find((w) => w.id === ctx.workspaceId)
          if (matched?.projectId) {
            activeProjectId = matched.projectId
          }
        }
      }
    } catch (err) {
      orca.log(`listProjectsAndActive error: ${err instanceof Error ? err.message : String(err)}`)
    }
    currentActiveProjectId = activeProjectId
    return { projects, activeProjectId }
  }

  function getMutableTargetProject(
    config: RouterConfig,
    projectId: string,
    projectMeta?: { name?: string; path?: string }
  ): ProjectRoutingConfig {
    if (!projectId || projectId === GLOBAL_PROJECT_ID) {
      return config.global
    }
    if (!config.projects[projectId]) {
      config.projects[projectId] = cloneProjectFromGlobal(
        config.global,
        {
          id: projectId,
          name: projectMeta?.name || projectId,
          path: projectMeta?.path || ''
        },
        false
      )
    }
    const target = config.projects[projectId]
    if (target.inheritGlobal) {
      target.inheritGlobal = false
    }
    return target
  }

  async function syncStatusBar(config: RouterConfig, projectId: string): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    try {
      const proj =
        projectId !== GLOBAL_PROJECT_ID && config.projects[projectId]
          ? config.projects[projectId].inheritGlobal
            ? config.global
            : config.projects[projectId]
          : config.global
      const activeOverride = isOverrideActive(proj.override) ? proj.override : null
      const activeBoost = !activeOverride && isResetBoostActive(proj.resetBoost) ? proj.resetBoost : null
      const activeProfile =
        proj.profiles.find(
          (p) => p.id === (activeOverride?.profileId || activeBoost?.profileId || proj.defaultProfileId)
        ) || proj.profiles[0]
      const text = activeOverride
        ? `锁定:${activeProfile?.name || activeOverride.profileId}`
        : activeBoost
          ? `清仓:${activeProfile?.name || activeBoost.profileId} (${formatRemainingDuration(activeBoost.expiresAt)})`
          : `路由:${activeProfile?.name || '默认'}`
      const tooltip = activeOverride
        ? `Subtask Router（已锁定 ${activeOverride.mode}）：${activeProfile?.runnerId || ''} ${activeProfile?.model || ''}`
        : activeBoost
          ? `Subtask Router（额度清仓优先，剩 ${formatRemainingDuration(activeBoost.expiresAt)}）：${activeProfile?.runnerId || ''} ${activeProfile?.model || ''}`
          : `Subtask Router 默认档位：${activeProfile?.name || ''} (${activeProfile?.runnerId || ''} ${activeProfile?.model || ''})`
      await orca.host.call('statusBar.update', {
        id: 'active-route',
        text: text.slice(0, 64),
        tone: activeOverride ? 'warning' : activeBoost ? 'accent' : 'neutral',
        tooltip: tooltip.slice(0, 256)
      })
    } catch {
      // Status bar update is best-effort.
    }
  }

  async function broadcastConfig(config: RouterConfig): Promise<void> {
    orca.panels.post('router.stateChanged', toJson({ config }))
    await syncStatusBar(config, currentActiveProjectId)
  }

  function ensureConfigDirWatcher(): void {
    if (activeWatcher) return
    const { dir } = getConfigPaths()
    try {
      mkdirSync(dir, { recursive: true })
      activeWatcher = watch(dir, (_eventType, filename) => {
        if (!filename) return
        const name = String(filename)
        if (name !== 'history.json' && name !== 'config.json') return
        if (watchDebounceTimer) clearTimeout(watchDebounceTimer)
        watchDebounceTimer = setTimeout(() => {
          watchDebounceTimer = null
          void (async () => {
            if (await isTestMode()) return
            const history = readDispatchHistory()
            const config = readRouterConfig()
            // Always push history; push config when updated externally (e.g. once override consumed by CLI)
            if (Date.now() - lastOwnWriteAt > 350) {
              orca.panels.post('router.stateChanged', toJson({ config, history }))
              await syncStatusBar(config, currentActiveProjectId)
            } else {
              orca.panels.post('router.stateChanged', toJson({ history }))
            }
          })()
        }, 180)
      })
    } catch (err) {
      orca.log(`config watcher skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  orca.events.on('workspace.changed', async () => {
    const { activeProjectId } = await listProjectsAndActive()
    const config = await loadConfig()
    orca.panels.post('router.stateChanged', { activeProjectId })
    await syncStatusBar(config, activeProjectId)
  })

  orca.commands.register('openPanel', async () => {
    return '请在右侧栏打开「子任务路由」面板查看与配置子任务档位。'
  })

  orca.commands.register('refreshModels', async () => {
    const agents = await loadAgents(true)
    return `已刷新本机 Agent 模型列表，共发现 ${agents.length} 个 Agent。`
  })

  orca.panels.handle('router.bootstrap', async (input) => {
    const testMode = await isTestMode()
    if (!testMode) {
      ensureConfigDirWatcher()
      syncInstalledIntegrationIfPresent(pluginRoot)
    }
    const [config, agents, projState, history] = await Promise.all([
      loadConfig(),
      loadAgents(Boolean(input?.refreshModels)),
      listProjectsAndActive(),
      loadHistory()
    ])

    let touched = false
    // Keep stored project metadata (name/path) fresh for known Orca projects
    for (const p of projState.projects) {
      const existing = config.projects[p.id]
      if (existing && (existing.projectName !== p.name || existing.projectPath !== p.path)) {
        existing.projectName = p.name
        existing.projectPath = p.path
        touched = true
      }
    }
    if (touched) {
      await saveConfig(config)
    }

    await syncStatusBar(config, projState.activeProjectId)
    const [integration, quotas] = await Promise.all([
      Promise.resolve(inspectIntegrationStatus(pluginRoot)),
      loadQuotas(config, Boolean(input?.refreshModels))
    ])
    return toJson({
      config,
      agents,
      projects: projState.projects,
      activeProjectId: projState.activeProjectId,
      history,
      integration,
      quotas
    })
  })

  orca.panels.handle('router.setProjectMode', async (input) => {
    const config = await loadConfig()
    if (input.projectId !== GLOBAL_PROJECT_ID) {
      const existing = config.projects[input.projectId]
      if (!existing) {
        config.projects[input.projectId] = cloneProjectFromGlobal(
          config.global,
          { id: input.projectId, name: input.projectName, path: input.projectPath },
          input.inheritGlobal
        )
      } else {
        existing.projectName = input.projectName || existing.projectName
        existing.projectPath = input.projectPath || existing.projectPath
        existing.inheritGlobal = input.inheritGlobal
        if (!input.inheritGlobal && existing.profiles.length === 0) {
          existing.profiles = config.global.profiles.map((p) => ({ ...p }))
          existing.rules = config.global.rules.map((r) => ({ ...r }))
          existing.defaultProfileId = config.global.defaultProfileId
        }
        existing.updatedAt = Date.now()
      }
      await saveConfig(config)
      await broadcastConfig(config)
    }
    return toJson({ config })
  })

  orca.panels.handle('router.saveProfile', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    const cleanId = input.profile.id.trim()
    if (!cleanId) {
      throw new Error('档位 ID 不能为空')
    }
    const nextProfile = {
      ...input.profile,
      id: cleanId,
      name: input.profile.name.trim() || cleanId,
      description: input.profile.description.trim(),
      runnerId: input.profile.runnerId.trim(),
      model: input.profile.model.trim(),
      effort: input.profile.effort.trim()
    }
    const lookupId = input.previousId?.trim() || cleanId
    const idx = target.profiles.findIndex((p) => p.id === lookupId)
    if (idx >= 0) {
      target.profiles[idx] = nextProfile
    } else {
      const dupIdx = target.profiles.findIndex((p) => p.id === cleanId)
      if (dupIdx >= 0) target.profiles[dupIdx] = nextProfile
      else target.profiles.push(nextProfile)
    }
    if (input.previousId && input.previousId !== cleanId) {
      if (target.defaultProfileId === input.previousId) {
        target.defaultProfileId = cleanId
      }
      if (target.override?.profileId === input.previousId) {
        target.override.profileId = cleanId
      }
      if (target.resetBoost?.profileId === input.previousId) {
        target.resetBoost.profileId = cleanId
      }
      for (const profile of target.profiles) {
        if (profile.fallbackProfileId === input.previousId) profile.fallbackProfileId = cleanId
      }
      if (target.quotaGuard?.defaultFallbackProfileId === input.previousId) target.quotaGuard.defaultFallbackProfileId = cleanId
      for (const rule of target.rules) {
        if (rule.targetProfileId === input.previousId) {
          rule.targetProfileId = cleanId
        }
      }
    }
    if (!target.defaultProfileId) {
      target.defaultProfileId = cleanId
    }
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.deleteProfile', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    if (target.profiles.length <= 1) {
      throw new Error('至少需要保留 1 个档位')
    }
    target.profiles = target.profiles.filter((p) => p.id !== input.profileId)
    if (target.defaultProfileId === input.profileId) {
      target.defaultProfileId = target.profiles[0].id
    }
    if (target.override?.profileId === input.profileId) {
      target.override = null
    }
    if (target.resetBoost?.profileId === input.profileId) {
      target.resetBoost = null
    }
    for (const profile of target.profiles) {
      if (profile.fallbackProfileId === input.profileId) delete profile.fallbackProfileId
    }
    if (target.quotaGuard?.defaultFallbackProfileId === input.profileId) delete target.quotaGuard.defaultFallbackProfileId
    target.rules = target.rules.map((r) =>
      r.targetProfileId === input.profileId ? { ...r, targetProfileId: target.defaultProfileId } : r
    )
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.setDefaultProfile', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    if (target.profiles.some((p) => p.id === input.profileId)) {
      target.defaultProfileId = input.profileId
      target.updatedAt = Date.now()
      await saveConfig(config)
      await broadcastConfig(config)
    }
    return toJson({ config })
  })

  orca.panels.handle('router.setOverride', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    target.override = input.override ? toJson(input.override) : null
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.setResetBoost', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    target.resetBoost = input.resetBoost ? toJson(input.resetBoost) : null
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.setQuotaGuard', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    if (input.quotaGuard && (!Number.isFinite(input.quotaGuard.minRemainingPercent) || input.quotaGuard.minRemainingPercent < 0 || input.quotaGuard.minRemainingPercent > 90)) {
      throw new Error('额度红线必须在 0 到 90 之间')
    }
    target.quotaGuard = input.quotaGuard ? toJson(input.quotaGuard) : null
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.saveRule', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    const nextRule = {
      ...input.rule,
      id: input.rule.id.trim() || `rule_${Date.now()}`,
      name: input.rule.name.trim() || '未命名规则',
      pattern: input.rule.pattern.trim()
    }
    const idx = target.rules.findIndex((r) => r.id === nextRule.id)
    if (idx >= 0) target.rules[idx] = nextRule
    else target.rules.push(nextRule)
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.deleteRule', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    target.rules = target.rules.filter((r) => r.id !== input.ruleId)
    target.updatedAt = Date.now()
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.moveRule', async (input) => {
    const config = await loadConfig()
    const target = getMutableTargetProject(config, input.projectId)
    const idx = target.rules.findIndex((r) => r.id === input.ruleId)
    if (idx < 0) return toJson({ config })
    const swapIdx = input.direction === 'up' ? idx - 1 : idx + 1
    if (swapIdx >= 0 && swapIdx < target.rules.length) {
      const tmp = target.rules[idx]
      target.rules[idx] = target.rules[swapIdx]
      target.rules[swapIdx] = tmp
      target.updatedAt = Date.now()
      await saveConfig(config)
      await broadcastConfig(config)
    }
    return toJson({ config })
  })

  orca.panels.handle('router.saveRunner', async (input) => {
    const config = await loadConfig()
    const cleanId = input.runner.id.trim()
    if (!cleanId) throw new Error('运行器 ID 不能为空')
    const nextRunner: CustomRunner = toJson({
      ...input.runner,
      id: cleanId,
      name: input.runner.name.trim() || cleanId,
      command: input.runner.command.trim(),
      baseArgs: input.runner.baseArgs.map((s) => s.trim()).filter(Boolean),
      modelFlag: input.runner.modelFlag.trim(),
      effortTemplate: input.runner.effortTemplate.trim(),
      execSubcommand: input.runner.execSubcommand.trim(),
      knownModels: input.runner.knownModels.map((s) => s.trim()).filter(Boolean)
    })
    const lookupId = input.previousId?.trim() || cleanId
    const idx = config.runners.findIndex((r) => r.id === lookupId)
    if (idx >= 0) config.runners[idx] = nextRunner
    else config.runners.push(nextRunner)
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.deleteRunner', async (input) => {
    const config = await loadConfig()
    config.runners = config.runners.filter((r) => r.id !== input.runnerId)
    await saveConfig(config)
    await broadcastConfig(config)
    return toJson({ config })
  })

  orca.panels.handle('router.preview', async (input) => {
    const config = await loadConfig()
    return toJson(
      resolveRoute(config, {
        projectId: input.projectId,
        title: input.title,
        spec: input.spec,
        profile: input.profile,
        quotas: await loadQuotas(config, false)
      })
    )
  })

  orca.panels.handle('router.getHistory', async () => {
    const history = await loadHistory()
    return toJson({ history })
  })

  orca.panels.handle('router.getQuotas', async () => {
    const config = await loadConfig()
    const quotas = await loadQuotas(config, true)
    return toJson({ quotas })
  })

  orca.panels.handle('router.rateHistory', async (input) => {
    let history: DispatchHistoryEntry[]
    if (await isTestMode()) {
      if (!['pass', 'rework', 'escalated'].includes(input.grade)) throw new Error('Invalid feedback grade')
      history = await loadHistory()
      const entry = (input.entryId && history.find((item) => item.id === input.entryId)) ||
        (input.dispatchId && history.find((item) => item.dispatchId === input.dispatchId))
      if (!entry) throw new Error('Dispatch history entry not found')
      entry.feedback = { grade: input.grade, at: Date.now(), ...(input.note ? { note: input.note } : {}) }
      await orca.storage.set(STORAGE_HISTORY_KEY, toJson(history) as unknown as Record<string, never>[])
    } else {
      history = rateDispatchHistory(input)
    }
    orca.panels.post('router.stateChanged', toJson({ history }))
    return toJson({ history })
  })

  orca.panels.handle('router.clearHistory', async () => {
    const history = await clearHistoryData()
    orca.panels.post('router.stateChanged', toJson({ history }))
    return toJson({ history })
  })

  orca.panels.handle('router.installIntegration', async () => {
    if (await isTestMode()) {
      return toJson({ integration: inspectIntegrationStatus(pluginRoot) })
    }
    const integration = installCliAndSkill(pluginRoot)
    return toJson({ integration })
  })
}
