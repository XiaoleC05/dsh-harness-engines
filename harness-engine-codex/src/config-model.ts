/**
 * Codex model catalog read from a shared `config.toml`.
 * Only the top-level `model` field, before the first table, is a catalog id.
 * The reader never starts the CLI and does not return other fields.
 * @module
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

/** The model named by a Codex `config.toml`. */
export interface CodexConfigModel {
  /** Model id passed to the Codex thread. */
  readonly id: string
  /** `model_context_window` when it is a positive integer. */
  readonly contextWindow?: number
  /** `model_reasoning_effort` when it is a non-empty string. */
  readonly effort?: string
  /** `model_catalog_json` path when it is a non-empty string. */
  readonly catalogFile?: string
}

/** Efforts one Codex catalog row advertises for a model. */
export interface CodexCatalogModel {
  /** `supported_reasoning_levels`, in catalog order. */
  readonly efforts: readonly string[]
  /** `default_reasoning_level` when it is one of `efforts`. */
  readonly defaultEffort?: string
  /** The greater of `context_window` and `max_context_window` when either is a positive integer. */
  readonly contextWindow?: number
}

/**
 * Read the top-level model from Codex config text.
 * Lines inside `[tables]` are ignored, so provider credentials there are not catalog fields.
 * @param text - `config.toml` text.
 * @returns the model, or undefined when no top-level `model` is set.
 */
export function codexModelFromConfig(text: string): CodexConfigModel | undefined {
  let id: string | undefined
  let contextWindow: number | undefined
  let effort: string | undefined
  let catalogFile: string | undefined
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) break
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const raw = trimmed.slice(eq + 1).trim()
    if (key === 'model') id = scalar(raw)
    else if (key === 'model_context_window') contextWindow = positiveInteger(scalar(raw))
    else if (key === 'model_reasoning_effort') effort = scalar(raw)
    else if (key === 'model_catalog_json') catalogFile = scalar(raw)
  }
  if (id === undefined) return undefined
  return {
    id,
    ...contextWindow === undefined ? {} : { contextWindow },
    ...effort === undefined ? {} : { effort },
    ...catalogFile === undefined ? {} : { catalogFile },
  }
}

/**
 * Read one model's advertised efforts from a CC Switch Codex catalog document.
 * @param value - parsed catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts, or undefined when the catalog has no matching row with a level.
 */
export function codexCatalogModel(value: unknown, modelId: string): CodexCatalogModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const models: unknown = Reflect.get(value, 'models')
  if (!Array.isArray(models)) return undefined
  const row = models.find(item => {
    if (typeof item !== 'object' || item === null) return false
    return Reflect.get(item, 'slug') === modelId || Reflect.get(item, 'id') === modelId
  })
  if (typeof row !== 'object' || row === null) return undefined
  const levels: unknown = Reflect.get(row, 'supported_reasoning_levels')
  const efforts: string[] = []
  if (Array.isArray(levels)) {
    for (const level of levels) {
      if (typeof level !== 'object' || level === null) continue
      const effort = text(Reflect.get(level, 'effort'))
      if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort)
    }
  }
  if (efforts.length === 0) return undefined
  const preferred = text(Reflect.get(row, 'default_reasoning_level'))
  const contextWindow = widest(positiveNumber(Reflect.get(row, 'context_window')), positiveNumber(Reflect.get(row, 'max_context_window')))
  return {
    efforts,
    ...preferred !== undefined && efforts.includes(preferred) ? { defaultEffort: preferred } : {},
    ...contextWindow === undefined ? {} : { contextWindow },
  }
}

/**
 * Read one model's advertised efforts from a CC Switch catalog file.
 * @param file - absolute or relative path of the catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts, or undefined when the file is missing, invalid, or has no matching row.
 */
export function readCodexCatalogModel(file: string, modelId: string): CodexCatalogModel | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return codexCatalogModel(parsed, modelId)
  } catch (error: unknown) {
    // A missing catalog or a partial write keeps the route's efforts.
    void error
    return undefined
  }
}

/**
 * Read the top-level model from a Codex `config.toml` file.
 * @param file - absolute or relative path of `config.toml`.
 * @returns the model, or undefined when the file is missing, unreadable, or has no top-level model.
 */
export function readCodexConfigFile(file: string): CodexConfigModel | undefined {
  try {
    const found = codexModelFromConfig(readFileSync(file, 'utf8'))
    if (found?.catalogFile === undefined) return found
    const catalogFile = isAbsolute(found.catalogFile) ? found.catalogFile : resolve(dirname(file), found.catalogFile)
    return { ...found, catalogFile }
  } catch (error: unknown) {
    // A missing file or a partial write keeps the configured models.
    void error
    return undefined
  }
}

function scalar(raw: string): string | undefined {
  if (raw.startsWith('\'')) {
    const end = raw.indexOf('\'', 1)
    if (end <= 1) return undefined
    return raw.slice(1, end)
  }
  if (raw.startsWith('"')) {
    let value = ''
    for (let i = 1; i < raw.length; i += 1) {
      const char = raw[i]!
      if (char === '\\') {
        const next = raw[i + 1]
        if (next === undefined) return undefined
        value += next
        i += 1
        continue
      }
      if (char === '"') return value.length === 0 ? undefined : value
      value += char
    }
    return undefined
  }
  const bare = raw.split(/\s+/u)[0] ?? ''
  const cleaned = bare.startsWith('#') ? '' : bare
  return cleaned.length === 0 ? undefined : cleaned
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9]\d*$/u.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  return typeof value === 'string' ? positiveInteger(value) : undefined
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function widest(...values: Array<number | undefined>): number | undefined {
  let best: number | undefined
  for (const value of values) {
    if (value !== undefined && (best === undefined || value > best)) best = value
  }
  return best
}
