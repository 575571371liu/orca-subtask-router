#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { applyQuotaFallback, createDefaultConfig, GLOBAL_PROJECT_ID, parseAccountQuotas } from '../src/defaults.mjs'

const MAX_HISTORY = 100
const DEFAULT_MAX_DEPTH = 2

function resolveConfigDir() {
  const envDir = process.env.ORCA_SUBTASK_ROUTER_DIR?.trim()
  if (envDir) return envDir
  const orcaHome = process.env.ORCA_HOME?.trim() || join(homedir(), '.orca')
  return join(orcaHome, 'subtask-router')
}

function getPaths() {
  const dir = resolveConfigDir()
  return {
    dir,
    configPath: join(dir, 'config.json'),
    historyPath: join(dir, 'history.json'),
    archivePath: join(dir, 'history.jsonl'),
    quotasCachePath: join(dir, 'quotas-cache.json')
  }
}

function loadQuotas(config) {
  const { dir, quotasCachePath } = getPaths()
  try {
    const cache = JSON.parse(readFileSync(quotasCachePath, 'utf8'))
    const age = Date.now() - cache.cachedAt
    if (typeof cache.cachedAt === 'number' && age >= 0 && age <= 60_000 && Array.isArray(cache.quotas)) return cache.quotas
  } catch { /* Probe if the cache is missing or invalid. */ }
  try {
    const result = spawnSync(getOrcaBin(), ['account', 'list', '--json'], { encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024 })
    if (result.status !== 0) return []
    const parsed = JSON.parse(result.stdout)
    if (parsed?.ok === false) return []
    const quotas = parseAccountQuotas(parsed, config.runners)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(quotasCachePath, `${JSON.stringify({ cachedAt: Date.now(), quotas })}\n`, 'utf8')
    } catch { /* Cache is best effort. */ }
    return quotas
  } catch { return [] }
}

function readConfig() {
  const { configPath } = getPaths()
  if (!existsSync(configPath)) return createDefaultConfig()
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))
    const fallback = createDefaultConfig()
    return {
      version: 1,
      runners: Array.isArray(raw.runners) ? raw.runners : fallback.runners,
      global: raw.global && Array.isArray(raw.global.profiles) ? raw.global : fallback.global,
      projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {}
    }
  } catch {
    return createDefaultConfig()
  }
}

function writeConfig(config) {
  const { dir, configPath } = getPaths()
  mkdirSync(dir, { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
}

function readHistory() {
  const { historyPath } = getPaths()
  if (existsSync(historyPath)) {
    try {
      const parsed = JSON.parse(readFileSync(historyPath, 'utf8'))
      if (Array.isArray(parsed)) return parsed
    } catch { /* Match the store's empty-history fallback. */ }
  }
  return []
}

function appendHistory(entry) {
  const { dir, historyPath, archivePath } = getPaths()
  mkdirSync(dir, { recursive: true })
  const next = [entry, ...readHistory()].slice(0, MAX_HISTORY)
  writeFileSync(historyPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  appendFileSync(archivePath, `${JSON.stringify(entry)}\n`, 'utf8')
}

function recentLessons(projectKey) {
  return readHistory()
    .filter((entry) => (projectKey === GLOBAL_PROJECT_ID || entry.projectKey === projectKey) &&
      ['rework', 'escalated'].includes(entry.feedback?.grade))
    .sort((a, b) => b.at - a.at)
    .slice(0, 5)
    .map((entry) => ({
      at: entry.at, projectKey: entry.projectKey, title: entry.title,
      profileId: entry.matchedProfileId, runnerId: entry.runnerId, model: entry.model,
      grade: entry.feedback.grade, ...(entry.feedback.note ? { note: entry.feedback.note } : {})
    }))
}

function dispatchIdentifiers(stdout) {
  try {
    const result = JSON.parse(stdout)?.result
    const terminal = typeof result?.terminal === 'string' ? result.terminal : result?.terminal?.handle
    return {
      ...(typeof result?.taskId === 'string' ? { taskId: result.taskId } : {}),
      ...(typeof result?.dispatchId === 'string' ? { dispatchId: result.dispatchId } : {}),
      ...(typeof terminal === 'string' ? { terminal } : {})
    }
  } catch {
    return {}
  }
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')
}

function formatLocalDate(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function isOverrideActive(override, now = new Date()) {
  if (!override || !override.enabled || !override.profileId) return false
  if (override.mode === 'once' || override.mode === 'locked') return true
  if (!override.expiresAt) return false
  return formatLocalDate(now) <= override.expiresAt
}

function isResetBoostActive(resetBoost, now = new Date()) {
  if (!resetBoost || !resetBoost.enabled || !resetBoost.profileId) return false
  if (typeof resetBoost.expiresAt !== 'number' || !Number.isFinite(resetBoost.expiresAt)) return false
  return now.getTime() < resetBoost.expiresAt
}

function formatLocalDateTime(epochMs) {
  const d = new Date(epochMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}`
}

function selectProject(config, { projectId, cwd }) {
  if (projectId && projectId !== GLOBAL_PROJECT_ID && config.projects[projectId]) {
    const p = config.projects[projectId]
    return {
      effective: p.inheritGlobal ? config.global : p,
      owner: p.inheritGlobal ? config.global : p,
      projectKey: p.projectId,
      projectName: p.projectName
    }
  }
  if (cwd) {
    const target = normalizePath(cwd)
    let best = null
    let bestLen = -1
    for (const proj of Object.values(config.projects || {})) {
      if (!proj?.projectPath) continue
      const candidate = normalizePath(proj.projectPath)
      if (!candidate) continue
      if ((target === candidate || target.startsWith(`${candidate}/`)) && candidate.length > bestLen) {
        best = proj
        bestLen = candidate.length
      }
    }
    if (best) {
      return {
        effective: best.inheritGlobal ? config.global : best,
        owner: best.inheritGlobal ? config.global : best,
        projectKey: best.projectId,
        projectName: best.projectName
      }
    }
  }
  return {
    effective: config.global,
    owner: config.global,
    projectKey: GLOBAL_PROJECT_ID,
    projectName: config.global.projectName
  }
}

function matchRule(rule, title, spec) {
  if (!rule?.enabled) return false
  const pattern = String(rule.pattern || '').trim()
  if (!pattern) return false
  const haystack =
    rule.matchField === 'title' ? title : rule.matchField === 'spec' ? spec : `${title}\n${spec}`
  if (rule.isRegex) {
    try {
      return new RegExp(pattern, 'i').test(haystack)
    } catch {
      return false
    }
  }
  const lower = haystack.toLowerCase()
  return pattern
    .split(/[|,，\n]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .some((kw) => lower.includes(kw))
}

function shellQuote(arg) {
  if (/^[a-zA-Z0-9_./:=,@+-]+$/.test(arg)) return arg
  return `'${String(arg).replace(/'/g, "'\\''")}'`
}

function splitTemplateTokens(template) {
  const tokens = []
  let current = ''
  let quote = null
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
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

function buildCustomCommand(runner, profile, execPrompt) {
  const args = []
  if (execPrompt !== undefined && runner.execSubcommand?.trim()) {
    args.push(...splitTemplateTokens(runner.execSubcommand.trim()))
  }
  for (const a of runner.baseArgs || []) {
    if (String(a).trim()) args.push(String(a).trim())
  }
  if (profile.model?.trim() && runner.modelFlag?.trim()) {
    if (runner.modelFlag.includes('{model}')) {
      args.push(...splitTemplateTokens(runner.modelFlag.replace(/\{model\}/g, profile.model.trim())))
    } else {
      args.push(runner.modelFlag.trim(), profile.model.trim())
    }
  }
  if (profile.effort?.trim() && runner.effortTemplate?.trim()) {
    args.push(...splitTemplateTokens(runner.effortTemplate.replace(/\{effort\}/g, profile.effort.trim())))
  }
  if (execPrompt !== undefined) {
    args.push(execPrompt)
  }
  return {
    executable: runner.command,
    args,
    commandLine: [runner.command, ...args].map(shellQuote).join(' ')
  }
}

function resolveRoute(config, { title, spec, profile: requestedProfile, cwd, projectId, quotas }) {
  const { effective, owner, projectKey, projectName } = selectProject(config, { projectId, cwd })
  const profileMap = new Map((effective.profiles || []).map((p) => [p.id, p]))
  const fallbackProfile =
    profileMap.get(effective.defaultProfileId) ||
    effective.profiles?.[0] ||
    config.global.profiles[0]

  let chosen = null
  let source = 'default'
  let sourceDetail = `默认档位 ${fallbackProfile.name} (${fallbackProfile.id})`
  let consumedOnceOverride = false

  if (isOverrideActive(effective.override)) {
    const target = profileMap.get(effective.override.profileId)
    if (target) {
      chosen = target
      source = 'override'
      sourceDetail = `临时锁定 (${effective.override.mode}) → ${target.name} (${target.id})`
      consumedOnceOverride = effective.override.mode === 'once'
    }
  }

  if (!chosen) {
    for (const rule of effective.rules || []) {
      if (matchRule(rule, title, spec)) {
        const target = profileMap.get(rule.targetProfileId)
        if (target) {
          chosen = target
          source = 'rule'
          sourceDetail = `硬规则「${rule.name}」→ ${target.name} (${target.id})`
          break
        }
      }
    }
  }

  const req = requestedProfile?.trim()
  if (!chosen) {
    let baseProfile = fallbackProfile
    let baseSource = 'default'
    let baseDetail = `默认档位 ${fallbackProfile.name} (${fallbackProfile.id})`

    if (req) {
      const found = profileMap.get(req)
      if (found) {
        baseProfile = found
        baseSource = 'profile'
        baseDetail = `主聊天选择档位 ${found.name} (${found.id})`
      } else {
        baseProfile = fallbackProfile
        baseSource = 'fallback'
        baseDetail = `未知档位「${req}」，回落默认档位 ${fallbackProfile.name} (${fallbackProfile.id})`
      }
    }

    if (isResetBoostActive(effective.resetBoost)) {
      const boostTarget = profileMap.get(effective.resetBoost.profileId)
      if (boostTarget) {
        const baseIsCustomFree = (config.runners || []).some((r) => r.id === baseProfile.runnerId)
        const shouldBoost =
          effective.resetBoost.scope === 'all-non-rule' ||
          baseIsCustomFree ||
          baseProfile.id === effective.defaultProfileId
        if (shouldBoost) {
          chosen = boostTarget
          source = 'reset-boost'
          sourceDetail = `额度清仓优先（截止 ${formatLocalDateTime(effective.resetBoost.expiresAt)}）→ ${boostTarget.name} (${boostTarget.id})`
        }
      }
    }

    if (!chosen) {
      chosen = baseProfile
      source = baseSource
      sourceDetail = baseDetail
    }
  }

  const migration = applyQuotaFallback(config, effective, chosen, quotas)
  chosen = migration.profile
  if (migration.quotaFallbackReason) {
    source = 'quota-fallback'
    sourceDetail = migration.quotaFallbackReason
  } else if (migration.warning) sourceDetail += `；${migration.warning}`
  const quotaFields = migration.quotaFallbackReason
    ? { originalProfileId: migration.originalProfileId, quotaFallbackReason: migration.quotaFallbackReason } : {}
  const customRunner = (config.runners || []).find((r) => r.id === chosen.runnerId) || null
  return {
    owner,
    projectKey,
    projectName,
    source,
    sourceDetail,
    ...quotaFields,
    profile: chosen,
    runnerKind: customRunner ? 'custom' : 'builtin',
    customRunner,
    consumedOnceOverride
  }
}

function parseFlags(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (['json', 'dry-run', 'keep-open', 'verbose', 'help'].includes(key)) {
      flags[key] = true
    } else if (i + 1 < argv.length) {
      flags[key] = argv[++i]
    }
  }
  return { flags, positional }
}

function readSpec(flags) {
  if (typeof flags.spec === 'string') return flags.spec
  if (typeof flags['spec-file'] === 'string') {
    if (flags['spec-file'] === '-') {
      return readFileSync(0, 'utf8')
    }
    return readFileSync(flags['spec-file'], 'utf8')
  }
  return ''
}

function getOrcaBin() {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  for (const candidate of [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

function runCommand(bin, args, opts = {}) {
  const res = spawnSync(bin, args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024
  })
  return res
}

function printHelp() {
  console.log(`orca-subtask — Orca 子任务档位路由器 CLI

用法:
  orca-subtask profiles [--cwd <path>] [--project <id>] [--verbose] [--json]
  orca-subtask route    --title <标题> [--spec <内容> | --spec-file <路径|->] [--profile <档位id>] [--cwd <path>] [--json]
  orca-subtask dispatch --title <标题> (--spec <内容> | --spec-file <路径|->) [--profile <档位id>] [--worktree <selector>] [--keep-open] [--dry-run] [--json]
  orca-subtask feedback (--dispatch <dispatchId> | --id <entryId>) --grade <pass|rework|escalated> [--note <原因>] [--json]

环境变量:
  ORCA_SUBTASK_ROUTER_DIR  覆盖配置目录（默认 ~/.orca/subtask-router）
  ORCA_SUBTASK_MAX_DEPTH   最大嵌套派发深度（默认 2，防无限递归）`)
}

function main() {
  const [, , cmd, ...rest] = process.argv
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp()
    process.exit(0)
  }

  const { flags } = parseFlags(rest)
  if (flags.help) {
    printHelp()
    process.exit(0)
  }

  const cwd = flags.cwd || process.cwd()
  const projectId = flags.project
  const config = readConfig()

  if (cmd === 'feedback') {
    if (Boolean(flags.id) === Boolean(flags.dispatch)) {
      console.error('错误: 请指定且仅指定 --id 或 --dispatch')
      process.exit(2)
    }
    if (!['pass', 'rework', 'escalated'].includes(flags.grade)) {
      console.error('错误: --grade 必须是 pass、rework 或 escalated')
      process.exit(2)
    }
    const history = readHistory()
    const entry = flags.id ? history.find((item) => item.id === flags.id) :
      history.find((item) => item.dispatchId === flags.dispatch)
    if (!entry) {
      console.error('错误: 未找到匹配的派发历史记录')
      process.exit(1)
    }
    const at = Date.now()
    entry.feedback = { grade: flags.grade, at, ...(flags.note ? { note: flags.note } : {}) }
    const { dir, historyPath, archivePath } = getPaths()
    mkdirSync(dir, { recursive: true })
    writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`, 'utf8')
    appendFileSync(archivePath, `${JSON.stringify({
      type: 'feedback', at, entryId: entry.id, ...(entry.dispatchId ? { dispatchId: entry.dispatchId } : {}),
      projectKey: entry.projectKey, title: entry.title, matchedProfileId: entry.matchedProfileId,
      runnerId: entry.runnerId, model: entry.model, grade: flags.grade, ...(flags.note ? { note: flags.note } : {})
    })}\n`, 'utf8')
    if (flags.json) console.log(JSON.stringify({ ok: true, entry }))
    else console.log(`已记录反馈: ${entry.id} → ${flags.grade}`)
    process.exit(0)
  }

  if (cmd === 'profiles') {
    const { effective, projectKey, projectName } = selectProject(config, { projectId, cwd })
    const activeOverride = isOverrideActive(effective.override) ? effective.override : null
    const activeBoost = isResetBoostActive(effective.resetBoost) ? effective.resetBoost : null
    const items = (effective.profiles || []).map((p) =>
      flags.verbose
        ? p
        : {
            id: p.id,
            name: p.name,
            description: p.description,
            isDefault: p.id === effective.defaultProfileId
          }
    )
    const payload = {
      ok: true,
      projectKey,
      projectName,
      defaultProfileId: effective.defaultProfileId,
      overrideActive: Boolean(activeOverride),
      overrideProfileId: activeOverride?.profileId || null,
      resetBoostActive: Boolean(activeBoost),
      resetBoost: activeBoost
        ? {
            profileId: activeBoost.profileId,
            scope: activeBoost.scope,
            expiresAt: activeBoost.expiresAt,
            expiresAtText: formatLocalDateTime(activeBoost.expiresAt)
          }
        : null,
      quotaGuard: effective.quotaGuard || null,
      profiles: items,
      lessons: recentLessons(projectKey)
    }
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(`项目: ${projectName} (${projectKey})`)
      if (activeOverride) {
        console.log(`当前临时锁定: ${activeOverride.profileId} (${activeOverride.mode})`)
      }
      if (activeBoost) {
        console.log(
          `当前额度清仓优先: ${activeBoost.profileId}（${activeBoost.scope === 'free-only' ? '接管免费/默认档' : '接管除硬规则外全部'}，截止 ${formatLocalDateTime(activeBoost.expiresAt)} 自动关闭）`
        )
      }
      if (effective.quotaGuard?.enabled) console.log(`用量兜底: 剩余 ≤ ${effective.quotaGuard.minRemainingPercent}% 时自动降级迁移`)
      for (const p of items) {
        const tag = p.isDefault ? ' [默认]' : ''
        console.log(`- ${p.id}${tag}: ${p.name} — ${p.description}`)
      }
      if (payload.lessons.length) {
        console.log('近期教训（选档参考）:')
        for (const lesson of payload.lessons) {
          console.log(`- [${lesson.profileId}→${lesson.grade}] ${lesson.title}${lesson.note ? `：${lesson.note}` : ''}`)
        }
      }
    }
    process.exit(0)
  }

  if (cmd === 'route' || cmd === 'dispatch') {
    const title = String(flags.title || '').trim()
    const spec = readSpec(flags)
    if (!title) {
      console.error('错误: 缺少 --title')
      process.exit(2)
    }
    if (cmd === 'dispatch' && !spec.trim()) {
      console.error('错误: dispatch 需要 --spec 或 --spec-file')
      process.exit(2)
    }

    const resolution = resolveRoute(config, {
      title,
      spec,
      profile: flags.profile,
      cwd,
      projectId,
      quotas: loadQuotas(config)
    })

    const effectiveWorktree =
      flags.worktree ||
      (resolution.profile.worktreePolicy && resolution.profile.worktreePolicy !== 'inherit'
        ? resolution.profile.worktreePolicy
        : 'current')

    if (cmd === 'route' || flags['dry-run']) {
      let previewCommand = ''
      if (resolution.runnerKind === 'custom' && resolution.customRunner) {
        if (resolution.customRunner.execMode === 'exec') {
          previewCommand = buildCustomCommand(resolution.customRunner, resolution.profile, '<spec>').commandLine
        } else {
          const inner = buildCustomCommand(resolution.customRunner, resolution.profile).commandLine
          previewCommand = `orca terminal create --worktree ${shellQuote(effectiveWorktree)} --command ${shellQuote(inner)} && orca terminal wait --for tui-idle && orca orchestration worker-start --terminal <handle>`
        }
      } else {
        const args = ['orchestration', 'worker-start', '--agent', resolution.profile.runnerId]
        if (resolution.profile.model) {
          args.push('--model', resolution.profile.model)
          if (resolution.profile.effort) args.push('--effort', resolution.profile.effort)
        }
        args.push('--worktree', effectiveWorktree, '--task-title', title, '--spec-file', '-')
        if (flags['keep-open']) args.push('--keep-open')
        previewCommand = `orca ${args.map(shellQuote).join(' ')}`
      }

      const out = {
        ok: true,
        dryRun: cmd === 'dispatch' && Boolean(flags['dry-run']),
        subtaskRouter: {
          projectKey: resolution.projectKey, projectName: resolution.projectName,
          profileId: resolution.profile.id, profileName: resolution.profile.name,
          source: resolution.source, sourceDetail: resolution.sourceDetail,
          runnerId: resolution.profile.runnerId, model: resolution.profile.model, effort: resolution.profile.effort,
          ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {})
        },
        projectKey: resolution.projectKey,
        projectName: resolution.projectName,
        source: resolution.source,
        sourceDetail: resolution.sourceDetail,
        ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {}),
        profile: resolution.profile,
        runnerKind: resolution.runnerKind,
        execMode:
          resolution.runnerKind === 'custom'
            ? resolution.customRunner.execMode
            : 'worker-start',
        commandPreview: previewCommand
      }
      if (flags['dry-run']) {
        appendHistory({
          id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          at: Date.now(),
          projectKey: resolution.projectKey,
          projectName: resolution.projectName,
          title,
          requestedProfile: flags.profile,
          matchedProfileId: resolution.profile.id,
          matchedProfileName: resolution.profile.name,
          source: resolution.source,
          sourceDetail: resolution.sourceDetail,
          ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {}),
          runnerId: resolution.profile.runnerId,
          runnerKind: resolution.runnerKind,
          model: resolution.profile.model,
          effort: resolution.profile.effort,
          execMode: 'dry-run',
          status: 'ok'
        })
      }
      console.log(JSON.stringify(out, null, 2))
      process.exit(0)
    }

    // Recursion depth guard (protects especially against unbounded exec nesting)
    const currentDepth = Number.parseInt(process.env.ORCA_SUBTASK_DEPTH || '0', 10) || 0
    const maxDepth = Number.parseInt(process.env.ORCA_SUBTASK_MAX_DEPTH || String(DEFAULT_MAX_DEPTH), 10) || DEFAULT_MAX_DEPTH
    if (currentDepth >= maxDepth) {
      console.error(
        JSON.stringify({
          ok: false,
          error: 'max_depth_exceeded',
          message: `子任务嵌套深度已达上限 (${currentDepth}/${maxDepth})，禁止继续向下派发。`
        })
      )
      process.exit(1)
    }

    const childEnv = {
      ...process.env,
      ORCA_SUBTASK_DEPTH: String(currentDepth + 1)
    }
    const orcaBin = getOrcaBin()
    const historyBase = {
      id: `hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      projectKey: resolution.projectKey,
      projectName: resolution.projectName,
      title,
      requestedProfile: flags.profile,
      matchedProfileId: resolution.profile.id,
      matchedProfileName: resolution.profile.name,
      source: resolution.source,
      sourceDetail: resolution.sourceDetail,
      ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {}),
      runnerId: resolution.profile.runnerId,
      runnerKind: resolution.runnerKind,
      model: resolution.profile.model,
      effort: resolution.profile.effort
    }

    const consumeOnceIfNeeded = () => {
      if (resolution.consumedOnceOverride && resolution.owner) {
        resolution.owner.override = null
        resolution.owner.updatedAt = Date.now()
        writeConfig(config)
      }
    }

    const emitEnrichedResult = (rawStdout, extraMeta) => {
      if (!rawStdout) return
      try {
        const parsed = JSON.parse(rawStdout)
        parsed.subtaskRouter = {
          projectKey: resolution.projectKey,
          projectName: resolution.projectName,
          profileId: resolution.profile.id,
          profileName: resolution.profile.name,
          source: resolution.source,
          sourceDetail: resolution.sourceDetail,
          ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {}),
          runnerId: resolution.profile.runnerId,
          model: resolution.profile.model,
          effort: resolution.profile.effort,
          ...extraMeta
        }
        process.stdout.write(`${JSON.stringify(parsed)}\n`)
      } catch {
        process.stdout.write(rawStdout)
      }
    }

    // 1. Built-in Orca agent -> worker-start
    if (resolution.runnerKind === 'builtin') {
      const args = ['orchestration', 'worker-start', '--agent', resolution.profile.runnerId]
      if (resolution.profile.model?.trim()) {
        args.push('--model', resolution.profile.model.trim())
        if (resolution.profile.effort?.trim()) {
          args.push('--effort', resolution.profile.effort.trim())
        }
      }
      if (effectiveWorktree) args.push('--worktree', effectiveWorktree)
      if (flags['keep-open']) args.push('--keep-open')
      if (flags.from) args.push('--from', flags.from)
      args.push('--task-title', title, '--spec-file', '-', '--json')

      const res = runCommand(orcaBin, args, { cwd, env: childEnv, input: spec })
      const ok = res.status === 0
      if (ok) consumeOnceIfNeeded()
      appendHistory({
        ...historyBase,
        ...(ok ? dispatchIdentifiers(res.stdout) : {}),
        execMode: 'worker-start',
        status: ok ? 'ok' : 'error',
        detail: ok ? undefined : (res.stderr || res.stdout || '').trim().slice(0, 300)
      })
      emitEnrichedResult(res.stdout, { execMode: 'worker-start' })
      if (res.stderr) process.stderr.write(res.stderr)
      process.exit(res.status ?? 1)
    }

    // 2. Custom CLI in non-interactive exec mode (Scheme E)
    const runner = resolution.customRunner
    if (runner.execMode === 'exec') {
      const built = buildCustomCommand(runner, resolution.profile, spec)
      const res = runCommand(built.executable, built.args, { cwd, env: childEnv })
      const ok = res.status === 0
      if (ok) consumeOnceIfNeeded()
      appendHistory({
        ...historyBase,
        execMode: 'exec',
        status: ok ? 'ok' : 'error',
        detail: ok ? undefined : (res.stderr || res.stdout || '').trim().slice(0, 300)
      })
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              ok,
              mode: 'exec',
              subtaskRouter: {
                projectKey: resolution.projectKey, profileId: resolution.profile.id, profileName: resolution.profile.name,
                source: resolution.source, sourceDetail: resolution.sourceDetail, runnerId: resolution.profile.runnerId,
                model: resolution.profile.model, effort: resolution.profile.effort,
                ...(resolution.quotaFallbackReason ? { originalProfileId: resolution.originalProfileId, quotaFallbackReason: resolution.quotaFallbackReason } : {})
              },
              route: {
                projectKey: resolution.projectKey,
                profile: resolution.profile.id,
                source: resolution.source,
                sourceDetail: resolution.sourceDetail,
                runner: runner.id,
                model: resolution.profile.model,
                effort: resolution.profile.effort
              },
              exitCode: res.status,
              stdout: res.stdout,
              stderr: res.stderr
            },
            null,
            2
          )
        )
      } else {
        if (res.stdout) process.stdout.write(res.stdout)
        if (res.stderr) process.stderr.write(res.stderr)
      }
      process.exit(res.status ?? 1)
    }

    // 3. Custom CLI in terminal-orchestration mode (Scheme C)
    const built = buildCustomCommand(runner, resolution.profile)
    const createArgs = [
      'terminal',
      'create',
      '--worktree',
      effectiveWorktree,
      '--title',
      `${runner.id}: ${title}`.slice(0, 60),
      '--command',
      built.commandLine,
      '--json'
    ]
    if (flags['keep-open']) createArgs.push('--keep-open')

    const created = runCommand(orcaBin, createArgs, { cwd, env: childEnv })
    if (created.status !== 0) {
      appendHistory({
        ...historyBase,
        execMode: 'terminal-orchestration',
        status: 'error',
        detail: `terminal create 失败: ${(created.stderr || created.stdout || '').trim().slice(0, 260)}`
      })
      if (created.stdout) process.stdout.write(created.stdout)
      if (created.stderr) process.stderr.write(created.stderr)
      process.exit(created.status ?? 1)
    }

    let handle = ''
    try {
      const parsed = JSON.parse(created.stdout)
      handle = parsed?.result?.terminal?.handle || ''
    } catch {
      handle = ''
    }
    if (!handle) {
      appendHistory({
        ...historyBase,
        execMode: 'terminal-orchestration',
        status: 'error',
        detail: '无法解析 terminal handle'
      })
      console.error('错误: terminal create 未返回有效 handle')
      process.exit(1)
    }

    const waitRes = runCommand(
      orcaBin,
      ['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', '20000', '--json'],
      { cwd, env: childEnv }
    )
    if (waitRes.status !== 0) {
      if (!flags['keep-open']) {
        runCommand(orcaBin, ['terminal', 'close', '--terminal', handle, '--json'], { cwd, env: childEnv })
      }
      appendHistory({
        ...historyBase,
        execMode: 'terminal-orchestration',
        status: 'error',
        detail: `等待 TUI 就绪超时: ${(waitRes.stderr || waitRes.stdout || '').trim().slice(0, 240)}`
      })
      if (waitRes.stdout) process.stdout.write(waitRes.stdout)
      if (waitRes.stderr) process.stderr.write(waitRes.stderr)
      process.exit(waitRes.status ?? 1)
    }

    const wsArgs = [
      'orchestration',
      'worker-start',
      '--terminal',
      handle,
      '--task-title',
      title,
      '--spec-file',
      '-',
      '--json'
    ]
    if (flags['keep-open']) wsArgs.push('--keep-open')
    if (flags.from) wsArgs.push('--from', flags.from)

    const started = runCommand(orcaBin, wsArgs, { cwd, env: childEnv, input: spec })
    const ok = started.status === 0
    if (ok) {
      consumeOnceIfNeeded()
    } else if (!flags['keep-open']) {
      runCommand(orcaBin, ['terminal', 'close', '--terminal', handle, '--json'], { cwd, env: childEnv })
    }
    appendHistory({
      ...historyBase,
      ...(ok ? dispatchIdentifiers(started.stdout) : {}),
      execMode: 'terminal-orchestration',
      status: ok ? 'ok' : 'error',
      detail: ok ? undefined : (started.stderr || started.stdout || '').trim().slice(0, 300)
    })
    emitEnrichedResult(started.stdout, {
      execMode: 'terminal-orchestration',
      cleanupHint:
        ok && !flags['keep-open']
          ? `收到 worker_done 后请执行: orca terminal close --terminal ${handle} --json`
          : undefined
    })
    if (started.stderr) process.stderr.write(started.stderr)
    process.exit(started.status ?? 1)
  }

  console.error(`未知命令: ${cmd}`)
  printHelp()
  process.exit(2)
}

main()
