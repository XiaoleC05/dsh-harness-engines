/** External-engine statistics faces. Host docks read sessionStats/tokenUsage;
 * for external sessions these views combine the harness projection with the
 * host's own readings without changing the host projections or UI. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

/** Harness projection view, mirrored structurally to keep this package host-version tolerant. */
export interface HarnessStatsView {
  readonly turns: number
  readonly steps: number
  readonly llmMs: number
  readonly ttftMs: number
  readonly ttftSteps: number
  readonly decodeMs: number
  readonly decodeTokens: number
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly usageComplete: boolean
}

/** The fields the native StatsPills activity view reads. */
export interface SessionStatsView {
  readonly turns: number
  readonly steps: number
  readonly llmMs: number
  readonly toolMs: number
  readonly ttftMs: number
  readonly ttftSteps: number
  readonly decodeMs: number
  readonly decodeTokens: number
}

/** The fields the native StatsPills usage view reads. */
export interface TokenUsageView {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

function sameSessionStats(a: SessionStatsView | undefined, b: SessionStatsView | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.turns === b.turns && a.steps === b.steps && a.llmMs === b.llmMs && a.toolMs === b.toolMs
    && a.ttftMs === b.ttftMs && a.ttftSteps === b.ttftSteps && a.decodeMs === b.decodeMs && a.decodeTokens === b.decodeTokens
}

function sameTokenUsage(a: TokenUsageView | undefined, b: TokenUsageView | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.uncachedInputTokens === b.uncachedInputTokens && a.outputTokens === b.outputTokens
    && a.cacheReadTokens === b.cacheReadTokens && a.cacheWriteTokens === b.cacheWriteTokens
}

/** Use harness turn/step/timing data for an external session; otherwise keep the host reading untouched. */
export function effectiveSessionStats(
  harness: HarnessStatsView | null | undefined,
  native: SessionStatsView | undefined,
): SessionStatsView | undefined {
  if (!harness || harness.steps <= 0) return native
  return {
    turns: harness.turns,
    steps: harness.steps,
    llmMs: harness.llmMs,
    toolMs: native?.toolMs ?? 0,
    ttftMs: harness.ttftMs,
    ttftSteps: harness.ttftSteps,
    decodeMs: harness.decodeMs,
    decodeTokens: harness.decodeTokens,
  }
}

/** Use harness billing buckets once it has usage evidence; otherwise keep the host reading. */
export function effectiveTokenUsage(
  harness: HarnessStatsView | null | undefined,
  native: TokenUsageView | undefined,
): TokenUsageView | undefined {
  if (!harness || harness.steps <= 0) return native
  const observed = harness.uncachedInputTokens + harness.outputTokens + harness.cacheReadTokens + harness.cacheWriteTokens
  if (observed === 0 && !harness.usageComplete) return native
  return {
    uncachedInputTokens: harness.uncachedInputTokens,
    outputTokens: harness.outputTokens,
    cacheReadTokens: harness.cacheReadTokens,
    cacheWriteTokens: harness.cacheWriteTokens,
  }
}

function combined<O>(
  sources: readonly ObservableSnapshot<unknown>[],
  read: () => O,
  same: (left: O, right: O) => boolean,
): ObservableSnapshot<O> {
  let ready = false
  let snapshot: O
  return {
    getSnapshot() {
      const next = read()
      if (!ready || !same(snapshot, next)) { snapshot = next; ready = true }
      return snapshot
    },
    subscribe(listener) {
      const offs = sources.map(source => source.subscribe(listener))
      return () => { for (const off of offs) off() }
    },
  }
}

/**
 * Build the two effective projection faces for one Session store.
 * `read` must be the store's original faceOf. The wrappers stay reference-stable
 * and notify only when the effective readout changes.
 */
export function harnessStatsReadings(
  read: (key: string) => ObservableSnapshot<unknown> | undefined,
): { readonly sessionStats: ObservableSnapshot<SessionStatsView | undefined>; readonly tokenUsage: ObservableSnapshot<TokenUsageView | undefined> } {
  const absent: ObservableSnapshot<undefined> = { getSnapshot: () => undefined, subscribe: () => () => {} }
  const harness = (read('harnessStats') ?? absent) as ObservableSnapshot<HarnessStatsView | null | undefined>
  const nativeStats = (read('sessionStats') ?? absent) as ObservableSnapshot<SessionStatsView | undefined>
  const nativeUsage = (read('tokenUsage') ?? absent) as ObservableSnapshot<TokenUsageView | undefined>
  return {
    sessionStats: combined([harness, nativeStats],
      () => effectiveSessionStats(harness.getSnapshot(), nativeStats.getSnapshot()), sameSessionStats),
    tokenUsage: combined([harness, nativeUsage],
      () => effectiveTokenUsage(harness.getSnapshot(), nativeUsage.getSnapshot()), sameTokenUsage),
  }
}
