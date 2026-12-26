import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createDefaultConfig } from './router.ts'
import type { DispatchHistoryEntry, FeedbackGrade, HistoryLesson, IntegrationStatus, ProviderQuotaInfo, RouterConfig } from './types.ts'

const MAX_HISTORY_ENTRIES = 100

export function resolveConfigDir(overrideDir?: string): string {
  if (overrideDir) return overrideDir
  const envDir = process.env.ORCA_SUBTASK_ROUTER_DIR?.trim()
  if (envDir) return envDir
  const orcaHome = process.env.ORCA_HOME?.trim() || join(homedir(), '.orca')
  return join(orcaHome, 'subtask-router')
}

export function getConfigPaths(overrideDir?: string): {
  dir: string
  configPath: string
  historyPath: string
  archivePath: string
  quotasCachePath: string
} {
  const dir = resolveConfigDir(overrideDir)
  return {
    dir,
    configPath: join(dir, 'config.json'),
    historyPath: join(dir, 'history.json'),
    archivePath: join(dir, 'history.jsonl'),
    quotasCachePath: join(dir, 'quotas-cache.json')
  }
}

export function readQuotasCache(maxAgeMs = 60_000, overrideDir?: string): ProviderQuotaInfo[] | null {
  try {
    const raw = JSON.parse(readFileSync(getConfigPaths(overrideDir).quotasCachePath, 'utf8'))
    const age = Date.now() - raw.cachedAt
    return typeof raw.cachedAt === 'number' && age >= 0 && age <= maxAgeMs && Array.isArray(raw.quotas)
      ? raw.quotas as ProviderQuotaInfo[] : null
  } catch { return null }
}

export function writeQuotasCache(quotas: ProviderQuotaInfo[], overrideDir?: string): void {
  const { dir, quotasCachePath } = getConfigPaths(overrideDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(quotasCachePath, `${JSON.stringify({ cachedAt: Date.now(), quotas })}\n`, 'utf8')
}

export function readRouterConfig(overrideDir?: string): RouterConfig {
  const { configPath } = getConfigPaths(overrideDir)
  if (!existsSync(configPath)) {
    return createDefaultConfig()
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<RouterConfig>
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

export function writeRouterConfig(config: RouterConfig, overrideDir?: string): void {
  const { dir, configPath } = getConfigPaths(overrideDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
}

export function readDispatchHistory(overrideDir?: string): DispatchHistoryEntry[] {
  const { historyPath } = getConfigPaths(overrideDir)
  if (!existsSync(historyPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(historyPath, 'utf8'))
    return Array.isArray(parsed) ? (parsed as DispatchHistoryEntry[]) : []
  } catch {
    return []
  }
}

export function appendDispatchHistory(entry: DispatchHistoryEntry, overrideDir?: string): DispatchHistoryEntry[] {
  const { dir, historyPath, archivePath } = getConfigPaths(overrideDir)
  mkdirSync(dir, { recursive: true })
  const current = readDispatchHistory(overrideDir)
  const next = [entry, ...current].slice(0, MAX_HISTORY_ENTRIES)
  writeFileSync(historyPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  appendFileSync(archivePath, `${JSON.stringify(entry)}\n`, 'utf8')
  return next
}

export function rateDispatchHistory(
  input: { entryId?: string; dispatchId?: string; grade: FeedbackGrade; note?: string },
  overrideDir?: string
): DispatchHistoryEntry[] {
  if (!['pass', 'rework', 'escalated'].includes(input.grade)) throw new Error('Invalid feedback grade')
  const history = readDispatchHistory(overrideDir)
  const entry = (input.entryId && history.find((item) => item.id === input.entryId)) ||
    (input.dispatchId && history.find((item) => item.dispatchId === input.dispatchId))
  if (!entry) throw new Error('Dispatch history entry not found')
  const at = Date.now()
  entry.feedback = { grade: input.grade, at, ...(input.note ? { note: input.note } : {}) }
  const { dir, historyPath, archivePath } = getConfigPaths(overrideDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(historyPath, `${JSON.stringify(history, null, 2)}\n`, 'utf8')
  appendFileSync(archivePath, `${JSON.stringify({
    type: 'feedback', at, entryId: entry.id, ...(entry.dispatchId ? { dispatchId: entry.dispatchId } : {}),
    projectKey: entry.projectKey, title: entry.title, matchedProfileId: entry.matchedProfileId,
    runnerId: entry.runnerId, model: entry.model, grade: input.grade, ...(input.note ? { note: input.note } : {})
  })}\n`, 'utf8')
  return history
}

export function getRecentLessons(projectKey: string, limit = 5, overrideDir?: string): HistoryLesson[] {
  return readDispatchHistory(overrideDir)
    .filter((entry): entry is DispatchHistoryEntry & { feedback: { grade: 'rework' | 'escalated'; at: number; note?: string } } =>
      (projectKey === '__global__' || entry.projectKey === projectKey) &&
      (entry.feedback?.grade === 'rework' || entry.feedback?.grade === 'escalated'))
    .sort((a, b) => b.at - a.at)
    .slice(0, Math.max(0, limit))
    .map((entry) => ({
      at: entry.at, projectKey: entry.projectKey, title: entry.title,
      profileId: entry.matchedProfileId, runnerId: entry.runnerId, model: entry.model,
      grade: entry.feedback.grade,
      ...(entry.feedback.note ? { note: entry.feedback.note } : {})
    }))
}

export function clearDispatchHistory(overrideDir?: string): void {
  const { dir, historyPath } = getConfigPaths(overrideDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(historyPath, '[]\n', 'utf8')
}

export function getIntegrationPaths(pluginRoot: string, overrideDir?: string): {
  configPath: string
  historyPath: string
  cliSourcePath: string
  cliInstalledPath: string
  skillSourcePath: string
  skillInstalledPath: string
} {
  const { configPath, historyPath } = getConfigPaths(overrideDir)
  return {
    configPath,
    historyPath,
    cliSourcePath: join(pluginRoot, 'bin', 'orca-subtask.mjs'),
    cliInstalledPath: join(homedir(), '.local', 'bin', 'orca-subtask'),
    skillSourcePath: join(pluginRoot, 'skill', 'SKILL.md'),
    skillInstalledPath: join(homedir(), '.agents', 'skills', 'subtask-router', 'SKILL.md')
  }
}

export function inspectIntegrationStatus(pluginRoot: string, overrideDir?: string): IntegrationStatus {
  const paths = getIntegrationPaths(pluginRoot, overrideDir)
  return {
    ...paths,
    cliInstalled: existsSync(paths.cliInstalledPath),
    skillInstalled: existsSync(paths.skillInstalledPath)
  }
}

function writeCliWrapper(cliInstalledPath: string, cliSourcePath: string): void {
  mkdirSync(dirname(cliInstalledPath), { recursive: true })
  // Generate a tiny wrapper pointing to the plugin folder's CLI script so edits stay in sync.
  const wrapper = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `exec node "${cliSourcePath}" "$@"`,
    ''
  ].join('\n')
  writeFileSync(cliInstalledPath, wrapper, 'utf8')
  chmodSync(cliInstalledPath, 0o755)
}

function syncSkillFiles(paths: { skillSourcePath: string; skillInstalledPath: string }): void {
  if (!existsSync(paths.skillSourcePath)) return
  mkdirSync(dirname(paths.skillInstalledPath), { recursive: true })
  copyFileSync(paths.skillSourcePath, paths.skillInstalledPath)
  const canonicalSkillDir = dirname(paths.skillInstalledPath)

  const geminiSkillsRoot = join(homedir(), '.gemini', 'config', 'skills')
  if (existsSync(geminiSkillsRoot)) {
    const geminiSkillDest = join(geminiSkillsRoot, 'subtask-router', 'SKILL.md')
    mkdirSync(dirname(geminiSkillDest), { recursive: true })
    copyFileSync(paths.skillSourcePath, geminiSkillDest)
  }

  for (const extraRoot of [join(homedir(), '.codex', 'skills')]) {
    if (!existsSync(extraRoot)) continue
    const linkPath = join(extraRoot, 'subtask-router')
    try {
      rmSync(linkPath, { recursive: true, force: true })
      symlinkSync(canonicalSkillDir, linkPath)
    } catch {
      // Best-effort symlink for sibling CLIs.
    }
  }
}

export function syncInstalledIntegrationIfPresent(pluginRoot: string, overrideDir?: string): boolean {
  const paths = getIntegrationPaths(pluginRoot, overrideDir)
  if (!existsSync(paths.cliInstalledPath) || !existsSync(paths.cliSourcePath)) {
    return false
  }
  let content = ''
  try {
    content = readFileSync(paths.cliInstalledPath, 'utf8')
  } catch {
    return false
  }
  if (!content.includes('orca-subtask.mjs')) {
    return false
  }
  const expectedTarget = `"${paths.cliSourcePath}"`
  if (content.includes(expectedTarget)) {
    return false
  }
  writeCliWrapper(paths.cliInstalledPath, paths.cliSourcePath)
  syncSkillFiles(paths)
  return true
}

export function installCliAndSkill(pluginRoot: string, overrideDir?: string): IntegrationStatus {
  const paths = getIntegrationPaths(pluginRoot, overrideDir)
  if (existsSync(paths.cliSourcePath)) {
    writeCliWrapper(paths.cliInstalledPath, paths.cliSourcePath)
  }
  syncSkillFiles(paths)
  return inspectIntegrationStatus(pluginRoot, overrideDir)
}
