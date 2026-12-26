import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import { GLOBAL_PROJECT_ID } from './types.ts'
import type { DispatchHistoryEntry } from './types.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendDispatchHistory, clearDispatchHistory, getConfigPaths, getRecentLessons, rateDispatchHistory } from './store.ts'

function historyEntry(id: string, projectKey = 'proj-a'): DispatchHistoryEntry {
  return {
    id, at: Number(id.replace(/\D/g, '')) || 1, projectKey, projectName: projectKey,
    title: `Task ${id}`, matchedProfileId: 'default', matchedProfileName: 'Default',
    source: 'default', sourceDetail: 'default', runnerId: 'codex', runnerKind: 'builtin',
    model: 'model', effort: 'high', execMode: 'worker-start', status: 'ok', dispatchId: `dispatch-${id}`
  }
}

test('bootstraps, saves custom profile, sets override, and previews route', async () => {
  const host = mockHost({
    storage: {
      __testMode: true,
      __mockProjects: [
        {
          id: 'proj-a',
          name: 'demo-app',
          path: '/repo/demo-app',
          kind: 'git',
          hostId: 'local'
        }
      ],
      __mockActiveProjectId: 'proj-a'
    }
  })

  const worker = await mountWorker(main, { host })
  const boot = await worker.request('router.bootstrap', { refreshModels: false })
  assert.equal(boot.activeProjectId, 'proj-a')
  assert.equal(boot.config.global.profiles.length, 4)
  assert.equal(boot.config.runners.length, 0)

  // Fork project to independent mode
  const forked = await worker.request('router.setProjectMode', {
    projectId: 'proj-a',
    projectName: 'demo-app',
    projectPath: '/repo/demo-app',
    inheritGlobal: false
  })
  assert.equal(forked.config.projects['proj-a'].inheritGlobal, false)

  // Save a new project-specific profile
  const saved = await worker.request('router.saveProfile', {
    projectId: 'proj-a',
    profile: {
      id: 'sql',
      name: 'SQL 专家',
      description: '慢查询调优与索引设计',
      runnerId: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'max',
      worktreePolicy: 'inherit'
    }
  })
  assert.ok(saved.config.projects['proj-a'].profiles.some((p) => p.id === 'sql'))

  // Preview route hitting the new profile
  const preview = await worker.request('router.preview', {
    projectId: 'proj-a',
    title: '优化工单列表慢查询',
    spec: '分析执行计划',
    profile: 'sql'
  })
  assert.equal(preview.source, 'profile')
  assert.equal(preview.profile.id, 'sql')
  assert.equal(preview.profile.effort, 'max')

  // Ensure global config was not polluted
  assert.equal(saved.config.global.profiles.some((p) => p.id === 'sql'), false)

  // Override on global works cleanly too
  const locked = await worker.request('router.setOverride', {
    projectId: GLOBAL_PROJECT_ID,
    override: { enabled: true, mode: 'once', profileId: 'fast' }
  })
  assert.equal(locked.config.global.override?.profileId, 'fast')

  // Reset boost saves and clears cleanly
  const boosted = await worker.request('router.setResetBoost', {
    projectId: GLOBAL_PROJECT_ID,
    resetBoost: {
      enabled: true,
      profileId: 'fast',
      expiresAt: Date.now() + 3600_000,
      scope: 'free-only'
    }
  })
  assert.equal(boosted.config.global.resetBoost?.profileId, 'fast')
  const cleared = await worker.request('router.setResetBoost', {
    projectId: GLOBAL_PROJECT_ID,
    resetBoost: null
  })
  assert.equal(cleared.config.global.resetBoost, null)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('rates history in test storage and broadcasts the updated state', async () => {
  const host = mockHost({ storage: { __testMode: true, __mockHistory: [historyEntry('entry1')] } })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('router.rateHistory', {
    dispatchId: 'dispatch-entry1', grade: 'rework', note: 'Needs more coverage'
  })
  assert.equal(result.history[0].feedback?.grade, 'rework')
  assert.equal(result.history[0].feedback?.note, 'Needs more coverage')
  assert.ok((result.history[0].feedback?.at || 0) > 0)
  assert.deepEqual((await worker.request('router.getHistory')).history, result.history)
  assert.ok(worker.posts.some((post) => post.event === 'router.stateChanged' &&
    JSON.stringify(post.payload) === JSON.stringify(result)))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('archives dispatches and feedback while retaining recent history and project lessons', () => {
  const dir = mkdtempSync(join(tmpdir(), 'subtask-router-test-'))
  try {
    for (let i = 1; i <= 101; i += 1) appendDispatchHistory(historyEntry(`entry${i}`, i === 101 ? 'proj-b' : 'proj-a'), dir)
    const rated = rateDispatchHistory({ dispatchId: 'dispatch-entry100', grade: 'rework', note: 'Retry' }, dir)
    assert.equal(rated.length, 100)
    assert.equal(rated.find((entry) => entry.id === 'entry100')?.feedback?.note, 'Retry')
    rateDispatchHistory({ entryId: 'entry101', grade: 'escalated' }, dir)
    assert.equal(getRecentLessons('proj-a', 5, dir).length, 1)
    assert.equal(getRecentLessons(GLOBAL_PROJECT_ID, 5, dir)[0].title, 'Task entry101')
    const { archivePath } = getConfigPaths(dir)
    const events = readFileSync(archivePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(events.length, 103)
    assert.equal(events[101].type, 'feedback')
    assert.equal(events[101].dispatchId, 'dispatch-entry100')
    assert.equal(events[102].note, undefined)
    clearDispatchHistory(dir)
    assert.equal(readFileSync(archivePath, 'utf8').trim().split('\n').length, 103)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saves quota guard and applies mock quotas in preview; profile references follow edits', async () => {
  const host = mockHost({ storage: { __testMode: true, __mockQuotas: [
    { provider: 'antigravity', modelGroup: 'gemini', label: 'Gemini', status: 'ok', effectiveRemainingPercent: 8, nearestResetsAt: null, windows: [], updatedAt: Date.now() },
    { provider: 'codex', modelGroup: 'all', label: 'Codex', status: 'ok', effectiveRemainingPercent: 98, nearestResetsAt: null, windows: [], updatedAt: Date.now() }
  ] } })
  const worker = await mountWorker(main, { host })
  const saved = await worker.request('router.setQuotaGuard', { projectId: GLOBAL_PROJECT_ID,
    quotaGuard: { enabled: true, minRemainingPercent: 10, defaultFallbackProfileId: 'review' } })
  assert.equal(saved.config.global.quotaGuard?.minRemainingPercent, 10)
  const preview = await worker.request('router.preview', { projectId: GLOBAL_PROJECT_ID, title: 'test', spec: '', profile: 'deep' })
  assert.equal(preview.source, 'quota-fallback')
  assert.equal(preview.profile.id, 'fast')
  const profile = saved.config.global.profiles.find((p) => p.id === 'fast')!
  const renamed = await worker.request('router.saveProfile', { projectId: GLOBAL_PROJECT_ID, previousId: 'fast', profile: { ...profile, id: 'fast-new' } })
  assert.equal(renamed.config.global.profiles.find((p) => p.id === 'deep')?.fallbackProfileId, 'fast-new')
  const deleted = await worker.request('router.deleteProfile', { projectId: GLOBAL_PROJECT_ID, profileId: 'review' })
  assert.equal(deleted.config.global.quotaGuard?.defaultFallbackProfileId, undefined)
  assert.equal(deleted.config.global.profiles.find((p) => p.id === 'fast-new')?.fallbackProfileId, 'default')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
