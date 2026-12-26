import {
  applyQuotaFallback,
  matchQuotaForProfile as matchQuotaForProfileRaw,
  isProfileQuotaBlocked as isProfileQuotaBlockedRaw,
  createDefaultConfig as createDefaultConfigRaw,
  createDefaultProfiles as createDefaultProfilesRaw,
  createDefaultRules as createDefaultRulesRaw,
  createDefaultRunners as createDefaultRunnersRaw,
  createGlobalProjectConfig as createGlobalProjectConfigRaw
} from './defaults.mjs'
import type {
  CustomRunner,
  ProjectOverride,
  ProviderQuotaInfo,
  QuotaGuardConfig,
  ProjectRoutingConfig,
  ResetBoostConfig,
  RouteRequest,
  RouteResolution,
  RouterConfig,
  RoutingRule,
  SubtaskProfile
} from './types.ts'
import { GLOBAL_PROJECT_ID } from './types.ts'

export function createDefaultRunners(): CustomRunner[] {
  return createDefaultRunnersRaw() as CustomRunner[]
}

export function createDefaultProfiles(): SubtaskProfile[] {
  return createDefaultProfilesRaw() as SubtaskProfile[]
}

export function createDefaultRules(): RoutingRule[] {
  return createDefaultRulesRaw() as RoutingRule[]
}

export function createGlobalProjectConfig(now = Date.now()): ProjectRoutingConfig {
  return createGlobalProjectConfigRaw(now) as ProjectRoutingConfig
}

export function createDefaultConfig(now = Date.now()): RouterConfig {
  return createDefaultConfigRaw(now) as RouterConfig
}

export function cloneProjectFromGlobal(
  globalCfg: ProjectRoutingConfig,
  project: { id: string; name: string; path: string },
  inheritGlobal: boolean,
  now = Date.now()
): ProjectRoutingConfig {
  return {
    projectId: project.id,
    projectName: project.name,
    projectPath: project.path,
    inheritGlobal,
    defaultProfileId: globalCfg.defaultProfileId,
    override: null,
    resetBoost: null,
    ...(globalCfg.quotaGuard === undefined ? {} : { quotaGuard: globalCfg.quotaGuard ? { ...globalCfg.quotaGuard } : null }),
    profiles: globalCfg.profiles.map((p) => ({ ...p })),
    rules: globalCfg.rules.map((r) => ({ ...r })),
    updatedAt: now
  }
}

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function isOverrideActive(override: ProjectOverride | null | undefined, now = new Date()): boolean {
  if (!override || !override.enabled || !override.profileId) return false
  if (override.mode === 'once' || override.mode === 'locked') return true
  if (!override.expiresAt) return false
  const today = formatLocalDate(now)
  return today <= override.expiresAt
}

export function isResetBoostActive(
  resetBoost: ResetBoostConfig | null | undefined,
  now = new Date()
): boolean {
  if (!resetBoost || !resetBoost.enabled || !resetBoost.profileId) return false
  if (typeof resetBoost.expiresAt !== 'number' || !Number.isFinite(resetBoost.expiresAt)) {
    return false
  }
  return now.getTime() < resetBoost.expiresAt
}

export function formatLocalDateTime(epochMs: number): string {
  const d = new Date(epochMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}`
}

export function formatRemainingDuration(expiresAt: number, nowMs = Date.now()): string {
  const diffMin = Math.max(0, Math.ceil((expiresAt - nowMs) / 60000))
  if (diffMin < 60) return `${diffMin}分钟`
  const hours = Math.floor(diffMin / 60)
  const mins = diffMin % 60
  return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`
}

export function normalizePath(input: string): string {
  return input.replace(/\\/g, '/').replace(/\/+$/, '')
}

export function selectProjectConfig(
  config: RouterConfig,
  opts: { projectId?: string; cwd?: string }
): { effective: ProjectRoutingConfig; projectKey: string; projectName: string } {
  if (opts.projectId && opts.projectId !== GLOBAL_PROJECT_ID) {
    const direct = config.projects[opts.projectId]
    if (direct) {
      if (direct.inheritGlobal) {
        return {
          effective: config.global,
          projectKey: direct.projectId,
          projectName: direct.projectName
        }
      }
      return {
        effective: direct,
        projectKey: direct.projectId,
        projectName: direct.projectName
      }
    }
  }

  if (opts.cwd) {
    const target = normalizePath(opts.cwd)
    let best: ProjectRoutingConfig | null = null
    let bestLen = -1
    for (const proj of Object.values(config.projects)) {
      if (!proj.projectPath) continue
      const candidate = normalizePath(proj.projectPath)
      if (!candidate) continue
      const matches = target === candidate || target.startsWith(`${candidate}/`)
      if (matches && candidate.length > bestLen) {
        best = proj
        bestLen = candidate.length
      }
    }
    if (best) {
      return {
        effective: best.inheritGlobal ? config.global : best,
        projectKey: best.projectId,
        projectName: best.projectName
      }
    }
  }

  return {
    effective: config.global,
    projectKey: GLOBAL_PROJECT_ID,
    projectName: config.global.projectName
  }
}

export function matchRule(rule: RoutingRule, title: string, spec: string): boolean {
  if (!rule.enabled) return false
  const pattern = rule.pattern.trim()
  if (!pattern) return false

  const haystack =
    rule.matchField === 'title'
      ? title
      : rule.matchField === 'spec'
        ? spec
        : `${title}\n${spec}`

  if (rule.isRegex) {
    try {
      const regex = new RegExp(pattern, 'i')
      return regex.test(haystack)
    } catch {
      return false
    }
  }

  const lowerHaystack = haystack.toLowerCase()
  const keywords = pattern
    .split(/[|,，\n]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
  return keywords.some((kw) => lowerHaystack.includes(kw))
}

export function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, "'\\''")}'`
}

export function splitTemplateTokens(template: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current) tokens.push(current)
  return tokens
}

export function buildCustomRunnerCommand(
  runner: CustomRunner,
  profile: SubtaskProfile,
  opts?: { execPrompt?: string }
): { executable: string; args: string[]; commandLine: string } {
  const args: string[] = []
  if (opts?.execPrompt !== undefined && runner.execSubcommand.trim()) {
    args.push(...splitTemplateTokens(runner.execSubcommand.trim()))
  }
  args.push(...runner.baseArgs.filter((a) => a.trim().length > 0))
  if (profile.model.trim() && runner.modelFlag.trim()) {
    if (runner.modelFlag.includes('{model}')) {
      args.push(...splitTemplateTokens(runner.modelFlag.replace(/\{model\}/g, profile.model.trim())))
    } else {
      args.push(runner.modelFlag.trim(), profile.model.trim())
    }
  }
  if (profile.effort.trim() && runner.effortTemplate.trim()) {
    const expanded = runner.effortTemplate.replace(/\{effort\}/g, profile.effort.trim())
    args.push(...splitTemplateTokens(expanded))
  }
  if (opts?.execPrompt !== undefined) {
    args.push(opts.execPrompt)
  }

  const commandLine = [runner.command, ...args].map(shellQuote).join(' ')
  return { executable: runner.command, args, commandLine }
}

export function buildBuiltinWorkerArgs(
  profile: SubtaskProfile,
  opts: { title: string; worktree?: string; keepOpen?: boolean }
): string[] {
  const args = ['orchestration', 'worker-start', '--agent', profile.runnerId]
  if (profile.model.trim()) {
    args.push('--model', profile.model.trim())
    if (profile.effort.trim()) {
      args.push('--effort', profile.effort.trim())
    }
  }
  const effectiveWorktree =
    opts.worktree ||
    (profile.worktreePolicy && profile.worktreePolicy !== 'inherit' ? profile.worktreePolicy : undefined)
  if (effectiveWorktree) {
    args.push('--worktree', effectiveWorktree)
  }
  if (opts.keepOpen) {
    args.push('--keep-open')
  }
  args.push('--task-title', opts.title)
  return args
}

export function matchQuotaForProfile(quotas: ProviderQuotaInfo[] | undefined, profile: SubtaskProfile): ProviderQuotaInfo | null {
  return matchQuotaForProfileRaw(quotas, profile) as ProviderQuotaInfo | null
}

export function isProfileQuotaBlocked(quotas: ProviderQuotaInfo[] | undefined, profile: SubtaskProfile, quotaGuard: QuotaGuardConfig | null | undefined):
  { blocked: false } | { blocked: true; remainingPercent: number; threshold: number; label: string } {
  return isProfileQuotaBlockedRaw(quotas, profile, quotaGuard) as ReturnType<typeof isProfileQuotaBlocked>
}

export function resolveRoute(config: RouterConfig, request: RouteRequest): RouteResolution {
  const now = request.now ?? new Date()
  const { effective, projectKey, projectName } = selectProjectConfig(config, {
    projectId: request.projectId,
    cwd: request.cwd
  })

  const profileMap = new Map<string, SubtaskProfile>()
  for (const profile of effective.profiles) {
    profileMap.set(profile.id, profile)
  }

  const fallbackProfile =
    profileMap.get(effective.defaultProfileId) ||
    effective.profiles[0] ||
    config.global.profiles[0] ||
    createDefaultProfiles()[0]

  let chosenProfile: SubtaskProfile | undefined
  let source: RouteResolution['source'] = 'default'
  let sourceDetail = `项目默认档位 (${fallbackProfile.id})`
  let consumedOnceOverride = false

  // 1. Project override (highest priority)
  if (isOverrideActive(effective.override, now)) {
    const target = profileMap.get(effective.override!.profileId)
    if (target) {
      chosenProfile = target
      source = 'override'
      const modeLabel =
        effective.override!.mode === 'once'
          ? '下一次锁定'
          : effective.override!.mode === 'today'
            ? `今日锁定 (${effective.override!.expiresAt})`
            : effective.override!.mode === 'until'
              ? `定时锁定 (至 ${effective.override!.expiresAt})`
              : '长期锁定'
      sourceDetail = `${modeLabel} → ${target.name} (${target.id})`
      consumedOnceOverride = effective.override!.mode === 'once'
    }
  }

  // 2. Hard keyword / regex rules
  if (!chosenProfile) {
    for (const rule of effective.rules) {
      if (matchRule(rule, request.title, request.spec)) {
        const target = profileMap.get(rule.targetProfileId)
        if (target) {
          chosenProfile = target
          source = 'rule'
          sourceDetail = `硬规则「${rule.name}」命中 → ${target.name} (${target.id})`
          break
        }
      }
    }
  }

  // 3. Requested semantic profile from main chat or default, then evaluate Quota Reset Boost
  const requestedId = request.profile?.trim()
  if (!chosenProfile) {
    let baseProfile = fallbackProfile
    let baseSource: RouteResolution['source'] = 'default'
    let baseDetail = `默认档位 ${fallbackProfile.name} (${fallbackProfile.id})`

    if (requestedId) {
      const requested = profileMap.get(requestedId)
      if (requested) {
        baseProfile = requested
        baseSource = 'profile'
        baseDetail = `主聊天选择档位 ${requested.name} (${requested.id})`
      } else {
        baseProfile = fallbackProfile
        baseSource = 'fallback'
        baseDetail = `未知档位「${requestedId}」，自动回落到默认档位 ${fallbackProfile.name} (${fallbackProfile.id})`
      }
    }

    if (isResetBoostActive(effective.resetBoost, now)) {
      const boostTarget = profileMap.get(effective.resetBoost!.profileId)
      if (boostTarget) {
        const baseIsCustomFree = config.runners.some((r) => r.id === baseProfile.runnerId)
        const shouldBoost =
          effective.resetBoost!.scope === 'all-non-rule' ||
          baseIsCustomFree ||
          baseProfile.id === effective.defaultProfileId
        if (shouldBoost) {
          chosenProfile = boostTarget
          source = 'reset-boost'
          const until = formatLocalDateTime(effective.resetBoost!.expiresAt)
          sourceDetail = `额度清仓优先（截止 ${until}）→ ${boostTarget.name} (${boostTarget.id})`
        }
      }
    }

    if (!chosenProfile) {
      chosenProfile = baseProfile
      source = baseSource
      sourceDetail = baseDetail
    }
  }

  const migration = applyQuotaFallback(config, effective, chosenProfile, request.quotas)
  chosenProfile = migration.profile as SubtaskProfile
  const quotaFields = migration.quotaFallbackReason
    ? { originalProfileId: migration.originalProfileId as string, quotaFallbackReason: migration.quotaFallbackReason as string }
    : {}
  if (migration.quotaFallbackReason) {
    source = 'quota-fallback'
    sourceDetail = migration.quotaFallbackReason
  } else if (migration.warning) {
    sourceDetail += `；${migration.warning}`
  }

  const customRunner = config.runners.find((r) => r.id === chosenProfile!.runnerId)
  if (customRunner) {
    if (customRunner.execMode === 'exec') {
      const built = buildCustomRunnerCommand(customRunner, chosenProfile, { execPrompt: '<spec>' })
      return {
        projectKey,
        projectName,
        source,
        sourceDetail,
        ...quotaFields,
        profile: chosenProfile,
        runnerKind: 'custom',
        customRunner,
        commandPreview: built.commandLine,
        cliArgs: built.args,
        consumedOnceOverride
      }
    }
    const built = buildCustomRunnerCommand(customRunner, chosenProfile)
    const preview =
      `orca terminal create --command ${shellQuote(built.commandLine)} && ` +
      `orca terminal wait --for tui-idle && ` +
      `orca orchestration worker-start --terminal <handle> --task-title ${shellQuote(request.title || 'subtask')}`
    return {
      projectKey,
      projectName,
      source,
      sourceDetail,
      ...quotaFields,
      profile: chosenProfile,
      runnerKind: 'custom',
      customRunner,
      commandPreview: preview,
      cliArgs: built.args,
      consumedOnceOverride
    }
  }

  const builtinArgs = buildBuiltinWorkerArgs(chosenProfile, {
    title: request.title || 'subtask'
  })
  return {
    projectKey,
    projectName,
    source,
    sourceDetail,
    ...quotaFields,
    profile: chosenProfile,
    runnerKind: 'builtin',
    commandPreview: `orca ${builtinArgs.map(shellQuote).join(' ')} --spec-file -`,
    cliArgs: builtinArgs,
    consumedOnceOverride
  }
}
