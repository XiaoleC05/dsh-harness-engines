/**
 * Read-only view of the Skills Console capability catalog (`catalog.json`) for one engine.
 *
 * The catalog is a secret-free snapshot: flat `skills` and `mcp` variant lists, each variant carrying
 * resolved cells per engine id. A missing, unreadable, or malformed snapshot resolves to no
 * capabilities so the harness falls back to its legacy behavior instead of failing a turn or a tool
 * call. The file is read on every lookup: the snapshot is small and a stale cache would keep a
 * disabled skill or MCP server alive after the console toggled it.
 * @module dsh-harness/capability-policy
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { HarnessEngineCapabilities, HarnessEngineSkill } from './types.ts'

export type { HarnessEngineCapabilities, HarnessEngineSkill } from './types.ts'

/** Engine ids the capability catalog covers, including the native `dsh` loop. */
export const HARNESS_CAPABILITY_ENGINE_IDS = [
  'dsh', 'claude-code', 'codex', 'pi', 'antigravity', 'grok-build', 'opencode', 'kimi-code', 'zcode', 'oh-my-pi', 'minimax-code',
] as const

/** One engine id the capability catalog knows. */
export type CapabilityEngineId = typeof HARNESS_CAPABILITY_ENGINE_IDS[number]

/** Engine id a Session binding records for the native loop; the catalog names it `dsh`. */
const NATIVE_BINDING_ENGINE_ID = 'deepseek-harness'
/** Catalog id of the native loop and of DSH-owned skills and MCP servers. */
const DSH_ENGINE_ID = 'dsh'
const CATALOG_SCHEMA_VERSION = 1
const KNOWN_ENGINES: ReadonlySet<string> = new Set(HARNESS_CAPABILITY_ENGINE_IDS)

/** Resolved cell fields the harness reads for one engine. */
interface CapabilityCell {
  readonly enabled: boolean
  readonly supported: boolean
}

/** One skill variant of the snapshot, reduced to the fields enforcement needs. */
export interface CapabilityCatalogSkill {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly path?: string
  readonly virtual: boolean
  readonly origin: string
  readonly valid: boolean
  readonly engines: ReadonlyMap<string, CapabilityCell>
}

/** One MCP variant of the snapshot, reduced to the fields enforcement needs. */
export interface CapabilityCatalogMcp {
  readonly name: string
  readonly origin: string
  /** Engine ids the variant's native configuration belongs to. */
  readonly bindings: readonly string[]
  readonly engines: ReadonlyMap<string, CapabilityCell>
}

/** Validated snapshot of `catalog.json`. */
export interface CapabilityCatalog {
  /** Engine ids the snapshot was resolved for. */
  readonly engines: ReadonlySet<string>
  readonly skills: readonly CapabilityCatalogSkill[]
  readonly mcp: readonly CapabilityCatalogMcp[]
}

/** Default catalog location: `<DSH_HOME>/storages/dsh-skills-console/catalog.json`. */
export function defaultCapabilityCatalogFile(): string {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'dsh-skills-console', 'catalog.json')
}

/**
 * Normalize a binding or engine id to a catalog engine id.
 * @param engineId - engine identity, including `deepseek-harness` for the native loop.
 * @returns the catalog id, or undefined when the catalog does not cover the engine.
 */
export function normalizeCapabilityEngineId(engineId: string): CapabilityEngineId | undefined {
  if (typeof engineId !== 'string') return undefined
  const id = engineId === NATIVE_BINDING_ENGINE_ID ? DSH_ENGINE_ID : engineId
  return KNOWN_ENGINES.has(id) ? id as CapabilityEngineId : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEngineIds(value: unknown): ReadonlySet<string> | undefined {
  if (value === undefined) return new Set(KNOWN_ENGINES)
  if (!Array.isArray(value)) return undefined
  const ids = new Set<string>()
  for (const entry of value) {
    if (typeof entry === 'string') ids.add(entry)
    else if (isRecord(entry) && typeof entry.id === 'string') ids.add(entry.id)
  }
  return ids
}

function parseCells(value: unknown): ReadonlyMap<string, CapabilityCell> {
  const cells = new Map<string, CapabilityCell>()
  if (!isRecord(value)) return cells
  for (const [engine, raw] of Object.entries(value)) {
    if (!isRecord(raw)) continue
    cells.set(engine, { enabled: raw.enabled === true, supported: raw.supported === true })
  }
  return cells
}

function parseSkill(raw: unknown): CapabilityCatalogSkill | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return undefined
  const path = typeof raw.path === 'string' && raw.path.length > 0 ? raw.path : undefined
  return {
    id: typeof raw.id === 'string' ? raw.id : raw.name,
    name: raw.name,
    description: typeof raw.description === 'string' ? raw.description : '',
    ...path === undefined ? {} : { path },
    virtual: raw.virtual === true,
    origin: typeof raw.origin === 'string' ? raw.origin : '',
    valid: raw.valid !== false,
    engines: parseCells(raw.engines),
  }
}

function parseMcp(raw: unknown): CapabilityCatalogMcp | undefined {
  if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name.trim().length === 0) return undefined
  const bindings = Array.isArray(raw.bindings)
    ? raw.bindings.flatMap(binding => isRecord(binding) && typeof binding.engine === 'string' ? [binding.engine] : [])
    : []
  return {
    name: raw.name,
    origin: typeof raw.origin === 'string' ? raw.origin : '',
    bindings,
    engines: parseCells(raw.engines),
  }
}

/**
 * Validate a decoded catalog snapshot. Anything that is not schema version 1 with the variant shape
 * the console writes is rejected as a whole, so a half-written file never narrows what engines see.
 * @param raw - parsed JSON value.
 * @returns the validated snapshot, or undefined when the shape does not match.
 */
export function parseCapabilityCatalog(raw: unknown): CapabilityCatalog | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== CATALOG_SCHEMA_VERSION) return undefined
  const engines = parseEngineIds(raw.engines)
  if (engines === undefined) return undefined
  if (raw.skills !== undefined && !Array.isArray(raw.skills)) return undefined
  if (raw.mcp !== undefined && !Array.isArray(raw.mcp)) return undefined
  const skills: CapabilityCatalogSkill[] = []
  for (const entry of raw.skills ?? []) {
    const parsed = parseSkill(entry)
    if (parsed !== undefined) skills.push(parsed)
  }
  const mcp: CapabilityCatalogMcp[] = []
  for (const entry of raw.mcp ?? []) {
    const parsed = parseMcp(entry)
    if (parsed !== undefined) mcp.push(parsed)
  }
  return { engines, skills, mcp }
}

/**
 * Read and validate one catalog file. Never throws: a missing or unreadable file, invalid JSON, or
 * an unsupported schema all resolve to undefined.
 * @param catalogFile - absolute path of `catalog.json`.
 */
export function readCapabilityCatalog(catalogFile: string): CapabilityCatalog | undefined {
  try {
    const text = readFileSync(catalogFile, 'utf8')
    return parseCapabilityCatalog(JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text))
  } catch {
    return undefined
  }
}

/**
 * Resolve the capability policy for one engine from a validated snapshot.
 * @param catalog - validated snapshot.
 * @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
 * @returns the resolved policy, or undefined when the engine is unknown or absent from the snapshot.
 */
export function resolveEngineCapabilities(catalog: CapabilityCatalog, engineId: string): HarnessEngineCapabilities | undefined {
  const engine = normalizeCapabilityEngineId(engineId)
  if (engine === undefined || !catalog.engines.has(engine)) return undefined

  // Enabled, supported, valid skills; the first enabled variant wins a name.
  const skills: HarnessEngineSkill[] = []
  const taken = new Set<string>()
  for (const variant of catalog.skills) {
    if (taken.has(variant.name) || !variant.valid) continue
    const cell = variant.engines.get(engine)
    if (cell === undefined || !cell.enabled || !cell.supported) continue
    taken.add(variant.name)
    skills.push({
      id: variant.id,
      name: variant.name,
      description: variant.description,
      ...variant.path === undefined ? {} : { path: variant.path },
      ...variant.virtual ? { virtual: true } : {},
      origin: variant.origin,
    })
  }

  // DSH-owned MCP servers go through the loopback bridge: a listed cell decides visibility.
  const dshMcp = new Map<string, boolean>()
  for (const variant of catalog.mcp) {
    if (variant.origin !== DSH_ENGINE_ID) continue
    const cell = variant.engines.get(engine)
    if (cell === undefined) continue
    dshMcp.set(variant.name, (dshMcp.get(variant.name) ?? false) || cell.enabled)
  }

  // Native MCP servers belong to the engines named in their bindings; any enabled duplicate wins.
  const nativeMcp = new Map<string, boolean>()
  for (const variant of catalog.mcp) {
    if (variant.origin === DSH_ENGINE_ID || !variant.bindings.includes(engine)) continue
    const enabled = variant.engines.get(engine)?.enabled === true
    nativeMcp.set(variant.name, (nativeMcp.get(variant.name) ?? false) || enabled)
  }

  return {
    engine,
    skills,
    nativeMcp: Object.fromEntries(nativeMcp),
    dshMcp: Object.fromEntries(dshMcp),
  }
}

/**
 * Whether a Host tool name is visible to an engine under resolved capabilities. Absent capabilities
 * keep every tool visible. The `skill` loader stays only while a DSH registry (or virtual/pathless
 * DSH) skill is enabled. A `mcp__<server>__<tool>` name is hidden only when the catalog lists its
 * DSH MCP server as disabled; servers the snapshot does not know yet stay visible.
 * @param capabilities - resolved capabilities of the Agent's engine, or undefined for legacy behavior.
 * @param name - Host tool name.
 */
export function capabilityToolVisible(capabilities: HarnessEngineCapabilities | undefined, name: string): boolean {
  if (capabilities === undefined) return true
  if (name === 'skill') {
    return capabilities.skills.some(skill => skill.origin === DSH_ENGINE_ID || skill.virtual === true
      || skill.path === undefined || skill.path.length === 0)
  }
  const match = /^mcp__(.+?)__/.exec(name)
  if (match !== null && capabilities.dshMcp[match[1]!] === false) return false
  return true
}

/**
 * Render the unified skills section appended to an engine conversation's instructions.
 * @param displayName - engine display name used in the heading.
 * @param capabilities - resolved capabilities of that engine.
 */
export function renderCapabilitySkills(displayName: string, capabilities: HarnessEngineCapabilities): string {
  const lines = [`## Unified skills enabled for ${displayName}`, '']
  if (capabilities.skills.length === 0) {
    lines.push('No skills are enabled for this engine. Do not use skills from any other source.')
    return lines.join('\n')
  }
  for (const skill of capabilities.skills) {
    const description = skill.description.replace(/\s+/gu, ' ').trim()
    const label = description.length === 0 ? skill.name : `${skill.name}: ${description}`
    const fileBacked = skill.virtual !== true && skill.path !== undefined && skill.path.length > 0
    lines.push(fileBacked
      ? `- ${label} — read ${skill.path} before applying`
      : `- ${label} — load with the DSH skill tool when the dsh MCP server is mounted`)
  }
  return lines.join('\n')
}

/** Resolves the Skills Console catalog for one engine, reading the current snapshot on every call. */
export class HarnessCapabilityPolicy {
  /** Absolute path of the catalog snapshot this policy reads. */
  readonly catalogFile: string

  /**
   * @param catalogFile - catalog snapshot path; defaults to the DSH_HOME location.
   */
  constructor(catalogFile: string = defaultCapabilityCatalogFile()) {
    this.catalogFile = catalogFile
  }

  /**
   * Resolve the current capabilities for one engine.
   * @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
   * @returns the resolved policy, or undefined when the catalog is missing/invalid or names no such engine.
   */
  forEngine(engineId: string): HarnessEngineCapabilities | undefined {
    const catalog = readCapabilityCatalog(this.catalogFile)
    return catalog === undefined ? undefined : resolveEngineCapabilities(catalog, engineId)
  }
}
