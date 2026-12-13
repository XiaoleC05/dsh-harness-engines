/** Live, per-profile overrides. Engine credentials and executable arguments stay on the host. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { SettingsForms } from '@deepseek-ai/dsh-settings'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { z } from 'zod'
import schema from '@deepseek-ai/schemastery'
import { SETTINGS_CHANNEL, type EngineDocument, type EnginePreferences, type EngineProcessStatus, type ModelRow } from './preferences.ts'
import type { HarnessEngine, HarnessEngineModel, HarnessEngineRoute } from './types.ts'
import { openSwitch, readSwitch, switchLauncher } from './switch.ts'

const label = schema.string().min(1).max(256).required()
export const preferenceSchema = schema.array(schema.object({
  id: label,
  preferred: schema.union([schema.object({ provider: label, model: label }), schema.const(undefined)]),
  idleTimeoutMs: schema.natural().min(1).max(MAX_TIMER_DELAY_MS),
  models: schema.array(schema.object({
    provider: label,
    id: label,
    name: label,
    contextWindow: schema.natural().min(1).max(Number.MAX_SAFE_INTEGER),
    efforts: schema.array(label).default([]),
    defaultEffort: schema.string().min(1),
    inputModalities: schema.array(schema.union(['text', 'image'] as const)).default(['text']),
  })).default([]),
})).default([]).volatile()

const name = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f]+$/u)
const request = z.object({
  revision: z.number().int().nonnegative(),
  preferences: z.object({
    id: name,
    preferred: z.object({ provider: name, model: name }).strict().exactOptional(),
    idleTimeoutMs: z.number().int().positive().max(MAX_TIMER_DELAY_MS).exactOptional(),
    models: z.array(z.object({
      provider: name, id: name, name,
      contextWindow: z.number().int().positive().exactOptional(),
      efforts: z.array(name).max(32).exactOptional(),
      defaultEffort: name.exactOptional(),
      inputModalities: z.array(z.enum(['text', 'image'])).max(2).exactOptional(),
    }).strict()).max(512),
  }).strict(),
}).strict()

export function validPreferences(value: EnginePreferences, source: HarnessEngine | undefined): boolean {
  if (!source) return value.id === 'deepseek-harness' && !value.models.length && value.idleTimeoutMs === undefined
  const seen = new Set<string>()
  for (const row of value.models) {
    const key = JSON.stringify([row.provider, row.id])
    const efforts = row.efforts ?? []
    if (!Object.hasOwn(source.routes, row.provider) || seen.has(key)
      || new Set(efforts).size !== efforts.length || (row.defaultEffort && !efforts.includes(row.defaultEffort))
      || (row.inputModalities && !row.inputModalities.includes('text'))) return false
    seen.add(key)
  }
  const choice = value.preferred
  return !choice || seen.has(JSON.stringify([choice.provider, choice.model]))
    || (Object.hasOwn(source.routes, choice.provider) && source.routes[choice.provider]?.models.some(m => m.id === choice.model) === true)
}

/** Only model facts go over the wire, including for third-party engines. */
export function modelRows(engine: HarnessEngine): ModelRow[] {
  return Object.entries(engine.routes).flatMap(([provider, route]) =>
    route.models.map(({ id, name, contextWindow, efforts, defaultEffort, inputModalities }) => ({
      provider, id, name,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...efforts === undefined ? {} : { efforts },
      ...defaultEffort === undefined ? {} : { defaultEffort },
      ...inputModalities === undefined ? {} : { inputModalities },
    })))
}

/** Keep source getters live so CC Switch writes and user edits both reach the next lookup. */
export function configuredEngine(source: HarnessEngine, read: () => EnginePreferences | undefined): HarnessEngine {
  const routes: Record<string, HarnessEngineRoute> = Object.fromEntries(Object.entries(source.routes).map(([provider, route]) => [
    provider, {
      get displayName() { return route.displayName },
      get env() { return route.env },
      get credentialEnv() { return route.credentialEnv },
      get models() {
        const overrides = read()?.models.filter(row => row.provider === provider)
        const original = route.models
        if (!overrides?.length) return original
        const models = new Map<string, HarnessEngineModel>(original.map(model => [model.id, model]))
        for (const model of overrides) models.set(model.id, model)
        return [...models.values()]
      },
    },
  ]))
  return {
    ...source,
    routes,
    get defaultModel() {
      const choice = read()?.preferred
      return choice && Object.hasOwn(routes, choice.provider) && routes[choice.provider]?.models.some(row => row.id === choice.model)
        ? choice : source.defaultModel
    },
    get idleTimeoutMs() { return read()?.idleTimeoutMs ?? source.idleTimeoutMs },
    open: input => source.open(input),
  }
}

interface SettingsSource {
  processStatus(sessionId: string): EngineProcessStatus | null
  roster(): unknown
  read(): Pick<EngineDocument, 'engines'>
  validate(value: EnginePreferences): Promise<boolean>
  preferences(): readonly EnginePreferences[]
}

export function mountEngineSettings(ctx: Context, source: SettingsSource): void {
  const ns = ctx.fiber.entry?.options.id ?? 'harness'
  let forms: SettingsForms | undefined
  ctx.inject(['settings'], child => {
    forms = child.settings
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    child.effect(() => () => { forms = undefined })
  })
  const revision = () => forms?.writable
    ? forms.describe({ redactSecrets: true }).find(row => row.ns === ns)?.revision ?? null : null
  ctx.inject(['connection', 'webServer'], child => {
    child.connection.rpc.handle(SETTINGS_CHANNEL, async (method, payload, signal, peer) => {
      const fail = (code: string) => ({ ok: false as const, error: { code, message: code, details: {} } })
      if (peer.principal.kind !== 'owner') return fail('forbidden')
      signal.throwIfAborted()
      try {
        if (method === 'roster') return { ok: true, value: source.roster() }
        if (method === 'processes') {
          if (typeof payload !== 'string' || !payload || payload.length > 512) return fail('invalid')
          return { ok: true, value: source.processStatus(payload) }
        }
        if (method === 'open-switch') {
          await openSwitch()
          return { ok: true, value: null }
        }
        if (method === 'save') {
          const parsed = request.safeParse(payload)
          if (!parsed.success) return fail('invalid')
          const { preferences, revision: expected } = parsed.data
          if (!forms?.writable) return fail('readonly')
          if (revision() !== expected) return fail('conflict')
          if (!await source.validate(preferences)) return fail('invalid')
          const rows = source.preferences().filter(row => row.id !== preferences.id)
          if (preferences.models.length || preferences.preferred || preferences.idleTimeoutMs) rows.push(preferences)
          signal.throwIfAborted()
          await forms.update(ns, { enginePreferences: rows }, expected)
        } else if (method !== 'load') return fail('unknown')
        const doc: EngineDocument = {
          ...source.read(), revision: revision(), providers: await readSwitch(), canOpenSwitch: !!switchLauncher(),
        }
        return { ok: true, value: doc }
      } catch (error) {
        if (signal.aborted) throw error
        return fail(error instanceof Error && Reflect.get(error, 'code') === 'SETTINGS_CONFLICT' ? 'conflict' : 'unavailable')
      }
    })
  })
}
