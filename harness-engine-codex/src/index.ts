/**
 * Codex engine for the harness. Each Session bound to this engine keeps one `codex app-server --stdio`
 * process. Model steps are `turn/start` requests on a thread, resumed with `thread/resume` after the
 * process is released.
 * @module dsh-harness-engine-codex
 */

import { readFileSync, watch, type FSWatcher } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { parse } from 'smol-toml'
import type { HarnessEngineRoute, HarnessPermissionMode } from 'dsh-harness'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { invalidateCodexConfig, readCodexCatalog, readCodexModels } from './config-model.ts'
import { openCodexConversation, type CodexConversationSpec } from './conversation.ts'

export const name = 'harness-engine-codex'
export const inject = ['harness', 'subprocess']

/** One model an engine route lists. */
export interface ModelConfig {
  /** Model id passed to `thread/start` and `thread/resume`. */
  id: string
  /** Name shown in model selectors; omission shows the id. */
  name?: string
  /** Whether a blank Session that switches to this engine records this model. */
  default?: boolean
  /** Combined request and response context in tokens. */
  contextWindow?: number
  /** Selectable reasoning efforts, passed to `turn/start` as `effort`. */
  efforts?: string[]
  /** Effort used when a Session selects none; one of `efforts`. */
  defaultEffort?: string
  /**
   * Input modalities the model accepts; omission declares text only.
   * A model that lists `image` receives the Session's images as `localImage` turn input.
   */
  inputModalities?: ('text' | 'image')[]
}

/** One provider route of the engine. */
export interface RouteConfig {
  /** Provider group name in model selectors. */
  displayName: string
  /** Literal environment entries for the Codex process. */
  env?: Record<string, string>
  /** Environment entries whose values come from these credential references, keyed by variable name. */
  credentialEnv?: Record<string, string>
  /** Models of the route. */
  models: ModelConfig[]
}

/** Answers to permission requests, chosen by the Session's permission preset. */
export interface PermissionConfig {
  /** Mode for each permission preset name. */
  presets?: Record<string, HarnessPermissionMode>
  /** Mode used when the Session's preset has no entry. */
  fallback?: HarnessPermissionMode
}

/** Route that answers auxiliary model requests such as Session titles. */
export interface AuxiliaryRouteConfig {
  /** Provider of the auxiliary route. */
  provider: string
  /** Model id of the auxiliary route. */
  model: string
}

const APP_SERVER_ARGS = ['app-server', '--stdio']

/** Read only the native MCP server names from Codex settings. Never retain values or credentials. */
function nativeMcpServers(file: string): string[] {
  try {
    const settings = parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
    const servers = settings.mcp_servers
    return typeof servers === 'object' && servers !== null && !Array.isArray(servers)
      ? Object.keys(servers)
      : []
  } catch {
    // Model discovery reports unreadable settings; capability enforcement then leaves MCP untouched.
    return []
  }
}

/** Engine identity, Codex executable, and policy settings. */
export interface Config {
  /** Engine identity recorded in Session bindings. */
  engine: string
  /** Display name in lock and failure messages. */
  displayName: string
  /** Agent preset whose Sessions this engine serves. */
  preset: string
  /** Codex executable. `codex` uses `PATH`; an installed profile can pass an absolute path. */
  command: string
  /**
   * Codex `config.toml`. Merge its model, profile models and catalog into each configured route.
   * Discovery reads local files without starting the CLI.
   */
  configFile?: string
  /** Arguments of the executable. Omission starts `app-server --stdio`. */
  args?: string[]
  /** Provider routes of the engine, keyed by route name. */
  routes: Record<string, RouteConfig>
  /** Route answering auxiliary requests such as Session titles. */
  auxiliaryRoute?: AuxiliaryRouteConfig | undefined
  /** Answers to permission requests by the Session's permission preset. */
  permission?: PermissionConfig
  /** Idle time after which a Session's Codex process is released, in milliseconds. */
  idleTimeoutMs?: number
  /** Time after which an unanswered permission request is denied, in milliseconds. */
  approvalTimeoutMs?: number
  /** Bound for startup, in milliseconds. */
  startTimeoutMs?: number
  /** Wait for a cancelled turn before the process is released, in milliseconds. */
  cancelGraceMs?: number
  /** Grace after stdin EOF before termination, in milliseconds. */
  disposeEofGraceMs?: number
  /** Grace between termination tiers, in milliseconds. */
  disposeGraceMs?: number
}

const permissionMode = z.union(['allow', 'ask', 'reject'] as const)

const Model: z<ModelConfig> = z.object({
  id: z.string().min(1).required().description('Model id passed to the Codex thread.'),
  name: z.string().min(1).description('Name shown in model selectors; omission shows the id.'),
  default: z.boolean().default(false).description('Whether a blank session that switches to this engine records this model.'),
  contextWindow: z.natural().min(1).description('Combined request and response context in tokens.'),
  efforts: z.array(z.string().min(1)).default([]).description('Selectable reasoning efforts passed as turn effort.'),
  defaultEffort: z.string().min(1).description('Effort used when a session selects none.'),
  inputModalities: z.array(z.union(['text', 'image'] as const)).default(['text']).description('Input modalities the model accepts.'),
})

const Route: z<RouteConfig> = z.object({
  displayName: z.string().min(1).required().description('Provider group name in model selectors.'),
  env: z.dict(z.string()).default({}).description('Literal environment entries for the Codex process.'),
  credentialEnv: z.dict(z.string()).default({}).description('Environment entries resolved from credential references, keyed by variable name.'),
  models: z.array(Model).required().description('Models of the route.'),
})

export const Config: z<Config> = z.object({
  engine: z.string().min(1).required().description('Engine identity recorded in session bindings.'),
  displayName: z.string().min(1).required().description('Display name in lock and failure messages.'),
  preset: z.string().min(1).required().description('Agent preset whose sessions this engine serves.'),
  command: z.string().min(1).required().description('Codex executable.'),
  configFile: z.string().min(1).description('Codex config.toml. Its model, profiles and catalog supplement the route models.'),
  args: z.array(z.string()).default(APP_SERVER_ARGS).description('Arguments of the executable. Omission starts app-server --stdio.'),
  routes: z.dict(Route).required().description('Provider routes of the engine, keyed by route name.'),
  auxiliaryRoute: z.union([z.object({
    provider: z.string().min(1).required(),
    model: z.string().min(1).required(),
  }), z.const(undefined)]).description('Route answering auxiliary requests such as session titles.'),
  permission: z.object({
    presets: z.dict(permissionMode).default({ 'workspace-write': 'ask', 'danger-full-access': 'allow' }),
    fallback: permissionMode.default('reject'),
  }).default({}).description('Answers to permission requests by the session\'s permission preset.'),
  idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 60_000).description('Idle time after which a session\'s Codex process is released.'),
  approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description('Time after which an unanswered permission request is denied.'),
  startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(60_000).description('Bound for startup.'),
  cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(10_000).description('Wait for a cancelled turn before the process is released.'),
  disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6_000).description('Grace after stdin EOF before termination.'),
  disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3_000).description('Grace between termination tiers.'),
})

function listedModels(models: readonly ModelConfig[]): HarnessEngineRoute['models'] {
  return models.map(model => ({
    id: model.id,
    name: model.name ?? model.id,
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.efforts === undefined || model.efforts.length === 0 ? {} : { efforts: model.efforts },
    ...model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort },
    inputModalities: model.inputModalities ?? ['text'],
  }))
}

function policyModel(models: readonly ModelConfig[]): ModelConfig | undefined {
  return models.find(model => model.default === true) ?? models[0]
}

function included(efforts: readonly string[], preferred: string | undefined): string | undefined {
  return preferred !== undefined && efforts.includes(preferred) ? preferred : undefined
}

function catalogPath(file: string, configured?: string): string {
  return configured ?? join(dirname(file), 'models_cache.json')
}

function fromConfig(
  found: NonNullable<ReturnType<typeof readCodexModels>>,
  catalog: ReturnType<typeof readCodexCatalog>,
  fallback: readonly ModelConfig[],
): ModelConfig[] {
  const policy = policyModel(fallback)
  const configured = new Map(fallback.map(model => [model.id, model]))
  // The current selection leads the menu. Without one, retain the route's order and default.
  const ids = new Set<string>()
  if (found.primary) ids.add(found.primary.id)
  for (const id of configured.keys()) ids.add(id)
  for (const id of found.models.keys()) ids.add(id)
  for (const [id, row] of catalog ?? []) if (!row.hidden) ids.add(id)
  return Array.from(ids, id => {
    const known = configured.get(id)
    const settings = found.models.get(id)
    const row = catalog?.get(id)
    const efforts = [...(row?.efforts.length ? row.efforts : known?.efforts ?? policy?.efforts ?? [])]
    const defaultEffort = included(efforts, settings?.effort)
      ?? included(efforts, row?.defaultEffort)
      ?? included(efforts, (known ?? policy)?.defaultEffort)
    const contextWindow = Math.max(settings?.contextWindow ?? 0, known?.contextWindow ?? 0, row?.contextWindow ?? 0)
    return {
      id,
      name: known?.name ?? row?.name ?? id,
      default: found.primary ? found.primary.id === id : known?.default === true,
      ...contextWindow > 0 && { contextWindow },
      ...efforts.length > 0 && { efforts },
      ...defaultEffort && { defaultEffort },
      inputModalities: known?.inputModalities ?? row?.inputModalities ?? policy?.inputModalities ?? ['text'],
    }
  })
}

function harnessRoutes(
  routes: Record<string, RouteConfig>,
  read: (route: RouteConfig) => ModelConfig[],
): Record<string, HarnessEngineRoute> {
  return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
    displayName: route.displayName,
    env: route.env ?? {},
    credentialEnv: route.credentialEnv ?? {},
    get models() { return listedModels(read(route)) },
  }]))
}

function selectionOf(
  engine: string,
  routes: Record<string, RouteConfig>,
  read: (route: RouteConfig) => ModelConfig[],
): { provider: string; model: string } {
  for (const [provider, route] of Object.entries(routes)) {
    const marked = read(route).find(model => model.default === true)
    if (marked !== undefined) return { provider, model: marked.id }
  }
  for (const [provider, route] of Object.entries(routes)) {
    const first = read(route)[0]
    if (first !== undefined) return { provider, model: first.id }
  }
  throw new Error(`harness-engine-codex "${engine}": routes must list at least one model`)
}

type Defaulted = 'args' | 'permission' | 'idleTimeoutMs' | 'startTimeoutMs' | 'cancelGraceMs' | 'disposeEofGraceMs' | 'disposeGraceMs'

/**
 * Register the configured Codex engine on `ctx.harness` for this plugin's lifetime.
 * Catalog rows are read from `configFile` when it is set. The Codex process starts only when a Session opens a turn.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as Config & Required<Pick<Config, Defaulted>>
  const permission = resolved.permission as Required<NonNullable<Config['permission']>>
  const configFile = resolved.configFile === undefined ? undefined : (isAbsolute(resolved.configFile) ? resolved.configFile : resolve(resolved.configFile))
  let reportedFallback = false
  const read = (route: RouteConfig): ModelConfig[] => {
    if (configFile === undefined) return route.models
    const derived = readCodexModels(configFile)
    if (derived === undefined) {
      if (!reportedFallback) {
        reportedFallback = true
        ctx.logger.warn(`harness-engine-codex "${resolved.engine}": cannot read ${configFile}; using configured models`)
      }
      return route.models
    }
    reportedFallback = false
    return fromConfig(derived, readCodexCatalog(catalogPath(configFile, derived.catalogFile)), route.models)
  }
  const routes = harnessRoutes(resolved.routes, read)
  const spec: CodexConversationSpec = {
    displayName: resolved.displayName,
    command: resolved.command,
    args: resolved.args,
    startTimeoutMs: resolved.startTimeoutMs,
    cancelGraceMs: resolved.cancelGraceMs,
    disposeEofGraceMs: resolved.disposeEofGraceMs,
    disposeGraceMs: resolved.disposeGraceMs,
    get nativeMcpServers() { return configFile === undefined ? [] : nativeMcpServers(configFile) },
    spawn: request => ctx.subprocess.spawn(configFile && request.env?.CODEX_HOME === undefined
      ? { ...request, env: { ...request.env, CODEX_HOME: dirname(configFile) } }
      : request),
    warn: (message, error) => { ctx.logger.warn(`harness-engine-codex "${resolved.engine}": ${message}: %o`, error) },
  }
  ctx.harness.registerEngine({
    id: resolved.engine,
    launch: { command: resolved.command, args: resolved.args, configFile },
    displayName: resolved.displayName,
    preset: resolved.preset,
    routes,
    get defaultModel() { return selectionOf(resolved.engine, resolved.routes, read) },
    ...resolved.auxiliaryRoute === undefined ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
    permission: { presets: permission.presets, fallback: permission.fallback },
    idleTimeoutMs: resolved.idleTimeoutMs,
    ...resolved.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
    open: request => openCodexConversation(spec, request),
  })
  if (configFile !== undefined) watchConfig(ctx, resolved.engine, configFile, routes)
}

/** Reload the composer catalog when CC Switch rewrites the shared Codex config. */
function watchConfig(ctx: Context, engine: string, file: string, routes: Record<string, HarnessEngineRoute>): void {
  let previous = catalogKey(routes)
  let timer: ReturnType<typeof setTimeout> | undefined
  const watchers = new Map<string, FSWatcher>()
  let catalog = catalogPath(file, readCodexModels(file)?.catalogFile)

  function changed(dir: string, filename: string | Buffer | null): void {
    const path = filename === null ? undefined : join(dir, filename.toString())
    if (path !== undefined && path !== file && path !== catalog) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      invalidateCodexConfig(file)
      catalog = catalogPath(file, readCodexModels(file)?.catalogFile)
      invalidateCodexConfig(catalog)
      updateWatchers()
      const next = catalogKey(routes)
      if (next === previous) return
      previous = next
      for (const provider of Object.keys(routes)) ctx.emit('llm/models-updated', provider)
    }, 200)
  }

  function updateWatchers(): void {
    const dirs = new Set([dirname(file), dirname(catalog)])
    for (const [dir, watcher] of watchers) {
      if (dirs.has(dir)) continue
      watcher.close()
      watchers.delete(dir)
    }
    for (const dir of dirs) {
      if (watchers.has(dir)) continue
      try {
        const watcher = watch(dir, { persistent: false }, (_event, filename) => changed(dir, filename))
        watchers.set(dir, watcher)
        watcher.on('error', (error: unknown) => {
          ctx.logger.warn(`harness-engine-codex "${engine}": stopped watching ${dir}: %o`, error)
          if (watchers.get(dir) === watcher) watchers.delete(dir)
          watcher.close()
        })
      } catch (error: unknown) {
        ctx.logger.warn(`harness-engine-codex "${engine}": not watching ${dir}: %o`, error)
      }
    }
  }

  updateWatchers()
  ctx.effect(() => () => {
    if (timer !== undefined) clearTimeout(timer)
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
  }, `harness-engine-codex "${engine}": config watch`)
}

function catalogKey(routes: Record<string, HarnessEngineRoute>): string {
  return Object.entries(routes).map(([provider, route]) =>
    `${provider}\n${route.models.map(model => `${model.id}\t${model.name}\t${model.contextWindow ?? ''}\t${model.defaultEffort ?? ''}\t${(model.efforts ?? []).join(',')}\t${(model.inputModalities ?? ['text']).join(',')}`).join('\n')}`,
  ).join('\n')
}
