/**
 * Claude Code model catalog read from a shared `settings.json`.
 * CC Switch writes the active provider into `env`; this reader never starts the CLI.
 * @module
 */

import { readFileSync, statSync } from 'node:fs'

/** Context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or not a positive integer. */
export const CLAUDE_SETTINGS_CONTEXT_FALLBACK = 1_000_000

/** Most parsed settings documents kept; one process reads a handful of paths. */
const MAX_CACHED_DOCUMENTS = 8

/** One parsed settings document and the file state it was read from. */
interface CachedDocument {
  readonly mtimeMs: number
  readonly size: number
  readonly value: unknown
}

/**
 * Parsed settings documents by absolute path. The catalog is read on every model query
 * (selection, roster, resolution), so the file is parsed once per change instead of once per read.
 */
const documents = new Map<string, CachedDocument>()

/**
 * Forget the parsed document of one settings file, or of every file.
 * @param file - absolute path whose cached document is dropped; omission drops all.
 */
export function invalidateClaudeSettings(file?: string): void {
  if (file === undefined) documents.clear()
  else documents.delete(file)
}

/** Effort defaults written by CC Switch into `settings.json`. */
export interface ClaudeSettingsEffort {
  /** Top-level `effortLevel`, when it is a non-empty string. */
  readonly effortLevel?: string
  /** `modelSettings[id].effortLevel`, keyed by model id. */
  readonly byModel: Readonly<Record<string, string>>
}

/** One model derived from Claude Code settings. */
export interface ClaudeSettingsModel {
  /** Model id passed to `claude --model`. */
  readonly id: string
  /** Name shown in model selectors. */
  readonly name: string
  /** Whether a blank Session that switches to this engine records this model. */
  readonly default: boolean
  /** Combined request and response context in tokens. */
  readonly contextWindow: number
}

const MODEL_SLOTS = [
  ['ANTHROPIC_MODEL', 'ANTHROPIC_MODEL_NAME'],
  ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME'],
  ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME'],
  ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME'],
  ['ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME'],
] as const

/**
 * Read model rows from a parsed Claude Code settings document.
 * Duplicate ids collapse to one row. The display name is the first matching `*_MODEL_NAME`.
 * The default row is `ANTHROPIC_MODEL` when that id is present, otherwise the first row.
 * @param value - parsed `settings.json`.
 * @param contextFallback - context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or invalid.
 * @returns the models, or undefined when `env` lists no model id.
 */
export function claudeModelsFromSettings(
  value: unknown,
  contextFallback = CLAUDE_SETTINGS_CONTEXT_FALLBACK,
): ClaudeSettingsModel[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const env: unknown = Reflect.get(value, 'env')
  if (typeof env !== 'object' || env === null) return undefined
  const contextWindow = positiveInteger(Reflect.get(env, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW')) ?? contextFallback
  const rows: Array<{ id: string; name?: string }> = []
  for (const [idKey, nameKey] of MODEL_SLOTS) {
    const id = text(Reflect.get(env, idKey))
    if (id === undefined) continue
    const name = text(Reflect.get(env, nameKey))
    const existing = rows.find(row => row.id === id)
    if (existing === undefined) rows.push(name === undefined ? { id } : { id, name })
    else if (existing.name === undefined && name !== undefined) existing.name = name
  }
  if (rows.length === 0) return undefined
  const primary = text(Reflect.get(env, 'ANTHROPIC_MODEL'))
  const defaultId = primary !== undefined && rows.some(row => row.id === primary) ? primary : rows[0]!.id
  return rows.map(row => ({
    id: row.id,
    name: row.name ?? row.id,
    default: row.id === defaultId,
    contextWindow,
  }))
}

/**
 * Read effort defaults from a parsed Claude Code settings document.
 * `modelSettings` entries override the top-level `effortLevel` for that model id.
 * @param value - parsed `settings.json`.
 * @returns the effort defaults; both are absent when the document names none.
 */
export function claudeEffortFromSettings(value: unknown): ClaudeSettingsEffort {
  if (typeof value !== 'object' || value === null) return { byModel: {} }
  const effortLevel = text(Reflect.get(value, 'effortLevel'))
  const byModel: Record<string, string> = {}
  const settings: unknown = Reflect.get(value, 'modelSettings')
  if (typeof settings === 'object' && settings !== null) {
    for (const [id, row] of Object.entries(settings)) {
      if (typeof row !== 'object' || row === null) continue
      const effort = text(Reflect.get(row, 'effortLevel'))
      if (effort !== undefined) byModel[id] = effort
    }
  }
  return { byModel, ...effortLevel === undefined ? {} : { effortLevel } }
}

/**
 * Read model rows from a Claude Code `settings.json` file.
 * @param file - absolute or relative path of `settings.json`.
 * @param contextFallback - context window used when the compact-window field is absent or invalid.
 * @returns the models, or undefined when the file is missing, unreadable, invalid, or has no model id.
 */
export function readClaudeSettingsFile(
  file: string,
  contextFallback = CLAUDE_SETTINGS_CONTEXT_FALLBACK,
): ClaudeSettingsModel[] | undefined {
  const document = readSettingsDocument(file)
  return document === undefined ? undefined : claudeModelsFromSettings(document, contextFallback)
}

/**
 * Read effort defaults from a Claude Code `settings.json` file.
 * @param file - absolute or relative path of `settings.json`.
 * @returns the effort defaults, or an empty result when the file is missing or invalid.
 */
export function readClaudeSettingsEffort(file: string): ClaudeSettingsEffort {
  const document = readSettingsDocument(file)
  return document === undefined ? { byModel: {} } : claudeEffortFromSettings(document)
}

function readSettingsDocument(file: string): unknown {
  try {
    const stats = statSync(file)
    const cached = documents.get(file)
    if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.value
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (documents.size >= MAX_CACHED_DOCUMENTS) {
      const oldest = documents.keys().next()
      if (oldest.done !== true) documents.delete(oldest.value)
    }
    documents.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, value })
    return value
  } catch (error: unknown) {
    // A missing file, a partial write, or invalid JSON keeps the configured models.
    void error
    documents.delete(file)
    return undefined
  }
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function positiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d*$/u.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  return undefined
}
