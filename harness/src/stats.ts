/**
 * External-engine statistics: harness-owned records for each internal model
 * request, folded into a Session projection. One host DSH step wraps a whole
 * engine turn, so the host's own sessionStats/tokenUsage cannot see these calls.
 * @module
 */
import { z } from 'zod'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection'
import { readHostRecord } from './host.ts'

/** One settled internal model request. */
export const HARNESS_STEP_RECORD = 'plugin:harness/step'

/** One external-engine turn. Already written before this projection existed; new rows carry the extra fields. */
export const HARNESS_TURN_RECORD = 'plugin:harness/turn'

/** Disjoint prompt-side buckets plus output for one request or a whole turn. */
export interface HarnessTokenUsage {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
}

/** Counts and wall times for the internal model requests of one turn. */
export interface HarnessTurnStats extends HarnessTokenUsage {
  readonly steps: number
  readonly llmMs: number
  readonly ttftMs: number
  readonly ttftSteps: number
  readonly decodeMs: number
  readonly decodeTokens: number
  readonly usageComplete: boolean
}

/** Whole-session view of the harness records. */
export interface HarnessSessionStats extends HarnessTurnStats {
  readonly turns: number
}

/** A single internal request as appended to the Session log. */
export interface HarnessStepRecord {
  readonly turn: number
  /** DSH step within the turn; a steered turn can contain more than one. */
  readonly hostStep: number
  readonly step: number
  readonly startedAt?: number
  readonly firstTokenAt?: number
  readonly completedAt: number
  readonly usage?: HarnessTokenUsage
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** 外部引擎内部模型请求的聚合统计。不进入会话摘要。 */
    harnessStats: SessionProjectionSummaryExcluded<HarnessSessionStats> | null
  }
}

const nonNegative = z.number().int().nonnegative()
const time = z.number().finite().nonnegative()

export const harnessUsageSchema = z.object({
  uncachedInputTokens: nonNegative,
  outputTokens: nonNegative,
  cacheReadTokens: nonNegative,
  cacheWriteTokens: nonNegative,
}).strict()

export const harnessStepRecordSchema = z.object({
  turn: nonNegative,
  hostStep: nonNegative,
  step: nonNegative,
  startedAt: time.exactOptional(),
  firstTokenAt: time.exactOptional(),
  completedAt: time,
  usage: harnessUsageSchema.exactOptional(),
}).strict()

export const harnessTurnStatsSchema = harnessUsageSchema.extend({
  steps: nonNegative,
  llmMs: time,
  ttftMs: time,
  ttftSteps: nonNegative,
  decodeMs: time,
  decodeTokens: nonNegative,
  usageComplete: z.boolean(),
}).strict()

const turnEntrySchema = harnessTurnStatsSchema.extend({
  turn: nonNegative, hostStep: nonNegative, finalized: z.boolean(),
}).strict()
const stateSchema = z.object({ turns: z.record(z.string(), turnEntrySchema) }).strict()
const viewSchema = harnessTurnStatsSchema.extend({ turns: nonNegative }).strict().nullable()
const turnRecordSchema = z.object({
  turn: nonNegative, hostStep: nonNegative.exactOptional(), stats: harnessTurnStatsSchema.exactOptional(),
})

type TurnEntry = z.infer<typeof turnEntrySchema>
interface TurnStatsState { readonly turns: Readonly<Record<string, TurnEntry>> }

/** True for a non-negative safe integer. */
function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Convert the host TokenUsage shape into the disjoint buckets the stats view consumes. */
export function harnessTokenUsage(usage: TokenUsage | undefined): HarnessTokenUsage | undefined {
  if (usage === undefined) return undefined
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage
  if (!count(inputTokens) || !count(outputTokens) || !count(cacheReadTokens) || !count(cacheWriteTokens)) return undefined
  return { uncachedInputTokens: inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
}

/** Zeroed per-turn accumulator. `usageComplete` stays true until a step lacks usage. */
export function emptyTurnStats(): HarnessTurnStats {
  return {
    steps: 0, llmMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
    uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    usageComplete: true,
  }
}

/** Build a valid record from an engine-reported step, or undefined when no completion time is usable. */
export function harnessStepRecord(turn: number, hostStep: number, step: number, event: {
  readonly startedAt?: number
  readonly firstTokenAt?: number
  readonly completedAt: number
  readonly usage?: TokenUsage
}): HarnessStepRecord | undefined {
  if (!count(turn) || !count(hostStep) || !count(step) || !count(event.completedAt)) return undefined
  const startedAt = count(event.startedAt) ? event.startedAt : undefined
  const firstTokenAt = count(event.firstTokenAt) ? event.firstTokenAt : undefined
  const usage = harnessTokenUsage(event.usage)
  return {
    turn, hostStep, step, completedAt: event.completedAt,
    ...startedAt === undefined ? {} : { startedAt },
    ...firstTokenAt === undefined ? {} : { firstTokenAt },
    ...usage === undefined ? {} : { usage },
  }
}

/** Fold one settled request into a turn accumulator. */
export function applyStepRecord(stats: HarnessTurnStats, record: HarnessStepRecord): HarnessTurnStats {
  const { startedAt, firstTokenAt, completedAt, usage } = record
  const llmMs = startedAt !== undefined && completedAt >= startedAt ? completedAt - startedAt : 0
  const timedFirst = startedAt !== undefined && firstTokenAt !== undefined
    && firstTokenAt >= startedAt && firstTokenAt <= completedAt
  const decodeMs = timedFirst && usage !== undefined ? completedAt - firstTokenAt! : 0
  return {
    ...stats,
    steps: stats.steps + 1,
    llmMs: stats.llmMs + llmMs,
    ttftMs: stats.ttftMs + (timedFirst ? firstTokenAt! - startedAt! : 0),
    ttftSteps: stats.ttftSteps + (timedFirst ? 1 : 0),
    decodeMs: stats.decodeMs + decodeMs,
    decodeTokens: stats.decodeTokens + (timedFirst && usage !== undefined ? usage.outputTokens : 0),
    uncachedInputTokens: stats.uncachedInputTokens + (usage?.uncachedInputTokens ?? 0),
    outputTokens: stats.outputTokens + (usage?.outputTokens ?? 0),
    cacheReadTokens: stats.cacheReadTokens + (usage?.cacheReadTokens ?? 0),
    cacheWriteTokens: stats.cacheWriteTokens + (usage?.cacheWriteTokens ?? 0),
    usageComplete: stats.usageComplete && usage !== undefined,
  }
}

/** Apply an authoritative whole-turn usage reading over the request-by-request sum. */
export function applyTurnUsage(stats: HarnessTurnStats, usage: TokenUsage | undefined): HarnessTurnStats {
  const buckets = harnessTokenUsage(usage)
  return buckets === undefined
    ? stats
    : { ...stats, ...buckets, usageComplete: true }
}

function aggregate(state: TurnStatsState): HarnessSessionStats | null {
  const entries = Object.values(state.turns)
  if (entries.length === 0) return null
  const totals = entries.reduce((sum, entry) => ({
    steps: sum.steps + entry.steps,
    llmMs: sum.llmMs + entry.llmMs,
    ttftMs: sum.ttftMs + entry.ttftMs,
    ttftSteps: sum.ttftSteps + entry.ttftSteps,
    decodeMs: sum.decodeMs + entry.decodeMs,
    decodeTokens: sum.decodeTokens + entry.decodeTokens,
    uncachedInputTokens: sum.uncachedInputTokens + entry.uncachedInputTokens,
    outputTokens: sum.outputTokens + entry.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + entry.cacheReadTokens,
    cacheWriteTokens: sum.cacheWriteTokens + entry.cacheWriteTokens,
    usageComplete: sum.usageComplete && entry.usageComplete,
  }), emptyTurnStats())
  return { ...totals, turns: new Set(entries.map(entry => entry.turn)).size }
}

/** Whole-session projection folded from plugin records; `null` until the first external turn is recorded. */
export const turnStatsProjection = {
  key: 'harnessStats',
  stateVersion: 1,
  stateSchema,
  init: () => ({ turns: {} }),
  apply: (state, event) => {
    const record = readHostRecord(event)
    if (record?.type === HARNESS_STEP_RECORD) {
      const parsed = harnessStepRecordSchema.safeParse(record.data)
      if (!parsed.success) return state
      const step = parsed.data
      const key = `turn:${step.turn}:host:${step.hostStep}`
      const previous = state.turns[key]
      if (previous?.finalized === true) return state
      const before = previous ?? { ...emptyTurnStats(), turn: step.turn, hostStep: step.hostStep, finalized: false }
      const next: TurnEntry = { ...applyStepRecord(before, step), turn: step.turn, hostStep: step.hostStep, finalized: false }
      return { turns: { ...state.turns, [key]: next } }
    }
    if (record?.type !== HARNESS_TURN_RECORD) return state
    const parsed = turnRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const hostStep = parsed.data.hostStep ?? 0
    const key = `turn:${parsed.data.turn}:host:${hostStep}`
    const previous = state.turns[key]
    const stats = parsed.data.stats ?? (previous !== undefined
      ? { ...previous, finalized: true }
      : { ...emptyTurnStats(), steps: 0, usageComplete: false, finalized: true })
    return { turns: { ...state.turns, [key]: { ...stats, turn: parsed.data.turn, hostStep, finalized: true } } }
  },
  wire: {
    viewSchema,
    view: aggregate,
    summary: false,
  },
} satisfies ProjectionDefinition<'harnessStats', TurnStatsState>
