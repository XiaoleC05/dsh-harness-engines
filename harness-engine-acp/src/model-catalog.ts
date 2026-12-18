/**
 * Read the Antigravity/agy effective model catalog from its local config JSON.
 * Only model metadata leaves this module: credentials elsewhere in the same document
 * are never returned, cached, logged, or included in derived rows.
 * @module
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'

/** One model row derived from agy's `models.list` variants. */
export interface AgyCatalogModel {
  readonly id: string
  readonly name: string
  readonly default: boolean
  readonly contextWindow?: number
  readonly efforts: readonly string[]
  readonly defaultEffort?: string
  readonly inputModalities: readonly ('text' | 'image')[]
}

/** Known effort suffixes used by agy model variants. */
const EFFORT_SUFFIXES = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** ACP agents also advertise an orchestrator built-in; the four CC Switch families are the catalog contract. */
const ACP_BUILTIN_MODEL_IDS = new Set(['gemini-pro-orchestrator'])
const MAX_CACHED_CATALOGS = 8
const DEFAULT_AGY_CONFIG_DIR = '.gemini'
const AGY_ROOT_SUBDIRS = new Set(['antigravity-cli', 'antigravity', 'config'])

interface CachedCatalog {
  readonly mtimeMs: number
  readonly size: number
  readonly value: readonly AgyCatalogModel[] | undefined
}

/** Derived catalogs by absolute path; raw configuration documents are never retained. */
const catalogs = new Map<string, CachedCatalog>()

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function variantParts(raw: string): { id: string; effort?: string } {
  const cut = raw.lastIndexOf('-')
  if (cut > 0) {
    const suffix = raw.slice(cut + 1).toLowerCase()
    if (EFFORT_SUFFIXES.has(suffix)) return { id: raw.slice(0, cut), effort: suffix }
  }
  return { id: raw }
}

function displayName(id: string): string {
  return id.split(/[-_]+/u).filter(Boolean).map(part => /^\d/u.test(part) ? part : part[0]!.toUpperCase() + part.slice(1)).join(' ')
}

/**
 * Derive model families from a parsed agy config document.
 * Variants such as `gemini-4-hydrogen-high` collapse into one family with efforts;
 * `models.defaultModelId` selects the default family and its default effort.
 * @param value - parsed `config.json`.
 * @returns derived rows, or undefined when the document lists no usable model.
 */
export function agyModelsFromConfig(value: unknown): AgyCatalogModel[] | undefined {
  if (!record(value) || !record(value.models)) return undefined
  const list = value.models.list
  if (!Array.isArray(list)) return undefined
  const defaultId = text(value.models.defaultModelId)
  const defaultVariant = defaultId === undefined ? undefined : variantParts(defaultId)
  const families = new Map<string, {
    readonly id: string
    readonly efforts: string[]
    contextWindow?: number
    supportsImages: boolean
    defaultEffort?: string
  }>()
  for (const entry of list) {
    if (!record(entry)) continue
    const rawId = text(entry.modelId)
    if (rawId === undefined) continue
    const { id, effort } = variantParts(rawId)
    if (ACP_BUILTIN_MODEL_IDS.has(id)) continue
    let family = families.get(id)
    if (family === undefined) {
      family = { id, efforts: [], supportsImages: false }
      families.set(id, family)
    }
    const window = positiveInteger(entry.maxTokens)
    if (window !== undefined) family.contextWindow = Math.max(family.contextWindow ?? 0, window)
    if (entry.supportsImages === true) family.supportsImages = true
    if (effort !== undefined) {
      if (!family.efforts.includes(effort)) family.efforts.push(effort)
      if (defaultVariant?.id === id && defaultVariant.effort === effort) family.defaultEffort = effort
    }
  }
  if (families.size === 0) return undefined
  const defaultFamily = defaultVariant !== undefined && families.has(defaultVariant.id)
    ? defaultVariant.id
    : families.values().next().value!.id
  return [...families.values()].map(family => {
    const defaultEffort = family.id === defaultFamily
      ? family.defaultEffort ?? defaultVariant?.effort
      : defaultVariant?.effort
    const supportedEffort = defaultEffort !== undefined && family.efforts.includes(defaultEffort) ? defaultEffort : undefined
    return {
      id: family.id,
      name: displayName(family.id),
      default: family.id === defaultFamily,
      ...(family.contextWindow === undefined ? {} : { contextWindow: family.contextWindow }),
      efforts: [...family.efforts],
      ...(supportedEffort === undefined ? {} : { defaultEffort: supportedEffort }),
      inputModalities: family.supportsImages ? ['text', 'image'] : ['text'],
    }
  })
}

/**
 * Read derived models from an agy config file. The cache stores only derived rows
 * keyed by modification time and size; unreadable or partial files return undefined.
 * @param file - absolute or relative path to agy's `config.json`.
 * @returns derived rows, or undefined when the file is unavailable or has no models.
 */
export function readAgyCatalogFile(file: string): readonly AgyCatalogModel[] | undefined {
  try {
    const stats = statSync(file)
    const cached = catalogs.get(file)
    if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.value
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
    const value = agyModelsFromConfig(parsed)
    if (catalogs.size >= MAX_CACHED_CATALOGS) {
      const oldest = catalogs.keys().next()
      if (oldest.done !== true) catalogs.delete(oldest.value)
    }
    catalogs.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, value })
    return value
  } catch {
    catalogs.delete(file)
    return undefined
  }
}

/**
 * Forget the cached derived catalog of one file, or all files.
 * @param file - absolute path whose cache is dropped; omission drops every entry.
 */
export function invalidateAgyCatalog(file?: string): void {
  if (file === undefined) catalogs.clear()
  else catalogs.delete(file)
}

interface AgyDiscoveryOptions {
  /** Home directory containing `.cc-switch` and the default `.gemini` profile. */
  readonly home?: string
}

function expandHome(dir: string, home: string): string {
  if (dir === '~') return home
  if (dir.startsWith('~/') || dir.startsWith('~\\')) {
    return dir.slice(2).split(/[\\/]+/u).filter(Boolean).reduce((path, part) => join(path, part), home)
  }
  return dir
}

/** CC Switch settings file holding the optional `agyConfigDir` override. */
export function agySwitchSettingsFile(home: string = homedir()): string {
  return join(home, '.cc-switch', 'settings.json')
}

/**
 * Normalize CC Switch's Antigravity root override like `agy_root_from_override`:
 * trim, expand `~`, and move `antigravity-cli` / `antigravity` / `config` up to their parent.
 * Relative paths stay unresolved: guessing them under the home directory would read the wrong file.
 * @param dir - raw `agyConfigDir` setting value.
 * @param home - home directory used for `~` expansion.
 * @returns an absolute shared root, or undefined when the override is blank or relative.
 */
export function normalizeAgyRootDir(dir: string, home: string = homedir()): string | undefined {
  const trimmed = dir.trim()
  if (trimmed.length === 0) return undefined
  const expanded = expandHome(trimmed, home)
  if (!isAbsolute(expanded)) return undefined
  const normalized = normalize(expanded)
  if (!AGY_ROOT_SUBDIRS.has(basename(normalized))) return normalized
  const parent = dirname(normalized)
  return parent === normalized ? normalized : parent
}

/**
 * Resolve the local agy config path without reading any credentials.
 * An explicit `modelCatalogFile` wins; otherwise CC Switch's normalized `agyConfigDir`
 * is authoritative (missing or relative override does not fall back). Only an absent override
 * uses the default `~/.gemini/config/config.json`. Private CC Switch provider dirs are never scanned.
 * @param configured - explicit `modelCatalogFile`, when configured.
 * @param options - home directory override for deterministic discovery.
 * @returns an existing config file path, or undefined when none is available.
 */
export function resolveAgyCatalogFile(configured: string | undefined, options: AgyDiscoveryOptions = {}): string | undefined {
  if (configured !== undefined) return isAbsolute(configured) ? configured : resolve(configured)
  const home = options.home ?? homedir()
  let override: string | undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(agySwitchSettingsFile(home), 'utf8').replace(/^\uFEFF/u, ''))
    if (record(parsed)) override = text(parsed.agyConfigDir)
  } catch {
    // Missing or malformed CC Switch settings mean no override; use the default agy profile.
  }
  if (override !== undefined) {
    const root = normalizeAgyRootDir(override, home)
    if (root === undefined) return undefined
    const candidate = join(root, 'config', 'config.json')
    return existsSync(candidate) ? candidate : undefined
  }
  const fallback = join(home, DEFAULT_AGY_CONFIG_DIR, 'config', 'config.json')
  return existsSync(fallback) ? fallback : undefined
}

/** One live ACP model row mapped onto the ACP route model shape. */
export interface AcpCatalogModel {
  readonly id: string
  readonly name: string
  readonly default: boolean
  readonly contextWindow?: number
  readonly efforts: readonly string[]
  readonly defaultEffort?: string
  readonly inputModalities: readonly ('text' | 'image')[]
}

/** Static fallback fields used to fill facts the ACP `availableModels` rows do not carry. */
export interface AcpCatalogFallback {
  readonly id: string
  readonly name?: string
  readonly default?: boolean
  readonly contextWindow?: number
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
  readonly inputModalities?: readonly ('text' | 'image')[]
}

/**
 * Normalize an ACP `models` catalog from session/new or session/load into route rows.
 * MiniMax's extension carries per-model context and effort metadata under `_meta['minimax-code/model']`;
 * when it advertises `custom_provider:*` entries (CC Switch configured providers), only those rows are returned so
 * built-in MiniMax models do not pollute the CC Switch-configured list. Unknown models inherit effort, effort default,
 * context, and modality policy from the route's static rows.
 * @param value - raw ACP `models` object.
 * @param fallback - configured route rows used for policy and unchanged defaults.
 * @returns normalized rows, or undefined when the agent advertised no usable model.
 */
export function acpModelsFromSession(value: unknown, fallback: readonly AcpCatalogFallback[]): AcpCatalogModel[] | undefined {
  if (!record(value) || !Array.isArray(value.availableModels)) return undefined
  const policy = fallback.find(model => model.default === true) ?? fallback[0]
  const parsed: { row: Omit<AcpCatalogModel, 'default'>; providerId?: string }[] = []
  const seen = new Set<string>()
  for (const raw of value.availableModels) {
    if (!record(raw)) continue
    const id = text(raw.modelId)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const known = fallback.find(model => model.id === id)
    const meta = record(raw._meta) && record(raw._meta['minimax-code/model']) ? raw._meta['minimax-code/model'] : undefined
    const thinking = meta !== undefined && record(meta.thinking) ? meta.thinking : undefined
    const providerId = text(meta?.providerId)
    const customProvider = providerId?.startsWith('custom_provider:') === true
    const advertisedEfforts = Array.isArray(thinking?.effortOptions)
      ? thinking.effortOptions.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
      : []
    // Custom-provider models expose no thinkingEffort config option: ACP drops it after selecting one.
    // Do not inherit the route's built-in effort policy for them or DSH offers values the CLI rejects.
    const inheritedEfforts = customProvider ? [] : (known?.efforts ?? policy?.efforts ?? [])
    const efforts = [...new Set(advertisedEfforts.length > 0 ? advertisedEfforts : inheritedEfforts)]
    const preferredEffort = text(thinking?.defaultEffort) ?? known?.defaultEffort ?? policy?.defaultEffort
    const defaultEffort = preferredEffort !== undefined && efforts.includes(preferredEffort) ? preferredEffort : undefined
    const contextWindow = positiveInteger(meta?.contextLimit) ?? known?.contextWindow ?? policy?.contextWindow
    const inputModalities = [...(known?.inputModalities ?? policy?.inputModalities ?? ['text'])]
    parsed.push({
      row: {
        id,
        name: text(raw.name) ?? known?.name ?? id,
        ...contextWindow === undefined ? {} : { contextWindow },
        efforts,
        ...defaultEffort === undefined ? {} : { defaultEffort },
        inputModalities,
      },
      ...providerId === undefined ? {} : { providerId },
    })
  }
  const customRows = parsed.filter(entry => entry.providerId?.startsWith('custom_provider:') === true)
  const rows = (customRows.length > 0 ? customRows : parsed).map(entry => entry.row)
  if (rows.length === 0) return undefined
  const current = text(value.currentModelId)
  const previousDefault = fallback.find(model => model.default === true)?.id
  const suffixOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1).replace(/#.*$/u, '')
  let defaultId: string | undefined
  if (current !== undefined && rows.some(row => row.id === current)) defaultId = current
  else if (previousDefault !== undefined && rows.some(row => row.id === previousDefault)) defaultId = previousDefault
  else defaultId = rows.find(row => suffixOf(row.id) === suffixOf(current ?? previousDefault ?? ''))?.id
  defaultId ??= rows[0]!.id
  return rows.map(row => ({ ...row, default: row.id === defaultId }))
}
