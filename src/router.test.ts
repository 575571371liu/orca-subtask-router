import { assert, test } from 'orca/testing'
import {
  buildCustomRunnerCommand,
  cloneProjectFromGlobal,
  createDefaultConfig,
  resolveRoute
} from './router.ts'
import type { CustomRunner } from './types.ts'

function createSampleCustomRunner(): CustomRunner {
  return {
    id: 'my-cli',
    name: 'My Custom CLI',
    command: '/usr/local/bin/my-cli',
    baseArgs: ['-y'],
    modelFlag: '-m',
    effortTemplate: '-c model_reasoning_effort={effort}',
    execMode: 'terminal-orchestration',
    execSubcommand: 'exec',
    knownModels: ['custom-flash', 'custom-pro'],
    notes: 'Sample custom runner'
  }
}

test('routes by priority: override > hard rule > semantic profile > default', () => {
  const cfg = createDefaultConfig()
  cfg.projects['p1'] = cloneProjectFromGlobal(
    cfg.global,
    { id: 'p1', name: 'demo-app', path: '/repo/demo-app' },
    false
  )

  // 1. Semantic profile match
  const rProfile = resolveRoute(cfg, {
    cwd: '/repo/demo-app/services/api',
    title: '补充单元测试',
    spec: '给用户模块补边界测试',
    profile: 'review'
  })
  assert.equal(rProfile.projectKey, 'p1')
  assert.equal(rProfile.source, 'profile')
  assert.equal(rProfile.profile.id, 'review')
  assert.equal(rProfile.runnerKind, 'builtin')

  // 2. Hard rule overrides semantic profile ("fast" overridden to "deep")
  const rRule = resolveRoute(cfg, {
    projectId: 'p1',
    title: '新增字段 migration',
    spec: '调整表结构',
    profile: 'fast'
  })
  assert.equal(rRule.source, 'rule')
  assert.equal(rRule.profile.id, 'deep')
  assert.equal(rRule.profile.runnerId, 'antigravity')
  assert.equal(rRule.runnerKind, 'builtin')

  // 3. Unknown profile falls back safely to default
  const rFallback = resolveRoute(cfg, {
    projectId: 'p1',
    title: '常规改文案',
    spec: '更新按钮文字',
    profile: 'nonexistent-tier'
  })
  assert.equal(rFallback.source, 'fallback')
  assert.equal(rFallback.profile.id, 'default')

  // 4. Temporary override beats both rules and requested profile
  cfg.projects['p1'].override = {
    enabled: true,
    mode: 'once',
    profileId: 'fast'
  }
  const rOverride = resolveRoute(cfg, {
    projectId: 'p1',
    title: '数据库迁移权限改造',
    spec: '高危改动',
    profile: 'deep'
  })
  assert.equal(rOverride.source, 'override')
  assert.equal(rOverride.profile.id, 'fast')
  assert.equal(rOverride.consumedOnceOverride, true)
})

test('expired date override is ignored', () => {
  const cfg = createDefaultConfig()
  cfg.global.override = {
    enabled: true,
    mode: 'today',
    expiresAt: '2026-01-01',
    profileId: 'fast'
  }
  const res = resolveRoute(cfg, {
    title: '常规任务',
    spec: '实现接口',
    now: new Date('2026-12-25T10:00:00+08:00')
  })
  assert.equal(res.source, 'default')
  assert.equal(res.profile.id, 'default')
})

test('builds custom CLI commands for both terminal-orchestration and exec modes', () => {
  const runner = createSampleCustomRunner()
  const profile = {
    id: 'custom-default',
    name: '自定义默认',
    description: '使用自定义 CLI',
    runnerId: runner.id,
    model: 'custom-flash',
    effort: 'high',
    worktreePolicy: 'inherit' as const
  }

  const tui = buildCustomRunnerCommand(runner, profile)
  assert.equal(
    tui.commandLine,
    '/usr/local/bin/my-cli -y -m custom-flash -c model_reasoning_effort=high'
  )

  const execBuilt = buildCustomRunnerCommand(runner, profile, { execPrompt: 'hello world' })
  assert.equal(
    execBuilt.commandLine,
    "/usr/local/bin/my-cli exec -y -m custom-flash -c model_reasoning_effort=high 'hello world'"
  )
})

test('quota reset boost prioritizes expiring quota before deadline, preserves hard rules, and auto-expires', () => {
  const cfg = createDefaultConfig()
  const customRunner = createSampleCustomRunner()
  cfg.runners.push(customRunner)
  cfg.global.profiles.push({
    id: 'custom-free',
    name: '自定义池',
    description: '自定义 CLI 档位',
    runnerId: customRunner.id,
    model: 'custom-flash',
    effort: '',
    worktreePolicy: 'inherit'
  })

  const now = new Date('2026-12-26T12:00:00+08:00')
  const expiresAt = new Date('2026-12-26T16:00:00+08:00').getTime()

  cfg.global.resetBoost = {
    enabled: true,
    profileId: 'fast',
    expiresAt,
    scope: 'free-only'
  }

  // Default task gets upgraded to expiring paid profile 'fast'
  const boostedDefault = resolveRoute(cfg, {
    title: '修一个普通文案 bug',
    spec: '调整提示语',
    now
  })
  assert.equal(boostedDefault.source, 'reset-boost')
  assert.equal(boostedDefault.profile.id, 'fast')

  // Custom runner profile also gets upgraded in 'free-only' scope
  const boostedCustom = resolveRoute(cfg, {
    title: '审查代码',
    spec: '检查单测',
    profile: 'custom-free',
    now
  })
  assert.equal(boostedCustom.source, 'reset-boost')
  assert.equal(boostedCustom.profile.id, 'fast')

  // Explicit paid 'deep' stays 'deep' under 'free-only'
  const keptDeep = resolveRoute(cfg, {
    title: '设计核心模块',
    spec: '架构方案',
    profile: 'deep',
    now
  })
  assert.equal(keptDeep.source, 'profile')
  assert.equal(keptDeep.profile.id, 'deep')

  // Hard rule always wins even under 'all-non-rule'
  cfg.global.resetBoost.scope = 'all-non-rule'
  const ruleWins = resolveRoute(cfg, {
    title: '新增表 migration',
    spec: '安全权限字段',
    profile: 'default',
    now
  })
  assert.equal(ruleWins.source, 'rule')
  assert.equal(ruleWins.profile.id, 'deep')

  // Auto-expires once reset time is reached -> falls back to default
  const afterReset = resolveRoute(cfg, {
    title: '修一个普通文案 bug',
    spec: '调整提示语',
    now: new Date('2026-12-26T16:01:00+08:00')
  })
  assert.equal(afterReset.source, 'default')
  assert.equal(afterReset.profile.id, 'default')
})

function quota(provider: string, remaining: number, modelGroup: 'all' | 'gemini' | 'third-party' = 'all') {
  return { provider, modelGroup, label: provider, status: 'ok' as const,
    effectiveRemainingPercent: remaining, nearestResetsAt: null, windows: [], updatedAt: Date.now() }
}

test('quota guard migrates along fallback chain and rebuilds commands', () => {
  const cfg = createDefaultConfig()
  const customRunner = createSampleCustomRunner()
  cfg.runners.push(customRunner)
  cfg.global.profiles.push({
    id: 'custom-pro',
    name: '自定义主力',
    description: '自定义 CLI 兜底档',
    runnerId: customRunner.id,
    model: 'custom-pro',
    effort: '',
    worktreePolicy: 'inherit'
  })
  const fast = cfg.global.profiles.find((p) => p.id === 'fast')!
  fast.fallbackProfileId = 'custom-pro'

  const gemini = quota('antigravity', 8, 'gemini')
  let result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas: [gemini, quota('codex', 98)] })
  assert.equal(result.source, 'quota-fallback')
  assert.equal(result.originalProfileId, 'deep')
  assert.equal(result.profile.id, 'fast')
  assert.ok(result.commandPreview.includes('gpt-6.1-terra'))
  result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas: [gemini, quota('codex', 5)] })
  assert.equal(result.profile.id, 'custom-pro')
  assert.equal(result.runnerKind, 'custom')
  assert.ok(result.sourceDetail.includes('硬核攻坚 → 付费甜点 → 自定义主力'))
  assert.ok(result.cliArgs.includes('custom-pro'))
})

test('quota guard breaks cycles, protects boost, and can be disabled', () => {
  const cfg = createDefaultConfig()
  const customRunner = createSampleCustomRunner()
  cfg.runners.push(customRunner)
  cfg.global.profiles.push({
    id: 'custom-pro',
    name: '自定义主力',
    description: '自定义 CLI 兜底档',
    runnerId: customRunner.id,
    model: 'custom-pro',
    effort: '',
    worktreePolicy: 'inherit'
  })
  const deep = cfg.global.profiles.find((p) => p.id === 'deep')!
  const fast = cfg.global.profiles.find((p) => p.id === 'fast')!
  fast.fallbackProfileId = deep.id
  const quotas = [quota('antigravity', 8, 'gemini'), quota('codex', 5)]
  let result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas })
  assert.equal(result.source, 'quota-fallback')
  assert.equal(result.runnerKind, 'custom')
  cfg.global.resetBoost = { enabled: true, profileId: 'fast', scope: 'free-only', expiresAt: Date.now() + 60_000 }
  result = resolveRoute(cfg, { title: 'task', spec: '', quotas })
  assert.equal(result.source, 'quota-fallback')
  assert.equal(result.originalProfileId, 'fast')
  cfg.global.quotaGuard!.enabled = false
  result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas })
  assert.equal(result.profile.id, 'deep')
  assert.equal(result.source, 'profile')
})

test('quota matching selects the proper pool, tolerates missing data and warns if every profile is blocked', () => {
  const cfg = createDefaultConfig()
  cfg.global.profiles = cfg.global.profiles.filter((p) => p.id === 'deep' || p.id === 'fast')
  const quotas = [quota('antigravity', 5, 'third-party'), quota('antigravity', 20, 'gemini'), quota('codex', 0)]
  let result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas })
  assert.equal(result.source, 'profile')
  cfg.global.profiles.find((p) => p.id === 'deep')!.model = 'claude-test'
  result = resolveRoute(cfg, { title: 'task', spec: '', profile: 'deep', quotas })
  assert.equal(result.profile.id, 'deep')
  assert.ok(result.sourceDetail.includes('没有可用'))
})
