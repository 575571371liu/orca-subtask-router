export const GLOBAL_PROJECT_ID = '__global__'

export function createDefaultRunners() {
  return []
}

export function createDefaultProfiles() {
  return [
    {
      id: 'default',
      name: '常规打工',
      description: '日常编码、命令执行、常规 Bug 修复、脚本与配置修改',
      runnerId: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'low',
      worktreePolicy: 'inherit'
    },
    {
      id: 'review',
      name: '慢工审查',
      description: '代码审查、边界漏检排查、补齐单元测试与回归验证',
      runnerId: 'codex',
      model: 'gpt-6.1-terra',
      effort: 'high',
      worktreePolicy: 'inherit'
    },
    {
      id: 'fast',
      fallbackProfileId: 'default',
      name: '付费甜点',
      description: '明确要求提速、常规档位多次卡壳、或需要高性价比精准交付时使用',
      runnerId: 'codex',
      model: 'gpt-6.1-terra',
      effort: 'xhigh',
      worktreePolicy: 'inherit'
    },
    {
      id: 'deep',
      fallbackProfileId: 'fast',
      name: '硬核攻坚',
      description: '数据库迁移、权限与安全改造、疑难线上根因、跨服务架构设计',
      runnerId: 'antigravity',
      model: 'gemini-helium',
      effort: 'medium',
      worktreePolicy: 'inherit'
    }
  ]
}

export function createDefaultRules() {
  return [
    {
      id: 'rule-security-migration',
      name: '迁移与安全兜底',
      enabled: true,
      pattern: 'migration|数据库迁移|权限|鉴权|secret|安全审查',
      isRegex: true,
      matchField: 'both',
      targetProfileId: 'deep'
    }
  ]
}

export function createGlobalProjectConfig(now = Date.now()) {
  return {
    projectId: GLOBAL_PROJECT_ID,
    projectName: '全局默认',
    projectPath: '',
    inheritGlobal: false,
    defaultProfileId: 'default',
    override: null,
    resetBoost: null,
    quotaGuard: { enabled: true, minRemainingPercent: 10, defaultFallbackProfileId: 'default' },
    profiles: createDefaultProfiles(),
    rules: createDefaultRules(),
    updatedAt: now
  }
}

export function createDefaultConfig(now = Date.now()) {
  return {
    version: 1,
    runners: createDefaultRunners(),
    global: createGlobalProjectConfig(now),
    projects: {}
  }
}

// Shared by the worker and standalone Node CLI to keep routing decisions identical.
export function matchQuotaForProfile(quotas, profile) {
  if (!quotas?.length) return null
  if (profile.runnerId === 'antigravity') {
    const group = /claude|gpt/i.test(profile.model) ? 'third-party' : 'gemini'
    return quotas.find((q) => q.provider === 'antigravity' && q.modelGroup === group) || null
  }
  const matches = quotas.filter((q) => q.provider === profile.runnerId)
  return matches.find((q) => q.modelGroup === 'all') || matches[0] || null
}

export function isProfileQuotaBlocked(quotas, profile, quotaGuard) {
  if (!quotaGuard?.enabled || !quotas?.length) return { blocked: false }
  const quota = matchQuotaForProfile(quotas, profile)
  if (quota?.status === 'ok' && typeof quota.effectiveRemainingPercent === 'number' &&
      quota.effectiveRemainingPercent <= quotaGuard.minRemainingPercent) {
    return { blocked: true, remainingPercent: quota.effectiveRemainingPercent,
      threshold: quotaGuard.minRemainingPercent, label: quota.label }
  }
  return { blocked: false }
}

export function applyQuotaFallback(config, effective, chosen, quotas) {
  const guard = effective.quotaGuard
  const initialBlock = isProfileQuotaBlocked(quotas, chosen, guard)
  if (!initialBlock.blocked) return { profile: chosen }
  const original = chosen
  const visited = new Set([chosen.id])
  const chain = [chosen.name]
  let current = chosen
  while (true) {
    const nextId = current.fallbackProfileId || guard.defaultFallbackProfileId
    const next = effective.profiles.find((p) => p.id === nextId && !visited.has(p.id))
    if (!next) break
    visited.add(next.id)
    chain.push(next.name)
    if (!isProfileQuotaBlocked(quotas, next, guard).blocked) {
      const reason = `用量兜底（${initialBlock.label} 剩余 ${initialBlock.remainingPercent}% ≤ 红线 ${initialBlock.threshold}%）→ 自动迁移 ${chain.join(' → ')}`
      return { profile: next, originalProfileId: original.id, quotaFallbackReason: reason }
    }
    current = next
  }
  const alternative = effective.profiles.find((p) => !visited.has(p.id) &&
    !isProfileQuotaBlocked(quotas, p, guard).blocked)
  if (alternative) {
    chain.push(alternative.name)
    const reason = `用量兜底（${initialBlock.label} 剩余 ${initialBlock.remainingPercent}% ≤ 红线 ${initialBlock.threshold}%）→ 自动迁移 ${chain.join(' → ')}`
    return { profile: alternative, originalProfileId: original.id, quotaFallbackReason: reason }
  }
  return { profile: original, warning: `用量兜底警告：${initialBlock.label} 剩余 ${initialBlock.remainingPercent}% ≤ 红线 ${initialBlock.threshold}%，没有可用的迁移档位` }
}

export function parseAccountQuotas(parsed, runners, now = Date.now()) {
  const quotas = runners.map((r) => ({ provider: r.id, modelGroup: 'all', label: r.name,
    planType: '免费 CLI', status: 'unlimited', effectiveRemainingPercent: null,
    nearestResetsAt: null, windows: [], updatedAt: now }))
  const rl = parsed?.result?.rateLimits || {}
  const makeWindow = (id, label, raw) => {
    if (typeof raw?.usedPercent !== 'number' || !Number.isFinite(raw.usedPercent)) return null
    const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)))
    return { id, label, remainingPercent: clamp(100 - raw.usedPercent), usedPercent: clamp(raw.usedPercent),
      windowMinutes: typeof raw.windowMinutes === 'number' ? raw.windowMinutes : null,
      resetsAt: typeof raw.resetsAt === 'number' ? raw.resetsAt : null,
      ...(typeof raw.resetDescription === 'string' && raw.resetDescription.trim() ? { resetDescription: raw.resetDescription.trim() } : {}) }
  }
  const add = (provider, modelGroup, label, raw, windows, includeEmpty = false) => {
    if (!windows.length && !includeEmpty) return
    const resets = windows.map((w) => w.resetsAt).filter((n) => typeof n === 'number' && n > now)
    quotas.push({ provider, modelGroup, label, ...(typeof raw.planType === 'string' && provider !== 'antigravity' ? { planType: raw.planType } : {}),
      status: windows.length ? 'ok' : 'unavailable',
      effectiveRemainingPercent: windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : null,
      nearestResetsAt: resets.length ? Math.min(...resets) : null, windows,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now })
  }
  const standard = (id, label, includeEmpty) => {
    const raw = rl[id]
    if (!raw || raw.status !== 'ok') return
    const windows = [makeWindow(`${id}-5h`, '5小时', raw.session), makeWindow(`${id}-weekly`, '周额度', raw.weekly)].filter(Boolean)
    add(id, 'all', label, raw, windows, includeEmpty)
  }
  standard('codex', 'Codex', true)
  const agy = rl.antigravity
  if (agy?.status === 'ok') {
    const gemini = [], third = []
    for (const b of Array.isArray(agy.buckets) ? agy.buckets : []) {
      const id = String(b.id || b.name || '')
      const label = b.windowMinutes === 300 ? '5小时' : b.windowMinutes === 10080 ? '周额度' : String(b.name || '窗口')
      const win = makeWindow(id || label, label, b)
      if (win) (id.startsWith('3p') || /claude|gpt/i.test(`${id} ${String(b.group || '')} ${String(b.name || '')}`) ? third : gemini).push(win)
    }
    if (!gemini.length) {
      for (const w of [makeWindow('agy-5h', '5小时', agy.session), makeWindow('agy-weekly', '周额度', agy.weekly)]) if (w) gemini.push(w)
    }
    add('antigravity', 'gemini', 'Gemini (AGY)', agy, gemini)
    add('antigravity', 'third-party', 'Claude/GPT (AGY)', agy, third)
  }
  standard('claude', 'Claude', false)
  return quotas
}
