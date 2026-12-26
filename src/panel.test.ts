import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { assert, test } from 'orca/testing'
import { createDefaultConfig, resolveRoute } from './router.ts'
import { syncInstalledIntegrationIfPresent } from './store.ts'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('panel.html exists, inline scripts parse cleanly, and has no external links or personal paths', () => {
  const htmlPath = join(PLUGIN_ROOT, 'src', 'panel.html')
  assert.ok(existsSync(htmlPath), 'src/panel.html should exist')
  const html = readFileSync(htmlPath, 'utf8')

  // No external URLs or local absolute home paths
  assert.equal(/https?:\/\//i.test(html), false, 'panel.html must not contain external http(s) URLs')
  assert.equal(
    /\/Users\/|\/home\/|C:\\Users\\/i.test(html),
    false,
    'panel.html must not contain hardcoded local absolute paths'
  )

  // Parse all inline <script> blocks with vm.Script
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  let scriptCount = 0
  while ((match = scriptRegex.exec(html)) !== null) {
    scriptCount += 1
    assert.doesNotThrow(() => {
      new vm.Script(match![1], { filename: `panel.html#script-${scriptCount}` })
    }, `inline script #${scriptCount} must parse without syntax errors`)
  }
  assert.ok(scriptCount > 0, 'panel.html should contain at least one inline script')
})

test('syncInstalledIntegrationIfPresent updates stale wrapper and skips when not installed', () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'subtask-router-sync-home-'))
  const oldRoot = join(tempHome, 'old-plugin-v1')
  const newRoot = join(tempHome, 'new-plugin-v2')
  const prevHome = process.env.HOME
  process.env.HOME = tempHome
  try {
    mkdirSync(join(newRoot, 'bin'), { recursive: true })
    mkdirSync(join(newRoot, 'skill'), { recursive: true })
    writeFileSync(join(newRoot, 'bin', 'orca-subtask.mjs'), '// new cli\n', 'utf8')
    writeFileSync(join(newRoot, 'skill', 'SKILL.md'), '# Updated Skill\n', 'utf8')

    const cliInstalledPath = join(tempHome, '.local', 'bin', 'orca-subtask')
    const skillInstalledPath = join(tempHome, '.agents', 'skills', 'subtask-router', 'SKILL.md')

    // 1. Not installed -> must not create wrapper or skill
    const skipped = syncInstalledIntegrationIfPresent(newRoot, join(tempHome, 'config'))
    assert.equal(skipped, false)
    assert.equal(existsSync(cliInstalledPath), false)
    assert.equal(existsSync(skillInstalledPath), false)

    // 2. Installed pointing to old path -> must rewrite wrapper and update skill
    mkdirSync(dirname(cliInstalledPath), { recursive: true })
    writeFileSync(
      cliInstalledPath,
      `#!/usr/bin/env bash\nset -euo pipefail\nexec node "${join(oldRoot, 'bin', 'orca-subtask.mjs')}" "$@"\n`,
      'utf8'
    )
    const updated = syncInstalledIntegrationIfPresent(newRoot, join(tempHome, 'config'))
    assert.equal(updated, true)
    const wrapperContent = readFileSync(cliInstalledPath, 'utf8')
    assert.ok(wrapperContent.includes(`"${join(newRoot, 'bin', 'orca-subtask.mjs')}"`))
    assert.equal(readFileSync(skillInstalledPath, 'utf8'), '# Updated Skill\n')

    // 3. Already pointing to current pluginRoot -> returns false (idempotent)
    const noop = syncInstalledIntegrationIfPresent(newRoot, join(tempHome, 'config'))
    assert.equal(noop, false)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('default config uses built-in Orca agents only and supports adding custom runners', () => {
  const cfg = createDefaultConfig()
  assert.equal(cfg.runners.length, 0)
  assert.equal(cfg.global.profiles.length, 4)
  const rBuiltin = resolveRoute(cfg, {
    title: '常规改文案',
    spec: '调整按钮文字'
  })
  assert.equal(rBuiltin.runnerKind, 'builtin')
  assert.equal(rBuiltin.profile.id, 'default')
  assert.equal(rBuiltin.profile.runnerId, 'codex')

  cfg.runners.push({
    id: 'my-cli',
    name: 'My CLI',
    command: '/usr/local/bin/my-cli',
    baseArgs: ['-y'],
    modelFlag: '-m',
    effortTemplate: '-c model_reasoning_effort={effort}',
    execMode: 'terminal-orchestration',
    execSubcommand: 'exec',
    knownModels: ['custom-model']
  })
  cfg.global.profiles.push({
    id: 'custom',
    name: '自定义档位',
    description: '调用外部 CLI',
    runnerId: 'my-cli',
    model: 'custom-model',
    effort: '',
    worktreePolicy: 'inherit'
  })
  const rCustom = resolveRoute(cfg, {
    title: '自定义任务',
    spec: '通过自定义 CLI 执行',
    profile: 'custom'
  })
  assert.equal(rCustom.runnerKind, 'custom')
  assert.equal(rCustom.profile.id, 'custom')
  assert.ok(rCustom.commandPreview.includes('/usr/local/bin/my-cli'))
})
