import type { Context } from '@deepseek-ai/cordis'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { observeProcesses, type ProcessSnapshot } from './processes.ts'
import { harnessStatsReadings } from './stats.ts'

type Pressure = { contextWindow?: number; pressureTokens?: number; projectedTokens?: number }

/** 压缩只改变占用量，不增加计费量。 */
export function contextReadings(
  meter: ObservableSnapshot<Pressure | undefined>, processes: ObservableSnapshot<ProcessSnapshot>,
): ObservableSnapshot<Pressure | undefined> {
  let cachedEngine: { readonly limit: number; readonly used: number } | undefined
  let cachedEngineValue: Pressure | undefined
  let cachedBaseSource: Pressure | undefined
  let cachedBaseWindow: number | undefined
  let cachedBaseValue: Pressure | undefined

  const validWindow = (value: number | undefined): value is number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 1

  /** Keep a host estimate (already provider-anchored) from presenting more tokens than the window can hold. */
  const boundedBase = (base: Pressure | undefined): Pressure | undefined => {
    const window = base?.contextWindow
    if (base === undefined || !validWindow(window)) return base
    const pressureTokens = base.pressureTokens === undefined ? undefined : Math.min(base.pressureTokens, window)
    const projectedTokens = base.projectedTokens === undefined ? undefined : Math.min(base.projectedTokens, window)
    if (pressureTokens === base.pressureTokens && projectedTokens === base.projectedTokens) return base
    if (cachedBaseSource !== base || cachedBaseWindow !== window) {
      cachedBaseSource = base
      cachedBaseWindow = window
      cachedBaseValue = {
        ...base,
        ...pressureTokens === undefined ? {} : { pressureTokens },
        ...projectedTokens === undefined ? {} : { projectedTokens },
      }
    }
    return cachedBaseValue
  }

  return {
    getSnapshot() {
      const base = meter.getSnapshot()
      const engine = processes.getSnapshot().engine
      const used = engine?.contextUsed
      const limit = engine?.contextWindow ?? base?.contextWindow
      // A provider/engine reading above its own window is untrustworthy (typically a whole-turn sum). Fall back to
      // the bounded host estimate rather than mirroring an over-limit number into the meter.
      if (used !== undefined && Number.isSafeInteger(used) && used >= 0 && validWindow(limit) && used <= limit) {
        if (cachedEngine?.limit !== limit || cachedEngine.used !== used) {
          cachedEngine = { limit, used }
          cachedEngineValue = { contextWindow: limit, pressureTokens: used, projectedTokens: used }
        }
        return cachedEngineValue
      }
      return boundedBase(base)
    },
    subscribe(change) {
      const offMeter = meter.subscribe(change)
      const offProcess = processes.subscribe(change)
      return () => { offMeter(); offProcess() }
    },
  }
}

/** 仅为当前会话提供实时读数，界面和明细仍由 DSH 绘制。 */
export function registerContextReadings(ctx: Context): void {
  ctx.inject(['uiSession'], child => {
    const attached = new Map<object, () => void>()
    child.uiSession.provide({
      resolve(binding) {
        const store = binding.session.projections
        if (attached.has(store) || !Object.isExtensible(store)) return {}
        const previous = Object.getOwnPropertyDescriptor(store, 'faceOf')
        const original = store.faceOf
        const face = contextReadings(original.call(store, 'contextPressure') as ObservableSnapshot<Pressure | undefined>,
          observeProcesses(ctx, binding.sessionId))
        const stats = harnessStatsReadings(key => original.call(store, key) as ObservableSnapshot<unknown>)
        const faceOf = (key: string) => key === 'contextPressure' ? face
          : key === 'sessionStats' ? stats.sessionStats
            : key === 'tokenUsage' ? stats.tokenUsage
              : original.call(store, key)
        Object.defineProperty(store, 'faceOf', { value: faceOf, configurable: true, writable: true })
        const release = () => {
          attached.delete(store)
          if (store.faceOf !== faceOf) return
          if (previous) Object.defineProperty(store, 'faceOf', previous)
          else Reflect.deleteProperty(store, 'faceOf')
        }
        attached.set(store, release)
        binding.ctx.effect(() => release, 'harness: context')
        return {}
      },
    })
    child.effect(() => () => { for (const release of attached.values()) release() })
  })
}
