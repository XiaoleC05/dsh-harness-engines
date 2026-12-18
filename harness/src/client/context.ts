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
  let cached: Pressure | undefined
  return {
    getSnapshot() {
      const base = meter.getSnapshot()
      const engine = processes.getSnapshot().engine
      const used = engine?.contextUsed
      const limit = engine?.contextWindow ?? base?.contextWindow
      if (used === undefined || !Number.isSafeInteger(used) || used < 0 || !limit || !Number.isSafeInteger(limit) || limit < 1) return base
      if (cached?.contextWindow !== limit || cached.projectedTokens !== used) {
        cached = { contextWindow: limit, pressureTokens: used, projectedTokens: used }
      }
      return cached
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
