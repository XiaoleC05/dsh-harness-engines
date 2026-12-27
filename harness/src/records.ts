/**
 * The harness plugin records and the two projections that fold them: the Session's binding,
 * published to clients as `modelSelectionLock`, and its external engine conversations.
 * @module
 */

import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { readHostRecord } from './host.ts'
import type {
  HarnessBinding,
  HarnessDeliveredRecord,
  HarnessEngineSessionRecord,
  HarnessEngineSessionState,
} from './types.ts'

/** Record of the binding a Session's first model step wrote. */
export const BOUND_RECORD = 'plugin:harness/bound'

/** Record of an external engine conversation opened for a Session. */
export const ENGINE_SESSION_RECORD = 'plugin:harness/engine-session'

/** Record of the last Session message an external engine conversation accepted. */
export const DELIVERED_RECORD = 'plugin:harness/delivered'

/** One engine the composer button can select, with the model it records. */
export interface HarnessEngineChoice {
  readonly id: string
  readonly name: string
  /** Empty for the native engine when no native default model is configured. */
  readonly provider: string
  /** All routes owned by an external engine, including its default provider. */
  readonly providers?: readonly string[]
  readonly model: string
  readonly reasoningEffort?: string
}

/** Engines offered beside the model button. */
export interface HarnessEngineRoster {
  readonly engines: readonly HarnessEngineChoice[]
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Bound model selection published by this plugin. DSH 0.4 no longer declares this key. */
    modelSelectionLock: SelectionLock | null
    /** Engine button roster. Excluded from Session summary payloads. */
    harnessEngines: SessionProjectionSummaryExcluded<HarnessEngineRoster>
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** The engine, preset, and model route of the Session's first model step; every later step keeps the route. */
    'plugin:harness/bound': HarnessBinding
    /** An external engine conversation opened for the Session, which later turns resume. */
    'plugin:harness/engine-session': HarnessEngineSessionRecord
    /** The last Session message whose content the external engine conversation accepted. */
    'plugin:harness/delivered': HarnessDeliveredRecord
  }
}

const bindingSchema: z.ZodType<HarnessBinding> = z.object({
  engine: z.string().min(1),
  preset: z.string().min(1).exactOptional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).exactOptional(),
  collaboration: z.boolean().exactOptional(),
}).strict()

const engineSessionRecordSchema: z.ZodType<HarnessEngineSessionRecord> = z.object({
  engine: z.string().min(1),
  externalSessionId: z.string().min(1),
  cwd: z.string().min(1),
}).strict()

const deliveredRecordSchema: z.ZodType<HarnessDeliveredRecord> = z.object({
  engine: z.string().min(1),
  externalSessionId: z.string().min(1),
  throughMessageId: z.string().min(1),
}).strict()

/** Client view of a bound model selection. Hosts that do not know this projection ignore it. */
export interface SelectionLock {
  readonly selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
}

const lockSchema: z.ZodType<SelectionLock> = z.object({
  selection: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1).exactOptional(),
  }).strict(),
}).strict()

/** Each fork may select its own route before its first local step. */
export interface BindingState {
  readonly inheritedEventCount: number
  readonly binding: HarnessBinding | null
  readonly lock: SelectionLock | null
}

const bindingStateSchema: z.ZodType<BindingState> = z.object({
  inheritedEventCount: z.number().int().nonnegative(),
  binding: bindingSchema.nullable(),
  lock: lockSchema.nullable(),
}).strict()

export const bindingProjection = {
  key: 'modelSelectionLock',
  stateVersion: 2,
  stateSchema: bindingStateSchema,
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, binding: null, lock: null }),
  apply: (state, event) => {
    if (state.binding !== null) return state
    const record = readHostRecord(event)
    if (record?.type !== BOUND_RECORD || record.seq < state.inheritedEventCount) return state
    const parsed = bindingSchema.safeParse(record.data)
    if (!parsed.success) return state
    const { provider, model, reasoningEffort } = parsed.data
    return {
      ...state,
      binding: parsed.data,
      lock: { selection: { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } } },
    }
  },
  wire: {
    viewSchema: lockSchema.nullable(),
    view: state => state.lock,
    summary: false,
  },
} satisfies ProjectionDefinition<'modelSelectionLock', BindingState>

/** Fold state of the external engine conversations of one Session. */
export interface EngineSessionsState {
  readonly inheritedEventCount: number
  /** Latest conversation of each engine, keyed by engine identity. */
  readonly engines: Readonly<Record<string, HarnessEngineSessionState>>
}

const engineSessionStateSchema: z.ZodType<HarnessEngineSessionState> = z.object({
  externalSessionId: z.string().min(1),
  cwd: z.string().min(1),
  deliveredThrough: z.string().min(1).nullable(),
  inherited: z.boolean(),
}).strict()

const engineSessionsStateSchema: z.ZodType<EngineSessionsState> = z.object({
  inheritedEventCount: z.number().int().nonnegative(),
  engines: z.record(z.string(), engineSessionStateSchema),
}).strict()

/**
 * Fold `plugin:harness/engine-session` and `plugin:harness/delivered` records into each engine's latest
 * conversation. A delivery record applies only to the conversation it names. A conversation recorded
 * inside the fork-inherited prefix is marked `inherited`. Invalid payloads are skipped, as a restored
 * record carries whatever an earlier build wrote.
 */
export const engineSessionsProjection = {
  key: 'harnessEngineSessions',
  stateVersion: 1,
  stateSchema: engineSessionsStateSchema,
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, engines: {} }),
  apply: (state, event) => {
    const record = readHostRecord(event)
    if (record?.type === ENGINE_SESSION_RECORD) {
      const parsed = engineSessionRecordSchema.safeParse(record.data)
      if (!parsed.success) return state
      const { engine, externalSessionId, cwd } = parsed.data
      const next: HarnessEngineSessionState = {
        externalSessionId,
        cwd,
        deliveredThrough: null,
        inherited: record.seq < state.inheritedEventCount,
      }
      return { ...state, engines: { ...state.engines, [engine]: next } }
    }
    if (record?.type !== DELIVERED_RECORD) return state
    const parsed = deliveredRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const current = state.engines[parsed.data.engine]
    if (current?.externalSessionId !== parsed.data.externalSessionId) return state
    return {
      ...state,
      engines: { ...state.engines, [parsed.data.engine]: { ...current, deliveredThrough: parsed.data.throughMessageId } },
    }
  },
} satisfies ProjectionDefinition<'harnessEngineSessions', EngineSessionsState>

const engineChoiceSchema: z.ZodType<HarnessEngineChoice> = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string(),
  providers: z.array(z.string().min(1)).exactOptional(),
  model: z.string(),
  reasoningEffort: z.string().min(1).exactOptional(),
}).strict()

const engineRosterSchema: z.ZodType<HarnessEngineRoster> = z.object({
  engines: z.array(engineChoiceSchema),
}).strict()

/**
 * Publish the composer engine button's roster. The folded state is the roster at initialization.
 * The wire view reads the live registry, so a checkpoint from an earlier registration still lists
 * engines that registered later.
 * @param read - current engines, including the native row.
 * @returns the projection definition.
 */
export function enginesProjection(read: () => HarnessEngineRoster) {
  return {
    key: 'harnessEngines',
    stateVersion: 1,
    stateSchema: engineRosterSchema,
    init: () => read(),
    apply: (state: HarnessEngineRoster) => state,
    wire: { viewSchema: engineRosterSchema, view: () => read(), summary: false },
  } satisfies ProjectionDefinition<'harnessEngines', HarnessEngineRoster>
}
