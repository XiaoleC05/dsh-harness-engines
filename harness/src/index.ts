/**
 * Per-Session harness binding. The first model step of every Session records its engine, preset, and model route;
 * later steps and Session model selections must keep that route. External agent engines register on
 * `ctx.harness`, which answers their provider routes by running one turn of the Session's engine conversation per
 * model step.
 * @module dsh-harness
 */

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
import { configuredEngine, modelRows, mountEngineSettings, preferenceSchema, validPreferences } from './engine-settings.ts'
import type { EnginePreferences } from './preferences.ts'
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
} from './records.ts'
import { DEFAULT_MCP_TOOLS, HarnessMcpBridge } from './mcp.ts'
import type { HarnessBinding, HarnessEngine } from './types.ts'

export { HarnessEngineError } from './error.ts'
export type { HarnessErrorCode } from './error.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    harness: HarnessService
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
  /**
   * Loopback MCP endpoint that offers Host tools to engine conversations.
   * Enabled unless `enabled` is false; `tools` replaces the default name list.
   */
  mcp?: {
    /** Whether engine conversations receive the endpoint. */
    enabled?: boolean
    /** Candidate tool names; a name no tool registers for the Session is skipped. */
    tools?: readonly string[]
  } | undefined
}

/** One registered engine and the route that answers it. */
interface EngineEntry {
  readonly source: HarnessEngine
  readonly engine: HarnessEngine
  readonly route: EngineRoute
}

/** A provider, model, and optional effort, whether branded by the Agent model API or plain from a Remote request. */
interface RouteChoice {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Whether two selections name the same route and effort; an absent effort is its own value. */
function sameSelection(binding: HarnessBinding, selection: RouteChoice): boolean {
  return binding.provider === selection.provider && binding.model === selection.model
    && binding.reasoningEffort === selection.reasoningEffort
}

/** Render a binding route with its explicit effort. */
function routeText(route: RouteChoice): string {
  return route.reasoningEffort === undefined
    ? `${route.provider}/${route.model}`
    : `${route.provider}/${route.model} (${route.reasoningEffort})`
}

/**
 * The `ctx.harness` service: engine registry, Session binding, and the model-route lock. Every Session binds at its
 * first admitted model step; the binding then refuses Session model selections and fails model steps that name
 * another route, so a Session keeps one harness and one model for its lifetime.
 */
export class HarnessService extends Service {
  static inject = ['agents', 'llm', 'sessionProjections']

  static Config = z.object({
    enginePreferences: preferenceSchema,
    nativeDefault: z.union([z.object({
      provider: z.string().min(1).required(),
      model: z.string().min(1).required(),
      reasoningEffort: z.string().min(1),
    }), z.const(undefined)]).description('Model the engine button records when DeepSeek Harness is chosen.'),
    mcp: z.object({
      enabled: z.boolean(),
      tools: z.array(z.string().min(1)),
    }).description('Offer Host tools to engine conversations over a loopback MCP endpoint.'),
  })

  private bindingHandle!: ProjectionHandle<BindingState | null>
  private conversationHandle!: ProjectionHandle<EngineSessionsState>
  private readonly owner: Context
  private readonly engines = new Map<string, EngineEntry>()
  private readonly bridge: HarnessMcpBridge | undefined

  /**
   * @param ctx - Host context carrying Agents, LLM, and Session projections.
   * @param config - validated harness settings.
   */
  constructor(ctx: Context, public config: Pick<Config, 'nativeDefault' | 'mcp'> & { enginePreferences: Volatile<EnginePreferences[]> }) {
    super(ctx, 'harness')
    this.owner = ctx
    this.bridge = (config.mcp?.enabled ?? true)
      ? new HarnessMcpBridge(ctx, {
        tools: config.mcp?.tools ?? DEFAULT_MCP_TOOLS,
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
    mountEngineSettings(ctx, {
      roster: () => this.roster(),
      processStatus: sessionId => this.processStatus(sessionId),
      preferences: () => this.config.enginePreferences.get(),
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
      for (const { engine } of this.engines.values()) {
        for (const provider of Object.keys(engine.routes)) ctx.emit('llm/models-updated', provider)
      }
    })
    ctx.on('agent/pre-step', async (payload, next) => this.guardStep(payload, next), { prepend: true })
    ctx.on('api-session/model-selecting', (agent, selection) => this.refusal(agent, selection))
    ctx.on('agent/disposed', ({ agent }) => {
      for (const { engine, route } of this.engines.values()) {
        route.release(agent).catch((error: unknown) => {
          ctx.logger.warn(`harness ${engine.id}: releasing session "${agent.id}" failed: %o`, error)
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
      const route = new EngineRoute(this.owner, engine, records, this.bridge)
      const routes = this.ctx.llm.registerAdapter(Object.keys(engine.routes), route.adapter)
      this.engines.set(engine.id, { engine, route, source })
      return async () => {
        if (this.engines.get(engine.id)?.route === route) this.engines.delete(engine.id)
        routes()
        await route.close()
      }
    }, 'harness.registerEngine()')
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
    // A newly registered route may close a cycle through an existing engine.
    let auxiliary = engine.auxiliaryRoute
    while (auxiliary !== undefined) {
      if (Object.hasOwn(engine.routes, auxiliary.provider)) invalid('the auxiliary route must not lead back to this engine')
      auxiliary = this.engineForProvider(auxiliary.provider)?.auxiliaryRoute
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
    if (binding === null) {
      this.bind(agent, modelSelection)
      return decision
    }
    if (!sameSelection(binding, modelSelection)) {
      throw stepFailure(
        'HARNESS_MODEL_LOCKED',
        `This session is locked to ${this.engineName(binding.engine)} · ${routeText(binding)}; it cannot continue with ${routeText(modelSelection)}. Start a new session to use another harness or model.`,
      )
    }
    return decision
  }

  private bind(agent: Agent, selection: Readonly<ModelSelection>): void {
    const presets = this.owner.get('agentPresets')
    const preset = presets?.presetForSession(agent.session) ?? null
    const modelEngine = this.engineForProvider(selection.provider)
    const binding: HarnessBinding = {
      engine: modelEngine?.id ?? NATIVE_ENGINE_ID,
      ...preset === null ? {} : { preset },
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
    }
    appendHostRecord(agent.session, BOUND_RECORD, binding)
  }

  private refusal(agent: Agent, selection: RouteChoice): { reason: string } | undefined {
    const binding = this.bindingOf(agent.session)
    if (binding === null || sameSelection(binding, selection)) return undefined
    return {
      reason: `This session is locked to ${this.engineName(binding.engine)} · ${routeText(binding)}. Start a new session to use another harness or model.`,
    }
  }

}

export default HarnessService
