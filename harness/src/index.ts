/**
 * Per-Session harness binding. The first model step of every Session records its engine, preset, and model route;
 * later steps and Session model selections must keep that route. External agent engines register on
 * `ctx.harness`, which answers their provider routes by running one turn of the Session's engine conversation per
 * model step.
 * @module dsh-harness
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { z as validate } from 'zod'
import { diagnose, network, probeModelReceipt } from './diagnostics.ts'
import { switchEnvironment } from './switch.ts'
import { collaborate } from './collaborate.ts'
import { NativeMetrics } from './metrics.ts'
import { trackStep } from './native-tools.ts'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { appendHostRecord, prepareHostRuntime } from './host.ts'
import { EngineRoute, type EngineRecords } from './engine.ts'
import { turnStatsProjection } from './stats.ts'
import { configuredEngine, customEngineSchema, modelRows, mountEngineSettings, preferenceSchema, sessionDefaultsSchema, validPreferences } from './engine-settings.ts'
import type { EnginePreferences, TurnMetrics, CustomEngine, CheckRow, RunSnapshot, NewSessionDefaults } from './preferences.ts'
import { HarnessEngineError, stepFailure } from './error.ts'
import {
  BOUND_RECORD,
  bindingProjection,
  DELIVERED_RECORD,
  enginesProjection,
  ENGINE_SESSION_RECORD,
  engineSessionsProjection,
  type BindingState,
  type EngineSessionsState,
  type HarnessEngineChoice,
  type HarnessEngineRoster,
  type SelectionLock,
} from './records.ts'
import { HarnessMcpBridge } from './mcp.ts'
import { HarnessCapabilityPolicy, capabilityToolVisible } from './capability-policy.ts'
import type { HarnessBinding, HarnessEngine } from './types.ts'

export { HarnessEngineError } from './error.ts'
export type { HarnessErrorCode } from './error.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    harness: HarnessService
  }

  interface Events {
    /**
     * Model selection veto of older Hosts, which dispatched this event before selecting.
     * DSH 0.4 removed the event and calls `agent.model.select` directly; the guard installed by
     * `HarnessService` keeps that path locked, and this listener remains only for older Hosts.
     */
    'api-session/model-selecting'(agent: Agent, selection: ModelSelection): { reason: string } | undefined
  }
}

/** Engine identity recorded for Sessions whose model steps run on the native Agent loop. */
const NATIVE_ENGINE_ID = 'deepseek-harness'

/** Display name of the native Agent loop in lock and mismatch messages. */
const NATIVE_ENGINE_NAME = 'DeepSeek Harness'

/** A complete model choice in configuration. */
export interface ConfiguredModel {
  /** Provider route. */
  provider: string
  /** Provider-owned model id. */
  model: string
  /** Explicit reasoning effort; omission uses the adapter default. */
  reasoningEffort?: string
}

/** Harness binding settings. */
export interface Config {
  /**
   * Model the engine button records when DeepSeek Harness is chosen.
   * Omission makes that button select a catalog model that belongs to no engine.
   */
  nativeDefault?: ConfiguredModel | undefined
  /** Per-engine defaults and model edits in the active desktop profile. */
  enginePreferences?: EnginePreferences[]
  customEngines?: CustomEngine[]
  /** Defaults applied once to each newly created ordinary Session. */
  sessionDefaults?: NewSessionDefaults | undefined
  /**
   * Loopback MCP endpoint that offers Host tools to engine conversations.
   * Enabled unless `enabled` is false; `tools` limits the visible session tools.
   */
  mcp?: {
    /** Whether engine conversations receive the endpoint. */
    enabled?: boolean
    /** Candidate tool names; a name no tool registers for the Session is skipped. */
    tools?: readonly string[]
  } | undefined
  /**
   * Skills Console capability catalog that scopes skills and MCP servers per engine.
   * A missing or invalid catalog keeps the legacy behavior.
   */
  capabilities?: {
    /** Resolved snapshot; defaults to `<DSH_HOME>/storages/dsh-skills-console/catalog.json`. */
    catalogFile?: string
  } | undefined
}

/** One registered engine and the route that answers it. */
interface EngineEntry {
  readonly source: HarnessEngine
  readonly engine: HarnessEngine
  readonly route: EngineRoute
}

/** The optional Host-team face this plugin locks after a Session binds. */
interface TeamControl {
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
  isEnabled?(agent: Agent): boolean
}

/** A provider, model, and optional effort, whether branded by the Agent model API or plain from a Remote request. */
interface RouteChoice {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Whether two selections name the same route and effort; an absent effort is its own value. */
function sameSelection(binding: RouteChoice, selection: RouteChoice): boolean {
  return binding.provider === selection.provider && binding.model === selection.model
    && binding.reasoningEffort === selection.reasoningEffort
}

/** Render a binding route with its explicit effort. */
function routeText(route: RouteChoice): string {
  return route.reasoningEffort === undefined
    ? `${route.provider}/${route.model}`
    : `${route.provider}/${route.model} (${route.reasoningEffort})`
}

/** The lock view published for a recorded binding. */
function selectionLock(binding: RouteChoice): SelectionLock {
  return {
    selection: {
      provider: binding.provider,
      model: binding.model,
      ...binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort },
    },
  }
}

/**
 * The `ctx.harness` service: engine registry, Session binding, and the model-route lock. Every Session binds at its
 * first admitted model step; the binding then refuses Session model selections and fails model steps that name
 * another route, so a Session keeps one harness and one model for its lifetime.
 */
export class HarnessService extends Service {
  static inject = ['agents', 'llm', 'sessionProjections', 'tools']

  static Config = z.object({
    enginePreferences: preferenceSchema,
    customEngines: customEngineSchema,
    sessionDefaults: sessionDefaultsSchema,
    nativeDefault: z.union([z.object({
      provider: z.string().min(1).required(),
      model: z.string().min(1).required(),
      reasoningEffort: z.string().min(1),
    }), z.const(undefined)]).description('Model the engine button records when DeepSeek Harness is chosen.'),
    mcp: z.object({
      enabled: z.boolean(),
      tools: (z.array(z.string().min(1)) as z<string[] | undefined>).default(undefined),
    }).description('Offer Host tools to engine conversations over a loopback MCP endpoint.'),
    capabilities: z.object({
      catalogFile: z.string().min(1),
    }).description('Skills Console catalog snapshot that scopes skills and DSH MCP servers per engine.'),
  })

  private bindingHandle!: ProjectionHandle<BindingState>
  private conversationHandle!: ProjectionHandle<EngineSessionsState>
  private readonly owner: Context
  private readonly engines = new Map<string, EngineEntry>()
  private readonly bridge: HarnessMcpBridge | undefined
  private readonly policy: HarnessCapabilityPolicy
  private readonly metrics: TurnMetrics[] = []
  private readonly nativeMetrics = new NativeMetrics()
  private readonly recoveries = new WeakMap<Agent, { sessionId: string; model: string }>()
  private readonly lastTurn = new WeakMap<Agent, number>()
  private readonly factories = new Set<(options: CustomEngine) => HarnessEngine>()
  private readonly custom = new Map<string, () => Promise<void>>()

  /**
   * @param ctx - Host context carrying Agents, LLM, and Session projections.
   * @param config - validated harness settings.
   */
  constructor(ctx: Context, public config: Pick<Config, 'nativeDefault' | 'mcp' | 'capabilities'> & { enginePreferences: Volatile<EnginePreferences[]>; customEngines: Volatile<CustomEngine[]>; sessionDefaults?: Volatile<NewSessionDefaults | undefined> }) {
    super(ctx, 'harness')
    this.owner = ctx
    this.policy = new HarnessCapabilityPolicy(
      config.capabilities?.catalogFile
      ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'dsh-skills-console', 'catalog.json'),
    )
    this.bridge = (config.mcp?.enabled ?? true)
      ? new HarnessMcpBridge(ctx, {
        tools: config.mcp?.tools,
        visible: (agent, name) => this.mcpToolVisible(agent, name),
        warn: (message, error) => { ctx.logger.warn(`${message}: %o`, error) },
      })
      : undefined
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.owner
    await prepareHostRuntime(ctx)
    ctx.effect(() => () => this.bridge?.stop(), 'harness mcp bridge')
    this.bindingHandle = await ctx.sessionProjections.register(bindingProjection)
    this.conversationHandle = await ctx.sessionProjections.register(engineSessionsProjection)
    await ctx.sessionProjections.register(enginesProjection(() => this.roster()))
    await ctx.sessionProjections.register(turnStatsProjection)
    mountEngineSettings(ctx, {
      roster: () => this.roster(),
      custom: () => this.config.customEngines.get().map(row => ({ ...row, args: [...row.args] })),
      canAdd: id => this.factories.size > 0 && !this.engines.has(id) && !ctx.llm.listProviders().some(p => p.id === id),
      operate: (method, payload, signal) => this.operate(method, payload, signal),
      processStatus: sessionId => this.processStatus(sessionId),
      preferences: () => this.config.enginePreferences.get(),
      sessionDefaults: () => this.sessionDefaults(),
      validateSessionDefaults: value => this.validateSessionDefaults(value),
      read: () => ({ engines: this.roster().engines.map(choice => {
        const source = this.engines.get(choice.id)?.source
        return {
          ...choice,
          ...source ? { idleTimeoutMs: source.idleTimeoutMs } : {},
          models: source ? modelRows(source) : [],
          preferences: this.preference(choice.id) ?? { id: choice.id, models: [] },
        }
      }) }),
      validate: async value => {
        if (!validPreferences(value, this.engines.get(value.id)?.source)) return false
        const choice = value.preferred
        if (value.id !== NATIVE_ENGINE_ID || !choice) return true
        return !this.engineForProvider(choice.provider)
          && (await ctx.llm.listModels(choice.provider)).some(row => row.id === choice.model)
      },
    })
    ctx.on('loader/volatile-update', () => {
      this.syncCustom()
      for (const { engine } of this.engines.values()) {
        for (const provider of Object.keys(engine.routes)) ctx.emit('llm/models-updated', provider)
      }
    })
    ctx.on('llm/models-updated', (provider: string) => { void this.clearStaleEffortSelection(provider) })
    ctx.on('agent/pre-step', async (payload, next) => this.guardStep(payload, next), { prepend: true })
    ctx.on('api-session/model-selecting', (agent, selection) => this.refusal(agent, selection))
    // 新版宿主直接调用 select，旧版仍走事件。
    const releases = new Map<Agent, () => void>()
    const guard = (agent: Agent): void => {
      if (releases.has(agent)) return
      const model = agent.model
      const original = model.select
      const descriptor = Object.getOwnPropertyDescriptor(model, 'select')
      const guarded: typeof original = selection => {
        const refusal = this.refusal(agent, selection)
        if (refusal) throw new HarnessEngineError(refusal.reason, 'HARNESS_MODEL_LOCKED')
        original.call(model, selection)
      }
      model.select = guarded
      releases.set(agent, () => {
        if (model.select !== guarded) return
        if (descriptor) Object.defineProperty(model, 'select', descriptor)
        else Reflect.deleteProperty(model, 'select')
      })
      const binding = this.bindingOf(agent.session)
      const current = model.current()
      if (binding && (!current || (!sameSelection(binding, current) && !this.isStaleEffortClear(binding, current)))) {
        original.call(model, {
          provider: binding.provider, model: binding.model,
          ...binding.reasoningEffort ? { reasoningEffort: binding.reasoningEffort as NonNullable<ModelSelection['reasoningEffort']> } : {},
        })
      }
    }
    this.guardTeamChanges(ctx)
    ctx.on('agent/created', async ({ agent, source, signal }) => {
      guard(agent)
      await this.applySessionDefaults(agent, source, signal)
    })
    for (const agent of ctx.agents.list()) guard(agent)
    ctx.effect(() => () => {
      for (const release of releases.values()) release()
      releases.clear()
    })
    ctx.on('agent/disposed', ({ agent }) => {
      releases.get(agent)?.()
      releases.delete(agent)
      for (const { engine, route } of this.engines.values()) {
        route.release(agent).catch((error: unknown) => {
          ctx.logger.warn(`harness ${engine.id}: releasing session "${agent.id}" failed: %o`, error)
        })
      }
    })
    ctx.on('session/event', (session, event) => {
      trackStep(session, event)
      if (event.type !== 'turn/start' && event.type !== 'turn/end' && event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
      const agent = ctx.agents.get(session.id)
      if (agent?.session !== session) return
      const binding = this.bindingOf(session)
      const row = this.nativeMetrics.record(agent, event, binding)
      if (row) this.report(row)
      if (event.type === 'turn/start') {
        this.lastTurn.set(agent, event.data.turn)
        this.recoveries.delete(agent)
      }
      if (event.type === 'turn/end' && event.data.reason.kind === 'error' && binding
        && !['HARNESS_MODEL_LOCKED', 'HARNESS_ENGINE_NO_INPUT', 'ABORTED'].includes(event.data.reason.error.code)) {
        void this.prepareRecovery(agent, binding, event.data.turn, event.seq).catch(error => {
          ctx.logger.warn('harness: 无法建立备用会话 %o', error)
        })
      }
    })
  }

  /**
   * Read the binding a Session's first model step recorded.
   * @param session - Session whose committed records are read.
   * @returns the binding, or null before the first model step.
   */
  bindingOf(session: Session): HarnessBinding | null {
    return this.bindingHandle.stateOf(session)?.binding ?? null
  }

  /**
   * Whether a Host tool stays visible to the Agent's engine under the Skills Console catalog.
   * The bound engine selects the policy; unbound Sessions and the native loop read the `dsh` policy.
   * Absent capabilities or an engine the catalog does not cover keep the tool visible.
   * @param agent - Agent whose Session binding selects the engine policy.
   * @param name - Host tool name as the loopback MCP bridge lists it.
   */
  mcpToolVisible(agent: Agent, name: string): boolean {
    const bound = this.bindingOf(agent.session)?.engine
    const engine = bound && bound !== NATIVE_ENGINE_ID ? bound : 'dsh'
    return capabilityToolVisible(this.policy.forEngine(engine), name)
  }

  /** Read the live teamwork state when the Host exposes a readable team service. */
  private collaborationSnapshot(agent: Agent): boolean | undefined {
    const teams = this.owner.get('agentTeams' as never) as TeamControl | undefined
    if (teams === undefined || typeof teams.isEnabled !== 'function') return undefined
    try {
      const enabled = teams.isEnabled(agent)
      return typeof enabled === 'boolean' ? enabled : undefined
    } catch { return undefined }
  }

  /** Refuse an admitted step when the live teamwork state drifted from the binding snapshot. */
  private assertCollaborationMatches(agent: Agent, binding: HarnessBinding): void {
    if (binding.collaboration === undefined) return
    if (this.collaborationSnapshot(agent) !== binding.collaboration) {
      throw stepFailure(
        'HARNESS_CONFIG_LOCKED',
        `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，协作模式与绑定时不一致，无法继续。请新建会话。`,
      )
    }
  }

  /**
   * Explicitly lock an unbound Session to its currently selected route before the first model step.
   * The durable binding is the same record the first step writes, so the step guard, the `model.select`
   * wrapper and the Agent teamwork guard keep applying without another lock path.
   * @param agent - live Agent whose Session should be bound.
   * @param requested - route shown by the caller; when given it must match the Agent's current selection.
   * @returns the recorded binding in the client `modelSelectionLock` shape.
   */
  async lockSelection(agent: Agent, requested?: RouteChoice): Promise<SelectionLock> {
    const current = agent.model.current()
    if (!current) throw new Error('invalid')
    const desired: RouteChoice = requested === undefined
      ? {
        provider: String(current.provider),
        model: String(current.model),
        ...current.reasoningEffort === undefined ? {} : { reasoningEffort: String(current.reasoningEffort) },
      }
      : {
        provider: requested.provider,
        model: requested.model,
        ...requested.reasoningEffort === undefined ? {} : { reasoningEffort: requested.reasoningEffort },
      }
    if (!sameSelection(current, desired)) throw new Error('invalid')
    const existing = this.bindingOf(agent.session)
    if (existing !== null) {
      if (!sameSelection(existing, desired)) {
        throw new HarnessEngineError(this.refusal(agent, desired)?.reason ?? '当前会话已锁定。请带历史新建会话来切换。', 'HARNESS_MODEL_LOCKED')
      }
      return selectionLock(existing)
    }
    if (!(await this.selectionAvailable(desired))) throw new Error('invalid')
    const settled = this.bindingOf(agent.session)
    if (settled !== null) {
      if (!sameSelection(settled, desired)) {
        throw new HarnessEngineError(this.refusal(agent, desired)?.reason ?? '当前会话已锁定。请带历史新建会话来切换。', 'HARNESS_MODEL_LOCKED')
      }
      return selectionLock(settled)
    }
    const latest = agent.model.current()
    if (!latest || !sameSelection(latest, desired)) throw new Error('invalid')
    this.bind(agent, desired)
    return selectionLock(desired)
  }

  /**
   * Register one external engine for the calling plugin's lifetime: its provider routes join `ctx.llm`, and its
   * preset's Sessions run their model steps as engine turns. Disposal releases the routes and closes every
   * conversation of the engine.
   * @param engine - engine identity, preset, routes, policies, and conversation opener.
   * @returns the effect disposer.
   * @throws {@link HarnessEngineError} `HARNESS_ENGINE_INVALID` when the registration conflicts with another engine
   *   or names an unlisted model.
   */
  registerEngine(source: HarnessEngine): () => Promise<void> {
    this.assertRegistrable(source)
    const engine = configuredEngine(source, () => this.preference(source.id))
    const records: EngineRecords = {
      report: row => this.report(row),
      providerEnv: () => this.providerEnv(engine.id),
      bindingOf: session => this.bindingOf(session),
      conversationOf: (session, id) => {
        const entries = this.conversationHandle.stateOf(session).engines
        return Object.hasOwn(entries, id) ? entries[id] : undefined
      },
      recordConversation: (session, record) => { appendHostRecord(session, ENGINE_SESSION_RECORD, record) },
      recordDelivered: (session, record) => { appendHostRecord(session, DELIVERED_RECORD, record) },
    }
    return this.ctx.effect(() => {
      this.assertRegistrable(engine)
      const route = new EngineRoute(this.owner, engine, records, this.bridge, () => this.nativeAuxiliaryRoute(), this.policy)
      const routes = this.ctx.llm.registerAdapter(Object.keys(engine.routes), route.adapter)
      this.engines.set(engine.id, { engine, route, source })
      return async () => {
        if (this.engines.get(engine.id)?.route === route) this.engines.delete(engine.id)
        routes()
        await route.close()
      }
    }, 'harness.registerEngine()')
  }

  registerAcpFactory(factory: (options: CustomEngine) => HarnessEngine): () => void {
    this.factories.add(factory)
    this.syncCustom()
    return () => {
      if (!this.factories.delete(factory)) return
      for (const release of this.custom.values()) void release()
      this.custom.clear()
      this.syncCustom()
    }
  }

  private syncCustom(): void {
    const create = this.factories.values().next().value
    if (!create) return
    const configs = this.config.customEngines.get()
    for (const [id, release] of this.custom) {
      if (configs.some(row => row.id === id)) continue
      this.custom.delete(id)
      void release()
    }
    for (const row of configs) {
      if (this.engines.has(row.id)) continue
      try {
        this.custom.set(row.id, this.registerEngine(create({ ...row, args: [...row.args] })))
      } catch (error) { this.owner.logger.warn('harness: 自定义引擎注册失败 %o', error) }
    }
  }

  private async providerEnv(id: string): Promise<Record<string, string>> {
    const selected = this.preference(id)?.switchName
    if (!selected) return {}
    try { return await switchEnvironment(id, selected) } catch {
      throw stepFailure('HARNESS_ENGINE_AUTH_REQUIRED', '无法读取指定的 CC Switch 供应商，请重新选择或恢复跟随。')
    }
  }

  private report(row: TurnMetrics): void {
    this.metrics.push(row)
    if (this.metrics.length > 200) this.metrics.shift()
  }

  private async prepareRecovery(agent: Agent, binding: HarnessBinding, turn: number, atSeq: number): Promise<void> {
    const target = this.preference(binding.engine)?.fallback
    if (!target?.automatic || agent.session.header.origin === 'subagent'
      || (binding.provider === target.provider && binding.model === target.model)) return
    const ctx = this.owner
    const sessions = ctx.get('sessionController' as never) as {
      fork(request: { sessionId: SessionId; atSeq: number }): Promise<{ sessionId: SessionId }>
    } | undefined
    if (!sessions?.fork) return
    const { provider, model } = target
    await agent.whenIdle()
    if (!(await ctx.llm.listModels(provider)).some(entry => entry.id === model)) return
    await ctx.llm.resolveCallConfig({ provider, model })
    if (this.lastTurn.get(agent) !== turn || ctx.agents.get(agent.id) !== agent) return
    const { sessionId } = await sessions.fork({ sessionId: agent.id, atSeq })
    const branch = ctx.agents.get(sessionId)
    if (!branch || this.bindingOf(branch.session)) return
    // 不更改全局默认，不自动重跑可能有副作用的指令。
    branch.model.select({ provider, model })
    if (this.lastTurn.get(agent) === turn) this.recoveries.set(agent, { sessionId, model })
  }

  private async operate(method: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const ctx = this.owner
    if (method === 'check') {
      const rows = await Promise.all([...this.engines.values()].map(async ({ engine, route }): Promise<CheckRow> => {
        try {
          const env = await route.environment(route.route(engine.defaultModel.provider))
          return await diagnose(engine, signal, env)
        } catch {
          signal.throwIfAborted()
          return { name: engine.displayName, installed: '检测失败', auth: '请检查供应商设置', network: '未知', models: '未知' }
        }
      }))
      const native = ctx.llm.listProviders().filter(p => !this.engineForProvider(p.id))
      const counts = await Promise.all(native.map(async p => (await ctx.llm.listModels(p.id).catch(() => [])).length))
      rows.unshift({
        name: NATIVE_ENGINE_NAME, installed: '已加载', auth: '由 DSH 管理',
        network: await network('https://api.deepseek.com', signal), models: '目录中有 ' + counts.reduce((a, b) => a + b, 0) + ' 个模型',
      })
      return rows
    }
    const data = validate.object({
      sessionId: validate.string().min(1).max(512).optional(),
      id: validate.string().min(1).max(256).optional(),
      value: validate.string().trim().max(16000).optional(),
      selection: validate.object({
        provider: validate.string().min(1).max(512),
        model: validate.string().min(1).max(512),
        reasoningEffort: validate.string().min(1).max(256).optional(),
      }).optional(),
    }).parse(typeof payload === 'string' ? { sessionId: payload } : payload)
    if (method === 'overview') {
      const tasks = ctx.agents.list().flatMap(agent => {
        const state = this.processStatus(agent.id)
        const binding = this.bindingOf(agent.session)
        if (!binding || (!state && agent.status !== 'running')) return []
        return [{ sessionId: agent.id, engine: state?.engine ?? this.engineName(binding.engine),
          busy: state?.busy ?? agent.status === 'running', model: binding.model }]
      })
      const pref = this.preference(data.id ?? '')
      const active = data.sessionId && ctx.agents.get(brandString<SessionId>(data.sessionId))
      return {
        tasks, metrics: [...this.metrics].reverse(), isCustom: this.custom.has(data.id ?? ''),
        recovery: active ? this.recoveries.get(active) : undefined,
        selected: pref?.switchName ?? '', fallback: pref?.fallback, current: data.sessionId ? this.processStatus(data.sessionId) : null,
      } satisfies RunSnapshot
    }
    if (!data.sessionId) throw new Error('invalid')
    const agent = ctx.agents.get(brandString<SessionId>(data.sessionId))
    if (!agent) throw new Error('no-process')
    if (method === 'lock') return await this.lockSelection(agent, data.selection)
    if (method === 'probe' || method === 'probe-receipt') {
      const label = validate.string().trim().min(1).max(256)
      const target = validate.object({ provider: label, model: label }).parse(payload)
      if (!(await ctx.llm.listModels(target.provider)).some(row => row.id === target.model)) throw new Error('invalid')
      const engine = this.engineForProvider(target.provider)
      const route = engine && this.engines.get(engine.id)?.route
      const receipt = await probeModelReceipt(ctx, agent, target, signal, route && engine
        ? { engine, env: await route.environment(route.route(target.provider)) } : undefined)
      return method === 'probe' ? receipt.message : receipt
    }
    if (method === 'collaborate') return collaborate(ctx, agent, payload, signal, this.metrics)
    const binding = this.bindingOf(agent.session)
    const route = binding && this.engines.get(binding.engine)?.route
    if (!route) {
      if (method === 'stop' && agent.status === 'running') {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        return null
      }
      throw new Error('no-process')
    }
    await route.control(agent, method, data.value ?? '')
    return null
  }

  /** Query the live pool without loading a session or replaying its projections. */
  processStatus(sessionId: string) {
    for (const { route } of this.engines.values()) {
      const process = route.processStatus(sessionId)
      if (process !== null) return process
    }
    return null
  }

  private preference(id: string): EnginePreferences | undefined {
    return this.config.enginePreferences.get().find(row => row.id === id)
  }

  private engineForProvider(provider: string): HarnessEngine | undefined {
    for (const { engine } of this.engines.values()) {
      if (Object.hasOwn(engine.routes, provider)) return engine
    }
    return undefined
  }

  private engineForPreset(preset: string): HarnessEngine | undefined {
    for (const { engine } of this.engines.values()) {
      if (engine.preset === preset) return engine
    }
    return undefined
  }

  /** Prefer the user's native selections, then the first non-engine provider as the last resort. */
  private async nativeAuxiliaryRoute(): Promise<{ provider: string; model: string } | undefined> {
    const candidates: Array<{ provider?: unknown; model?: unknown } | undefined> = []
    const preferred = this.preference(NATIVE_ENGINE_ID)?.preferred
    if (preferred !== undefined) candidates.push(preferred)
    if (this.config.nativeDefault !== undefined) candidates.push(this.config.nativeDefault)
    try {
      const defaults = this.ctx.get('agentDefaultModel' as never) as { currentSelection?: () => { provider?: unknown; model?: unknown } | undefined } | undefined
      candidates.push(defaults?.currentSelection?.())
    } catch {
      // Older hosts have no global default-model service; the catalog fallback still applies.
    }
    const native = this.ctx.llm.listProviders().filter(provider => this.engineForProvider(provider.id) === undefined)
    for (const candidate of candidates) {
      if (typeof candidate?.provider !== 'string' || typeof candidate?.model !== 'string') continue
      const provider = candidate.provider.trim()
      const model = candidate.model.trim()
      if (!native.some(row => row.id === provider)) continue
      try {
        if ((await this.ctx.llm.listModels(provider)).some(row => row.id === model)) return { provider, model }
      } catch {
        // A stale selection does not block the remaining native routes.
      }
    }
    for (const provider of native) {
      try {
        const models = await this.ctx.llm.listModels(provider.id)
        const model = models[0]?.id
        if (typeof model === 'string' && model !== '') return { provider: provider.id, model }
      } catch {
        // A provider with no readable catalog cannot answer an auxiliary request.
      }
    }
    return undefined
  }

  private engineName(id: string): string {
    return this.engines.get(id)?.engine.displayName ?? (id === NATIVE_ENGINE_ID ? NATIVE_ENGINE_NAME : id)
  }

  private assertRegistrable(engine: HarnessEngine): void {
    const invalid = (reason: string): never => {
      throw new HarnessEngineError(`harness engine "${engine.id}": ${reason}`, 'HARNESS_ENGINE_INVALID')
    }
    if (engine.id.trim().length === 0 || engine.id === NATIVE_ENGINE_ID) invalid('the engine id must be non-empty and not "deepseek-harness"')
    if (this.engines.has(engine.id)) invalid('an engine with this id is already registered')
    if (this.engineForPreset(engine.preset) !== undefined) invalid(`preset "${engine.preset}" already belongs to another engine`)
    const routes = Object.entries(engine.routes)
    if (routes.length === 0) invalid('at least one route is required')
    for (const [provider, route] of routes) {
      if (this.engineForProvider(provider) !== undefined) invalid(`route "${provider}" already belongs to another engine`)
      if (route.models.length === 0) invalid(`route "${provider}" lists no model`)
      for (const model of route.models) {
        if (model.defaultEffort !== undefined && !(model.efforts ?? []).includes(model.defaultEffort)) {
          invalid(`model "${model.id}" names default effort "${model.defaultEffort}" outside its efforts`)
        }
        for (const modality of model.inputModalities ?? []) {
          if (modality !== 'text' && modality !== 'image') {
            invalid(`model "${model.id}" declares unknown input modality "${modality}"`)
          }
        }
      }
    }
    const { provider, model } = engine.defaultModel
    if (!Object.hasOwn(engine.routes, provider) || !engine.routes[provider]?.models.some(entry => entry.id === model)) {
      invalid(`default model ${provider}/${model} is not listed by the engine`)
    }
    // A newly registered route may close a cycle through an existing engine, including back to this candidate.
    let current: HarnessEngine | undefined = engine
    const visited = new Set<string>([engine.id])
    while (current?.auxiliaryRoute !== undefined) {
      const provider = current.auxiliaryRoute.provider
      if (Object.hasOwn(engine.routes, provider)) invalid('the auxiliary route must not lead back to this engine')
      current = this.engineForProvider(provider)
      if (current !== undefined && visited.has(current.id)) invalid('the auxiliary routes must not form a cycle')
      if (current !== undefined) visited.add(current.id)
    }
    for (const [label, value] of [['idleTimeoutMs', engine.idleTimeoutMs], ['approvalTimeoutMs', engine.approvalTimeoutMs]] as const) {
      if (value !== undefined && (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS)) {
        invalid(`${label} must be a positive number no greater than ${MAX_TIMER_DELAY_MS}`)
      }
    }
  }

  /**
   * Engines the composer button offers. The native row has an empty provider when no native default is configured;
   * the button then picks a catalog model that belongs to no engine.
   */
  private roster(): HarnessEngineRoster {
    const native: ConfiguredModel | undefined = this.preference(NATIVE_ENGINE_ID)?.preferred ?? this.config.nativeDefault
    const engines: HarnessEngineChoice[] = [{
      id: NATIVE_ENGINE_ID,
      name: NATIVE_ENGINE_NAME,
      provider: native?.provider ?? '',
      model: native?.model ?? '',
      ...native?.reasoningEffort === undefined ? {} : { reasoningEffort: native.reasoningEffort },
    }]
    for (const { engine } of this.engines.values()) {
      const { provider, model } = engine.defaultModel
      const listed = engine.routes[provider]?.models.find(entry => entry.id === model)
      engines.push({
        id: engine.id,
        name: engine.displayName,
        provider,
        providers: Object.keys(engine.routes),
        model,
        ...listed?.defaultEffort === undefined ? {} : { reasoningEffort: listed.defaultEffort },
      })
    }
    return { engines }
  }

  /**
   * Bind at the first admitted model step and refuse a different route afterwards. A step that sends no
   * request needs no check. Throwing before `step/start` returns the claimed input to the inbox.
   */
  private async guardStep(
    payload: { agent: Agent; messages: readonly unknown[]; step: number; signal: AbortSignal; modelSelection: Readonly<ModelSelection> },
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const decision = await next()
    if (decision.kind === 'reject' || payload.signal.aborted) return decision
    if (decision.messages.length === 0 && (payload.step === 1 || payload.messages.length > 0)) return decision
    const { agent, modelSelection } = payload
    const binding = this.bindingOf(agent.session)
    if (binding !== null) this.assertCollaborationMatches(agent, binding)
    if (binding === null) {
      this.bind(agent, modelSelection)
      // 首个请求可能在模型菜单更新期间完成准备。
      const current = agent.model.current()
      if (!current || !sameSelection(modelSelection, current)) agent.model.select(modelSelection)
      return decision
    }
    if (!sameSelection(binding, modelSelection) && !this.isStaleEffortClear(binding, modelSelection)) {
      throw stepFailure(
        'HARNESS_MODEL_LOCKED',
        `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，无法改为 ${routeText(modelSelection)}。请带历史新建会话。`,
      )
    }
    return decision
  }

  private bind(agent: Agent, selection: RouteChoice): void {
    const presets = this.owner.get('agentPresets')
    const preset = presets?.presetForSession(agent.session) ?? null
    const modelEngine = this.engineForProvider(selection.provider)
    const collaboration = this.collaborationSnapshot(agent)
    const binding: HarnessBinding = {
      engine: modelEngine?.id ?? NATIVE_ENGINE_ID,
      ...preset === null ? {} : { preset },
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      ...collaboration === undefined ? {} : { collaboration },
    }
    appendHostRecord(agent.session, BOUND_RECORD, binding)
  }

  private refusal(agent: Agent, selection: RouteChoice): { reason: string } | undefined {
    const binding = this.bindingOf(agent.session)
    if (binding === null || sameSelection(binding, selection) || this.isStaleEffortClear(binding, selection)) return undefined
    return {
      reason: `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}。请带历史新建会话来切换。`,
    }
  }

  /** A bound effort may be dropped once the live catalog no longer advertises it. */
  private isStaleEffortClear(binding: RouteChoice, selection: RouteChoice): boolean {
    if (binding.provider !== selection.provider || binding.model !== selection.model) return false
    if (binding.reasoningEffort === undefined || selection.reasoningEffort !== undefined) return false
    const listed = this.engineForProvider(binding.provider)?.routes[binding.provider]?.models.find(model => model.id === binding.model)
    return listed !== undefined && !(listed.efforts ?? []).includes(binding.reasoningEffort)
  }

  /** Clear an Agent's effort after the live catalog stops advertising it. */
  private async clearStaleEffortSelection(provider: string): Promise<void> {
    for (const agent of this.owner.agents.list()) {
      let current: ReturnType<Agent['model']['current']> | undefined
      try { current = agent.model.current() } catch { continue }
      if (current === undefined || current.provider !== provider || current.reasoningEffort === undefined) continue
      try {
        if (await this.selectionAvailable(current)) continue
        const latest = agent.model.current()
        if (latest === undefined || latest.provider !== current.provider || latest.model !== current.model || latest.reasoningEffort !== current.reasoningEffort) continue
        agent.model.select({ provider: current.provider, model: current.model })
      } catch (error: unknown) {
        this.owner.logger.warn('harness: could not clear stale reasoning effort for %s/%s: %o', current.provider, current.model, error)
      }
    }
  }

  private sessionDefaults(): NewSessionDefaults | undefined {
    const value = this.config.sessionDefaults?.get()
    return value?.selection === undefined && value?.collaboration === undefined ? undefined : value
  }

  private async selectionAvailable(selection: RouteChoice): Promise<boolean> {
    try {
      const info = await this.owner.llm.resolveModelInfo(selection.provider, selection.model)
      return selection.reasoningEffort === undefined
        || info.reasoning?.efforts.some(effort => String(effort.id) === selection.reasoningEffort) === true
    } catch {
      return false
    }
  }

  /** Validate a defaults document saved from the engine console. */
  async validateSessionDefaults(value: NewSessionDefaults): Promise<boolean> {
    return value.selection === undefined || await this.selectionAvailable(value.selection)
  }

  private isBlankRoot(agent: Agent): boolean {
    const header = agent.session.header
    if (header.origin !== undefined || header.isSeeded === true || header.parentSession !== undefined) return false
    const boundary = this.owner.agents.turnBoundaryOf(agent.session)
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }

  /** Apply configured defaults once to a newly created blank ordinary Session. */
  private async applySessionDefaults(agent: Agent, source: string, signal?: AbortSignal): Promise<void> {
    const defaults = this.sessionDefaults()
    if (defaults === undefined || source !== 'startup') return
    if (this.bindingOf(agent.session) !== null || !this.isBlankRoot(agent)) return
    await this.applyDefaults(agent, defaults, signal)
  }

  private async applyDefaults(agent: Agent, defaults: NewSessionDefaults, signal?: AbortSignal): Promise<void> {
    const teams = this.owner.get('agentTeams' as never) as TeamControl | undefined
    // Validate the model before changing teamwork, so an unavailable default leaves the Session untouched.
    if (defaults.selection !== undefined && !(await this.selectionAvailable(defaults.selection))) {
      this.owner.logger.warn('harness: new-session default %s/%s is unavailable; leaving this Session unchanged',
        defaults.selection.provider, defaults.selection.model)
      return
    }
    if (teams !== undefined && defaults.collaboration !== undefined) {
      try {
        const current = typeof teams.isEnabled === 'function' ? teams.isEnabled(agent) : false
        if (current !== defaults.collaboration) await teams.setEnabled(agent, defaults.collaboration, signal)
      } catch (error) {
        this.owner.logger.warn('harness: applying the new-session teamwork default failed: %o', error)
      }
    }
    if (defaults.selection === undefined) return
    const selection: ModelSelection = {
      provider: defaults.selection.provider,
      model: defaults.selection.model,
      ...defaults.selection.reasoningEffort === undefined ? {} : {
        reasoningEffort: defaults.selection.reasoningEffort as NonNullable<ModelSelection['reasoningEffort']>,
      },
    }
    agent.model.select(selection)
  }

  /** Reject post-binding Team-mode changes even when the Host's Team pane stays clickable. */
  private guardTeamChanges(ctx: Context): void {
    const inject = ctx.inject as unknown as (deps: readonly string[], callback: (scope: Context) => void) => unknown
    inject.call(ctx, ['agentTeams'], (scope) => {
      const raw = scope.get('agentTeams' as never) as TeamControl | undefined
      if (raw === undefined || typeof raw.setEnabled !== 'function') return
      const team = raw as TeamControl & { setEnabled: TeamControl['setEnabled'] }
      const original = team.setEnabled
      const descriptor = Object.getOwnPropertyDescriptor(team, 'setEnabled')
      const guarded: TeamControl['setEnabled'] = async (agent, enabled, signal) => {
        const binding = this.bindingOf(agent.session)
        if (binding !== null) {
          const current = this.collaborationSnapshot(agent)
          const expected = binding.collaboration
          const denied = expected === undefined
            ? current === undefined || current !== enabled
            : enabled !== expected || current === undefined || current !== expected
          if (denied) {
            throw new HarnessEngineError(
              `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，无法切换协作模式。请新建会话。`,
              'HARNESS_CONFIG_LOCKED',
            )
          }
        }
        return await original.call(team, agent, enabled, signal)
      }
      team.setEnabled = guarded
      scope.effect(() => () => {
        if (team.setEnabled !== guarded) return
        if (descriptor !== undefined) Object.defineProperty(team, 'setEnabled', descriptor)
        else Reflect.deleteProperty(team, 'setEnabled')
      }, 'harness team guard')
    })
  }

}

export default HarnessService
