/** Local Pi catalog metadata. The CLI alone resolves provider credentials and request headers. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HarnessEngineModel } from 'dsh-harness'
import type { RouteConfig } from './index.ts'

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

type Row = Record<string, unknown>
function record(value: unknown): Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && !/[\u0000-\u001f]/u.test(value) ? value.trim() : undefined
}

/** Pi accepts comments in models.json. String literals can contain URLs or escaped quotes. */
function read(dir: string, file: string): Row {
  try {
    const source = readFileSync(join(dir, file), 'utf8').replace(/^\uFEFF/u, '')
    const json = file === 'models.json'
      ? source.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, match => match.startsWith('/') ? ' ' : match)
      : source
    return record(JSON.parse(json))
  } catch {
    // Missing files, or a partial write, must not prevent the explicit routes from loading.
    return {}
  }
}

function thinking(row: Row, previous?: readonly string[]): readonly string[] {
  if (row.reasoning === false) return []
  if (row.reasoning !== true && !previous?.length) return []
  const map = record(row.thinkingLevelMap)
  const base = previous?.length ? previous : levels.slice(0, 5)
  return levels.filter(level => typeof map[level] === 'string' || (map[level] !== null && base.includes(level)))
}

function piModel(id: string, row: Row, prior?: HarnessEngineModel): HarnessEngineModel {
  const window = row.contextWindow
  const contextWindow = typeof window === 'number' && Number.isSafeInteger(window) && window > 0
    ? window : prior?.contextWindow ?? 128_000
  const image = Array.isArray(row.input) ? row.input.includes('image') : prior?.inputModalities?.includes('image')
  const efforts = thinking(row, prior?.efforts)
  return {
    id, name: text(row.name) ?? prior?.name ?? id,
    contextWindow, inputModalities: image ? ['text', 'image'] : ['text'],
    ...efforts.length && { efforts },
    ...prior?.defaultEffort && efforts.includes(prior.defaultEffort) && { defaultEffort: prior.defaultEffort },
  }
}

export interface PiCatalog {
  readonly routes: Record<string, {
    readonly provider: string
    readonly models: readonly HarnessEngineModel[]
  }>
  readonly selection: { readonly provider: string; readonly model: string }
}

/** Resolve Pi provider names separately from the DSH route ids. Only registered DSH ids can change live. */
export function readPiCatalog(
  dir: string, configured: Record<string, RouteConfig>, registered?: Readonly<Record<string, string>>,
): PiCatalog {
  const settings = read(dir, 'settings.json')
  const providers = record(read(dir, 'models.json').providers)
  const defaultProvider = text(settings.defaultProvider)
  const defaultModel = text(settings.defaultModel)
  const effort = text(settings.defaultThinkingLevel)
  const aliases = new Map(Object.entries(registered ?? {}).map(([key, provider]) => [key, provider]))
  if (!registered) {
    for (const [key, route] of Object.entries(configured)) aliases.set(key, route.provider ?? key)
    const known = new Set(aliases.values())
    for (const provider of [...Object.keys(providers), defaultProvider]) {
      if (!provider || known.has(provider) || !/^[\w.-]+$/u.test(provider)) continue
      const key = `pi-${provider}`
      if (!aliases.has(key)) aliases.set(key, provider)
      known.add(provider)
    }
  }
  const routes: PiCatalog['routes'] = Object.create(null)
  let selected: PiCatalog['selection'] | undefined
  let marked: PiCatalog['selection'] | undefined
  let first: PiCatalog['selection'] | undefined
  for (const [key, provider] of aliases) {
    const route = Object.hasOwn(configured, key) ? configured[key] : undefined
    const source = record(providers[provider])
    const models = new Map<string, HarnessEngineModel>()
    for (const row of route?.models ?? []) {
      const { id, name, default: isDefault, ...fields } = row
      models.set(id, { ...fields, id, name: name ?? id })
      if (isDefault) marked ??= { provider: key, model: id }
    }
    if (defaultProvider === provider && defaultModel) {
      selected ??= { provider: key, model: defaultModel }
      if (!models.has(defaultModel)) models.set(defaultModel, { id: defaultModel, name: defaultModel })
    }
    for (const [id, patch] of Object.entries(record(source.modelOverrides))) {
      if (text(id)) models.set(id, piModel(id, record(patch), models.get(id)))
    }
    // Custom definitions replace built-ins of the same provider and id.
    for (const candidate of Array.isArray(source.models) ? source.models : []) {
      const row = record(candidate)
      const id = text(row.id)
      if (id) models.set(id, piModel(id, row))
    }
    const list = Array.from(models.values(), model =>
      effort && model.efforts?.includes(effort) ? { ...model, defaultEffort: effort } : model)
    if (!list[0]) continue
    first ??= { provider: key, model: list[0].id }
    routes[key] = { provider, models: list }
  }
  const selection = selected ?? marked ?? first
  if (!selection) throw new Error('Pi needs a model in routes, settings.json or models.json')
  return { routes, selection }
}
