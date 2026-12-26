/** Pure projections and formatting shared by the process activity rows and detail components. */
import type { EngineProcessStatus, EngineTool, HarnessSubagent } from '../preferences.ts'
import type { ProcessKey, ProcessTranslate } from './process-locales.ts'

/** Non-negative finite number, or undefined for absent/invalid readings. */
export function realNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Finite epoch timestamp, or undefined. */
export function validTime(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Trimmed non-empty text, or undefined. */
export function clean(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Visual state used with the native `StateDot` primitive. */
export type ProcessDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

/** Tool categories the detail view knows how to present. */
export type ToolCategory = 'execute' | 'edit' | 'read' | 'search' | 'web' | 'generic'

/** One file change shown through the native `DiffBlock`. */
export interface ToolDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

/** Stable activity item id of the single engine process row. */
export const PROCESS_ITEM_ID = 'process'

/** Whether a live tool call is still in flight (queued or running). */
export function isActiveTool(tool: EngineTool): boolean {
  return tool.status === 'in_progress' || tool.status === 'pending'
}

/** Selected live tools: active calls first, then settled calls newest-first, capped at `limit`. */
export function selectProcessTools(tools: readonly EngineTool[] | undefined, limit = 8): EngineTool[] {
  if (tools === undefined || tools.length === 0 || limit <= 0) return []
  const indexed = tools.map((tool, index) => ({ tool, index }))
  const active = indexed
    .filter(entry => isActiveTool(entry.tool))
    .sort((left, right) => (left.tool.startedAt ?? Number.POSITIVE_INFINITY) - (right.tool.startedAt ?? Number.POSITIVE_INFINITY) || left.index - right.index)
  const settled = indexed
    .filter(entry => !isActiveTool(entry.tool))
    .sort((left, right) => (right.tool.finishedAt ?? right.tool.startedAt ?? Number.NEGATIVE_INFINITY) - (left.tool.finishedAt ?? left.tool.startedAt ?? Number.NEGATIVE_INFINITY) || right.index - left.index)
  return [...active, ...settled].slice(0, limit).map(entry => entry.tool)
}

/** The most recently started active tool, when the engine reports one. */
export function currentProcessTool(engine: EngineProcessStatus): EngineTool | undefined {
  let current: EngineTool | undefined
  let currentAt = Number.NEGATIVE_INFINITY
  for (const tool of engine.tools ?? []) {
    if (!isActiveTool(tool)) continue
    const startedAt = validTime(tool.startedAt) ?? Number.NEGATIVE_INFINITY
    if (current === undefined || startedAt >= currentAt) {
      current = tool
      currentAt = startedAt
    }
  }
  return current
}

/** Human title of a tool call, degrading through its real fields only. */
export function toolTitle(tool: EngineTool): string {
  return clean(tool.title) ?? clean(tool.summary) ?? clean(tool.name) ?? clean(tool.kind) ?? tool.id
}

/** Command text for an execute call: the host-derived summary when present, else the title. */
export function toolCommand(tool: EngineTool): string {
  return clean(tool.summary) ?? clean(tool.title) ?? tool.id
}

/** Elapsed or settled duration of one tool call in milliseconds. */
export function toolDurationMs(tool: EngineTool, now: number = Date.now()): number | undefined {
  const startedAt = validTime(tool.startedAt)
  const finishedAt = validTime(tool.finishedAt)
  if (tool.status === 'in_progress' && startedAt !== undefined) return Math.max(0, now - startedAt)
  if (startedAt !== undefined && finishedAt !== undefined) return Math.max(0, finishedAt - startedAt)
  return undefined
}

/** Compact duration in at most two adjacent units (`850ms`, `3.2s`, `1m 5s`, `1h 2m`, `1d 3h`). */
export function formatDuration(ms: number): string {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  if (value < 1_000) return `${Math.round(value)}ms`
  const trimmed = (input: number): string => String(Math.round(input * 10) / 10)
  if (value < 60_000) return `${trimmed(value / 1_000)}s`
  const totalSeconds = Math.floor(value / 1_000)
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m ${seconds}s`
}

/** Compact token count matching the native panel formatting (`517`, `12.2K`, `1.2M`). */
export function formatTokensCompact(tokens: number): string {
  const value = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0))
  const scaled = (next: number): string => next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10)
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`
  return `${scaled(value / 1_000_000)}M`
}

/** Compact context size (`999`, `1.5K`, `200K`, `1.2M`). */
export function formatContextValue(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0'
  const trim = (input: number): string => String(Math.round(input * 10) / 10)
  if (value >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (value >= 1_000) return `${trim(value / 1_000)}K`
  return String(Math.round(value))
}

/** Engine display name, falling back to the engine id. */
export function processEngineLabel(engine: EngineProcessStatus): string {
  return clean(engine.engineName) ?? clean(engine.engine) ?? engine.engine
}

/** Context usage text (`12K / 200K`, or `12K` without a window), only when a real used count exists. */
export function formatContext(engine: EngineProcessStatus): string | undefined {
  const used = realNumber(engine.contextUsed)
  if (used === undefined) return undefined
  const window = realNumber(engine.contextWindow)
  if (window !== undefined && window > 0) return `${formatContextValue(used)} / ${formatContextValue(window)}`
  return formatContextValue(used)
}

/** Non-empty plan steps reported by the engine. */
export function planSteps(engine: EngineProcessStatus): string[] {
  return (engine.plan ?? []).map(step => clean(step)).filter((step): step is string => step !== undefined)
}

/** Model label, including the provider when both are reported. */
export function processModelLabel(engine: EngineProcessStatus): string | undefined {
  const model = clean(engine.model)
  if (model === undefined) return undefined
  const provider = clean(engine.provider)
  return provider === undefined ? model : `${provider}/${model}`
}

/** Whether the process activity item counts as running. */
export function isProcessActive(engine: EngineProcessStatus): boolean {
  return engine.busy || engine.children > 0
}

/** Dot state of the process row/detail header. */
export function processDotState(engine: EngineProcessStatus): ProcessDotState {
  return isProcessActive(engine) ? 'ongoing' : 'idle'
}

/** Total duration shown in the expanded process header: settled turn time, or elapsed turn time while busy. */
export function processElapsedMs(engine: EngineProcessStatus, now: number = Date.now()): number | undefined {
  if (!engine.busy) return realNumber(engine.turnDurationMs)
  const startedAt = validTime(engine.startedAt)
  return startedAt === undefined ? undefined : Math.max(0, now - startedAt)
}

/** Localized one-line process state for hover cards and the drawer header. */
export function processStatusText(engine: EngineProcessStatus, t: ProcessTranslate): string {
  if (engine.busy) {
    const tool = currentProcessTool(engine)
    if (tool !== undefined) return t('process.status.runningTool', { tool: toolTitle(tool) })
    return t('process.status.modelWorking')
  }
  if (engine.children > 0) return t('process.status.childrenRunning')
  const duration = realNumber(engine.turnDurationMs)
  if (duration !== undefined) return t('process.status.lastRun', { duration: formatDuration(duration) })
  return t('process.status.ready')
}

/** Hover description lines for a process: only real fields are listed, followed by plan steps. */
export function processDescription(engine: EngineProcessStatus, t: ProcessTranslate): string[] {
  const lines: string[] = []
  const name = processEngineLabel(engine)
  if (name !== '') lines.push(t('process.field.engine', { value: name }))
  const model = processModelLabel(engine)
  if (model !== undefined) lines.push(t('process.field.model', { value: model }))
  const mode = clean(engine.mode)
  if (mode !== undefined) lines.push(t('process.field.mode', { value: mode }))
  if (engine.children > 0) lines.push(t('process.field.children', { value: engine.children }))
  const context = formatContext(engine)
  if (context !== undefined) lines.push(t('process.field.context', { value: context }))
  lines.push(...planSteps(engine))
  return lines
}

/** Short display name of a subagent, preferring its real name and role. */
export function agentTitle(agent: HarnessSubagent): string {
  return clean(agent.name) ?? clean(agent.role) ?? agent.id
}

/**
 * Child session id a subagent resolves to: the bridged `sessionId` field when
 * the host reports one, else the agent id itself. Only ids that also appear in
 * the host session list are navigable; engine-internal ids stay expand-only.
 */
export function childSessionIdOf(agent: HarnessSubagent): string {
  const bridged = (agent as HarnessSubagent & { readonly sessionId?: unknown }).sessionId
  return typeof bridged === 'string' && bridged !== '' ? bridged : agent.id
}

/** Localized subagent status label. */
export function agentStatusLabel(agent: HarnessSubagent, t: ProcessTranslate): string {
  return t(AGENT_STATUS_KEY[agent.status])
}

const AGENT_STATUS_KEY = {
  starting: 'process.agent.starting',
  running: 'process.agent.running',
  waiting: 'process.agent.waiting',
  completed: 'process.agent.completed',
  failed: 'process.agent.failed',
  stopped: 'process.agent.stopped',
} as const satisfies Record<HarnessSubagent['status'], ProcessKey>

/** Whether a subagent reached a settled status. */
export function isSettledAgent(agent: HarnessSubagent): boolean {
  return agent.status === 'completed' || agent.status === 'failed' || agent.status === 'stopped'
}

/** Settled duration of a subagent: adapter duration first, then finishedAt - startedAt. Running agents report none. */
export function agentDurationMs(agent: HarnessSubagent): number | undefined {
  if (!isSettledAgent(agent)) return undefined
  const reported = realNumber(agent.durationMs)
  if (reported !== undefined) return reported
  const startedAt = validTime(agent.startedAt)
  const finishedAt = validTime(agent.finishedAt)
  if (startedAt === undefined || finishedAt === undefined) return undefined
  return Math.max(0, finishedAt - startedAt)
}

/** Real token count reported for a subagent. */
export function agentTokens(agent: HarnessSubagent): number | undefined {
  return realNumber(agent.tokens)
}

/** Usage facts for a subagent: only real tokens/duration, duration only once settled. */
export function agentUsage(agent: HarnessSubagent): { readonly tokens?: number; readonly durationMs?: number } | undefined {
  const tokens = agentTokens(agent)
  const durationMs = agentDurationMs(agent)
  if (tokens === undefined && durationMs === undefined) return undefined
  return {
    ...tokens === undefined ? {} : { tokens },
    ...durationMs === undefined ? {} : { durationMs },
  }
}

/** Hover status line for a subagent: localized state plus real role/background qualifiers. */
export function agentStatusText(agent: HarnessSubagent, t: ProcessTranslate): string {
  const parts = [agentStatusLabel(agent, t)]
  const role = clean(agent.role)
  if (role !== undefined) parts.push(role)
  if (agent.background === true) parts.push(t('process.background'))
  return parts.join(' · ')
}

/** Hover description lines for a subagent: only real engine/agent metadata. */
export function agentDescription(engine: EngineProcessStatus, agent: HarnessSubagent, t: ProcessTranslate): string[] {
  const lines: string[] = []
  const name = processEngineLabel(engine)
  if (name !== '') lines.push(t('process.field.engine', { value: name }))
  const role = clean(agent.role)
  if (role !== undefined) lines.push(t('process.field.role', { value: role }))
  const model = clean(agent.model)
  if (model !== undefined) lines.push(t('process.field.model', { value: model }))
  const activity = clean(agent.lastActivity)
  if (activity !== undefined) lines.push(t('process.field.activity', { value: activity }))
  const parentId = clean(agent.parentId)
  if (parentId !== undefined) lines.push(t('process.field.source', { value: parentId }))
  if (agent.background === true) lines.push(t('process.background'))
  return lines
}

/** Dot state for a subagent's lifecycle status. */
export function agentDotState(status: HarnessSubagent['status']): ProcessDotState {
  switch (status) {
    case 'starting':
    case 'running': return 'ongoing'
    case 'waiting': return 'warning'
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'stopped': return 'idle'
  }
}

/** Localized label for one live tool status. */
export function toolStatusLabel(status: EngineTool['status'], t: ProcessTranslate): string {
  return t(TOOL_STATUS_KEY[status])
}

const TOOL_STATUS_KEY = {
  pending: 'process.tool.pending',
  in_progress: 'process.tool.inProgress',
  completed: 'process.tool.completed',
  failed: 'process.tool.failed',
} as const satisfies Record<EngineTool['status'], ProcessKey>

/** Dot state for a live tool status. */
export function toolDotState(status: EngineTool['status']): ProcessDotState {
  switch (status) {
    case 'pending': return 'idle'
    case 'in_progress': return 'ongoing'
    case 'completed': return 'done'
    case 'failed': return 'error'
  }
}

const TOOL_CATEGORY_ALIASES: Readonly<Record<Exclude<ToolCategory, 'generic'>, readonly string[]>> = {
  execute: ['execute', 'bash', 'shell', 'command', 'cmd', 'terminal', 'run', 'exec'],
  edit: ['edit', 'write', 'patch', 'apply_patch', 'file_change', 'filechange', 'multiedit', 'notebookedit'],
  read: ['read', 'read_file', 'readfile', 'fileread', 'view'],
  search: ['search', 'grep', 'glob', 'find', 'rg'],
  web: ['web', 'web_search', 'websearch', 'web_fetch', 'webfetch', 'fetch', 'browse'],
}

/** Classify a live tool by its engine tool name first, then kind, degrading to `generic`. */
export function toolCategory(tool: EngineTool): ToolCategory {
  const candidates = [clean(tool.name)?.toLowerCase(), clean(tool.kind)?.toLowerCase()]
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    for (const category of ['execute', 'edit', 'read', 'search', 'web'] as const) {
      if (TOOL_CATEGORY_ALIASES[category].includes(candidate)) return category
    }
  }
  return 'generic'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

/**
 * Diffs carried by a live tool: declared bounded diffs first, then an optional input with path plus old/new text.
 * Missing or malformed data yields an empty list; the drawer never invents a change.
 */
export function extractToolDiffs(tool: EngineTool): ToolDiff[] {
  const extras = tool as EngineTool & { readonly input?: unknown }
  if (Array.isArray(tool.diffs)) {
    const diffs: ToolDiff[] = []
    for (const entry of tool.diffs as readonly unknown[]) {
      if (!isRecord(entry)) continue
      const path = typeof entry.path === 'string' ? entry.path : undefined
      const newText = typeof entry.newText === 'string' ? entry.newText : undefined
      if (path === undefined || newText === undefined) continue
      const oldText = typeof entry.oldText === 'string' ? entry.oldText : null
      diffs.push({ path, oldText, newText })
    }
    if (diffs.length > 0) return diffs
  }
  if (isRecord(extras.input)) {
    const input = extras.input
    const path = stringField(input, ['path', 'filePath', 'file_path', 'file'])
    const newText = stringField(input, ['newText', 'new_string', 'newString', 'new_text', 'content', 'after'])
    if (path !== undefined && newText !== undefined) {
      const old = input.oldText ?? input.old_string ?? input.oldString ?? input.old_text ?? input.before
      return [{ path, oldText: typeof old === 'string' ? old : null, newText }]
    }
  }
  return []
}
