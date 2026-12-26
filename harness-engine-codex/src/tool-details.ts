/** Structured facts from Codex app-server tool items. Never includes prompts, reasoning, or agent replies. */
import { randomUUID } from 'node:crypto'
import type {
  HarnessEngineToolDetail,
  HarnessEngineToolDiff,
  HarnessEngineToolLocation,
  HarnessEngineToolStatus,
} from 'dsh-harness'

type JsonRecord = Record<string, unknown>

/** One Codex tool item mapped to the harness tool event shape. */
export interface CodexToolDescription {
  readonly title: string
  readonly toolKind: string
  readonly status: HarnessEngineToolStatus
  readonly detail: HarnessEngineToolDetail
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clipped(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

function errorText(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  const record = asRecord(value)
  if (!record) return undefined
  for (const key of ['message', 'error', 'detail']) {
    const text = nonEmpty(record[key])?.trim()
    if (text) return text
  }
  return undefined
}

function mergeInput(previous: unknown, additions: JsonRecord): JsonRecord | undefined {
  const input: JsonRecord = { ...asRecord(previous) }
  for (const [key, value] of Object.entries(additions)) {
    if (value !== undefined) input[key] = value
  }
  return Object.keys(input).length > 0 ? input : undefined
}

const OMIT_BINARY = (length: number): string => `[内嵌二进制数据已省略 ${length} 字符]`
const DATA_URL_HEADER = /^data:(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)?(?:;[a-z0-9!#$&^_.+-]+(?:=[a-z0-9!#$&^_.+-]+)?)*,/iu
const DATA_URL_MARKER = /data:/giu
const SANITIZE_DEPTH = 20
const SANITIZE_ITEMS = 500
const SANITIZE_NODES = 4000
const SANITIZE_STRING = 32_000
const SANITIZE_CHARS = 96_000

function isDataUrlPayloadChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || code === 43 || code === 47 || code === 61 || code === 37 || code === 95 || code === 46
    || code === 126 || code === 58 || code === 64 || code === 33 || code === 36 || code === 38
    || code === 42 || code === 59 || code === 45
}

/** Replace embedded data URLs with a length-only placeholder, keeping surrounding text and ordinary https links. */
export function redactDataUrls(value: string): string {
  if (/^data:/iu.test(value.trimStart())) {
    if (DATA_URL_HEADER.test(value.trimStart().slice(0, 512))) return OMIT_BINARY(value.length)
  }
  let output = ''
  let last = 0
  DATA_URL_MARKER.lastIndex = 0
  for (let match = DATA_URL_MARKER.exec(value); match !== null; match = DATA_URL_MARKER.exec(value)) {
    const found = match.index
    if (found > 0 && /[A-Za-z0-9_-]/u.test(value[found - 1]!)) continue
    const header = DATA_URL_HEADER.exec(value.slice(found, found + 512))
    if (header === null) continue
    const payloadStart = found + header[0].length
    let end = payloadStart
    while (end < value.length && isDataUrlPayloadChar(value.charCodeAt(end))) end += 1
    if (end === payloadStart) continue
    output += value.slice(last, found) + OMIT_BINARY(end - found)
    last = end
    DATA_URL_MARKER.lastIndex = end
  }
  return last === 0 ? value : output + value.slice(last)
}

interface SanitizeState {
  readonly seen: WeakSet<object>
  chars: number
  nodes: number
}

function sanitizeString(value: string, state: SanitizeState): string {
  let text = redactDataUrls(value)
  if (text.length > SANITIZE_STRING) text = `${text.slice(0, SANITIZE_STRING)}…[已截断，共 ${value.length} 字符]`
  const remaining = Math.max(0, SANITIZE_CHARS - state.chars)
  if (text.length > remaining) {
    text = remaining > 60 ? `${text.slice(0, remaining - 30)}…[内容过大已截断，共 ${value.length} 字符]` : '[内容过大已截断]'
  }
  state.chars += text.length
  return text
}

function sanitizeValue(value: unknown, depth: number, state: SanitizeState, insideResource: boolean): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint') return value.toString().slice(0, 100)
  if (typeof value === 'string') return sanitizeString(value, state)
  if (typeof value !== 'object' || value === undefined) return undefined
  if (depth >= SANITIZE_DEPTH) return '[嵌套过深已省略]'
  if (state.seen.has(value)) return '[循环引用已省略]'
  if (state.nodes >= SANITIZE_NODES) return '[内容过大已省略]'
  state.nodes += 1
  state.seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      const limit = Math.min(value.length, SANITIZE_ITEMS)
      for (let index = 0; index < limit; index += 1) {
        if (state.nodes >= SANITIZE_NODES) { out.push('[内容过大已省略]'); break }
        const cleaned = sanitizeValue(value[index], depth + 1, state, false)
        out.push(cleaned === undefined ? null : cleaned)
      }
      if (value.length > limit) out.push(`…[其余 ${value.length - limit} 项已省略]`)
      return out
    }
    const source = value as JsonRecord
    const out: JsonRecord = {}
    const keys = Object.keys(source)
    const type = source.type
    const resource = insideResource || type === 'resource'
    const binaryBlock = type === 'image' || type === 'audio' || type === 'inputImage' || type === 'inputAudio'
    for (const key of keys.slice(0, SANITIZE_ITEMS)) {
      if (state.nodes >= SANITIZE_NODES) { out['…'] = '[内容过大已省略]'; break }
      let raw: unknown
      try { raw = source[key] } catch { out[key] = '[无法读取]'; continue }
      if (raw === undefined || typeof raw === 'function' || typeof raw === 'symbol') continue
      let cleaned: unknown
      if (typeof raw === 'string' && ((binaryBlock && (key === 'data' || key === 'blob')) || (resource && key === 'blob'))) {
        cleaned = OMIT_BINARY(raw.length)
      } else {
        cleaned = sanitizeValue(raw, depth + 1, state, key === 'resource' && type === 'resource')
      }
      if (cleaned === undefined) continue
      Object.defineProperty(out, key, { value: cleaned, enumerable: true, writable: true, configurable: true })
    }
    if (keys.length > SANITIZE_ITEMS) out['…'] = `[其余 ${keys.length - SANITIZE_ITEMS} 项已省略]`
    return out
  } finally {
    state.seen.delete(value)
  }
}

/** Copy JSON-like data with binary payloads redacted and size/depth/cycle bounds applied. */
export function sanitizeStructured(value: unknown): unknown {
  return sanitizeValue(value, 0, { seen: new WeakSet(), chars: 0, nodes: 0 }, false)
}

/** Keep the adapter's original status semantics; only dynamic tool calls add an explicit failure flag. */
function toolStatus(item: JsonRecord, finished: boolean): HarnessEngineToolStatus {
  if (!finished) return 'in_progress'
  if (item.status === 'failed' || item.status === 'declined') return 'failed'
  if (item.type === 'dynamicToolCall' && item.success === false) return 'failed'
  return 'completed'
}

function failureMessage(item: JsonRecord, output: string | undefined, fallback: string): string {
  return clipped(
    errorText(item.error)
      ?? (item.status === 'declined' ? fallback.replace(/失败$/u, '被拒绝') : undefined)
      ?? (typeof output === 'string' && output.trim() ? output.trim() : undefined)
      ?? fallback,
    500,
  )
}

function commandDetail(item: JsonRecord, finished: boolean, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const additions: JsonRecord = {}
  if (typeof item.command === 'string') additions.command = item.command
  if (typeof item.cwd === 'string') additions.cwd = item.cwd
  const input = mergeInput(previous?.input, additions)
  const output = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : previous?.output
  const exitCode = finiteNumber(item.exitCode) ?? previous?.exitCode
  const error = toolStatus(item, finished) === 'failed' ? failureMessage(item, output, '命令执行失败') : undefined
  return {
    name: 'commandExecution',
    ...input === undefined ? {} : { input },
    ...output === undefined ? {} : { output },
    ...exitCode === undefined ? {} : { exitCode },
    ...error === undefined ? {} : { error },
  }
}

/** Rebuild the old and new sides of one unified diff. Headers are ignored; hunk bodies carry the content. */
export function parseUnifiedDiff(diff: string): { readonly oldLines: readonly string[], readonly newLines: readonly string[] } | undefined {
  const lines = diff.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  const oldLines: string[] = []
  const newLines: string[] = []
  let inHunk = false
  for (const raw of lines) {
    if (raw.startsWith('@@')) {
      inHunk = true
      continue
    }
    if (!inHunk) {
      if (raw === '' || raw.startsWith('+++ ') || raw.startsWith('--- ') || raw.startsWith('diff ')
        || raw.startsWith('index ') || raw.startsWith('new file') || raw.startsWith('deleted file')
        || raw.startsWith('similarity ') || raw.startsWith('rename ') || raw.startsWith('old mode')
        || raw.startsWith('new mode')) continue
      if (!raw.startsWith('+') && !raw.startsWith('-') && !raw.startsWith(' ')) continue
      inHunk = true
    }
    if (raw.startsWith('diff ') || raw.startsWith('index ') || raw.startsWith('new file mode') || raw.startsWith('deleted file mode')) {
      inHunk = false
      continue
    }
    if (raw.startsWith('\\')) continue
    if (raw === '') {
      oldLines.push('')
      newLines.push('')
      continue
    }
    if (raw.startsWith('+')) {
      newLines.push(raw.slice(1))
      continue
    }
    if (raw.startsWith('-')) {
      oldLines.push(raw.slice(1))
      continue
    }
    if (raw.startsWith(' ')) {
      const line = raw.slice(1)
      oldLines.push(line)
      newLines.push(line)
      continue
    }
    inHunk = false
  }
  return oldLines.length > 0 || newLines.length > 0 ? { oldLines, newLines } : undefined
}

function changeKind(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value
  return nonEmpty(asRecord(value)?.type) ?? 'update'
}

interface ChangeInfo {
  readonly path: string
  readonly kind: string
  readonly movePath?: string | undefined
  readonly diff?: string | undefined
}

function fileChangeDetail(item: JsonRecord, finished: boolean, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const changes: ChangeInfo[] = []
  if (Array.isArray(item.changes)) {
    for (const entry of item.changes) {
      const change = asRecord(entry)
      const path = nonEmpty(change?.path)
      if (!change || path === undefined) continue
      const kindRecord = asRecord(change.kind)
      // Codex nests the rename target under kind; keep accepting top-level spellings from older fixtures.
      const movePath = nonEmpty(change.move_path) ?? nonEmpty(change.movePath)
        ?? nonEmpty(kindRecord?.move_path) ?? nonEmpty(kindRecord?.movePath)
      const diff = typeof change.diff === 'string' && change.diff.length > 0 ? change.diff : undefined
      changes.push({ path, kind: changeKind(change.kind), ...movePath === undefined ? {} : { movePath }, ...diff === undefined ? {} : { diff } })
    }
  }
  const status = toolStatus(item, finished)
  const error = status === 'failed' ? failureMessage(item, undefined, '文件修改失败') : undefined
  if (changes.length === 0) {
    if (previous !== undefined) return error === undefined ? previous : { ...previous, error }
    return { name: 'fileChange', ...error === undefined ? {} : { error } }
  }
  const diffs: HarnessEngineToolDiff[] = []
  for (const change of changes) {
    if (change.diff === undefined) continue
    const parsed = parseUnifiedDiff(change.diff)
    if (parsed === undefined) continue
    if (change.kind === 'add') {
      if (parsed.newLines.length > 0) diffs.push({ path: change.path, oldText: null, newText: parsed.newLines.join('\n') })
      continue
    }
    if (change.kind === 'delete') {
      if (parsed.oldLines.length > 0) diffs.push({ path: change.path, oldText: parsed.oldLines.join('\n'), newText: '' })
      continue
    }
    if (parsed.oldLines.length === 0 && parsed.newLines.length === 0) continue
    diffs.push({ path: change.path, oldText: parsed.oldLines.join('\n'), newText: parsed.newLines.join('\n') })
  }
  const summary = changes.map(change => ({
    path: change.path,
    kind: change.kind,
    ...change.movePath === undefined ? {} : { movePath: change.movePath },
  }))
  const rawChanges = changes.map(change => ({
    path: change.path,
    kind: change.kind,
    ...change.movePath === undefined ? {} : { movePath: change.movePath },
    ...change.diff === undefined ? {} : { diff: change.diff },
  }))
  const locations: HarnessEngineToolLocation[] = changes.map(change => ({ path: change.path }))
  return {
    name: 'fileChange',
    input: { changes: summary },
    rawOutput: { changes: rawChanges },
    ...diffs.length > 0 ? { diffs } : {},
    locations,
    ...error === undefined ? {} : { error },
  }
}

function mcpResultText(result: unknown): string | undefined {
  if (typeof result === 'string') return result
  try {
    const text = JSON.stringify(result, null, 2)
    return typeof text === 'string' ? text : undefined
  } catch {
    return String(result)
  }
}

function mcpDetail(item: JsonRecord, finished: boolean, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const server = nonEmpty(item.server)
  const tool = nonEmpty(item.tool)
  const name = [server, tool].filter((part): part is string => part !== undefined).join('.') || 'MCP'
  const additions: JsonRecord = {}
  if (typeof item.server === 'string') additions.server = item.server
  if (typeof item.tool === 'string') additions.tool = item.tool
  if (item.arguments !== undefined) additions.arguments = sanitizeStructured(item.arguments)
  const input = mergeInput(previous?.input, additions)
  const prevRaw = asRecord(previous?.rawOutput) ?? {}
  const raw: JsonRecord = { ...prevRaw }
  const hasResult = item.result !== undefined && item.result !== null
  const result = hasResult ? sanitizeStructured(item.result) : undefined
  if (hasResult) raw.result = result
  const sanitizedError = item.error !== undefined && item.error !== null ? sanitizeStructured(item.error) : undefined
  if (sanitizedError !== undefined) raw.error = sanitizedError
  const durationMs = finiteNumber(item.durationMs)
  if (durationMs !== undefined) raw.durationMs = durationMs
  if (typeof item.status === 'string') raw.status = item.status
  const rawOutput = Object.keys(raw).length > 0 ? raw : undefined
  const resultText = hasResult ? mcpResultText(result) : undefined
  const errorMessage = errorText(sanitizedError)
  const output = resultText ?? (errorMessage === undefined ? previous?.output : errorMessage)
  const boundedOutput = output === undefined ? undefined : clipped(output, 32_000)
  const status = toolStatus(item, finished)
  const error = status === 'failed'
    ? clipped(errorMessage ?? (typeof boundedOutput === 'string' && boundedOutput.trim() ? boundedOutput.trim() : item.status === 'declined' ? 'MCP 工具调用被拒绝' : 'MCP 工具调用失败'), 500)
    : undefined
  return {
    name,
    ...input === undefined ? {} : { input },
    ...boundedOutput === undefined ? {} : { output: boundedOutput },
    ...rawOutput === undefined ? {} : { rawOutput },
    ...error === undefined ? {} : { error },
  }
}

function webSearchDetail(item: JsonRecord, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const action = asRecord(item.action)
  const query = nonEmpty(item.query) ?? nonEmpty(action?.query)
  const additions: JsonRecord = {}
  if (typeof item.query === 'string') additions.query = item.query
  if (item.action !== undefined) additions.action = item.action
  if (action !== undefined) {
    if (Array.isArray(action.queries)) additions.queries = action.queries
    if (typeof action.url === 'string') additions.url = action.url
    if (typeof action.pattern === 'string') additions.pattern = action.pattern
  }
  const input = mergeInput(previous?.input, additions)
  const description = query ?? nonEmpty(action?.url) ?? nonEmpty(action?.pattern)
  return {
    name: 'webSearch',
    ...input === undefined ? {} : { input },
    ...description === undefined ? {} : { description: clipped(description, 200) },
  }
}

function imageViewDetail(item: JsonRecord, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const path = typeof item.path === 'string' ? item.path : undefined
  const input = mergeInput(previous?.input, path === undefined ? {} : { path })
  const locations: readonly HarnessEngineToolLocation[] | undefined = path ? [{ path }] : previous?.locations
  return {
    name: 'imageView',
    ...input === undefined ? {} : { input },
    ...locations === undefined ? {} : { locations },
  }
}

function dynamicDetail(item: JsonRecord, finished: boolean, previous?: HarnessEngineToolDetail): HarnessEngineToolDetail {
  const tool = nonEmpty(item.tool)
  const additions: JsonRecord = {}
  if (typeof item.tool === 'string') additions.tool = item.tool
  if (item.arguments !== undefined) additions.arguments = sanitizeStructured(item.arguments)
  const input = mergeInput(previous?.input, additions)
  let output = previous?.output
  if (Array.isArray(item.contentItems)) {
    const texts: string[] = []
    for (const entry of item.contentItems) {
      const block = asRecord(entry)
      if (!block) continue
      if (block.type === 'inputText' && typeof block.text === 'string') texts.push(redactDataUrls(block.text))
      else if (block.type === 'inputImage') texts.push('[image]')
      else if (block.type === 'inputAudio') texts.push('[audio]')
    }
    output = clipped(texts.join('\n'), 32_000)
  }
  const prevRaw = asRecord(previous?.rawOutput) ?? {}
  const raw: JsonRecord = { ...prevRaw }
  if (item.contentItems !== undefined && item.contentItems !== null) raw.contentItems = sanitizeStructured(item.contentItems)
  if (typeof item.success === 'boolean') raw.success = item.success
  const durationMs = finiteNumber(item.durationMs)
  if (durationMs !== undefined) raw.durationMs = durationMs
  if (typeof item.status === 'string') raw.status = item.status
  const rawOutput = Object.keys(raw).length > 0 ? raw : undefined
  const sanitizedError = item.error !== undefined && item.error !== null ? sanitizeStructured(item.error) : undefined
  const status = toolStatus(item, finished)
  const error = status === 'failed'
    ? clipped(errorText(sanitizedError) ?? (typeof output === 'string' && output.trim() ? output.trim() : item.status === 'declined' ? '工具调用被拒绝' : '工具调用失败'), 500)
    : undefined
  return {
    name: tool ?? 'dynamicToolCall',
    ...input === undefined ? {} : { input },
    ...output === undefined ? {} : { output },
    ...rawOutput === undefined ? {} : { rawOutput },
    ...error === undefined ? {} : { error },
  }
}

/**
 * Map one Codex app-server item to a harness tool event description.
 * Non-tool items and collaboration calls return undefined so they never become external tool cards.
 */
export function describeCodexTool(
  item: JsonRecord,
  finished: boolean,
  previous?: HarnessEngineToolDetail,
): CodexToolDescription | undefined {
  switch (item.type) {
    case 'commandExecution':
      return { title: '执行命令', toolKind: 'execute', status: toolStatus(item, finished), detail: commandDetail(item, finished, previous) }
    case 'fileChange':
      return { title: '修改文件', toolKind: 'edit', status: toolStatus(item, finished), detail: fileChangeDetail(item, finished, previous) }
    case 'mcpToolCall': {
      const title = [item.server, item.tool].filter(part => typeof part === 'string').join('.') || 'MCP'
      return { title, toolKind: 'mcp', status: toolStatus(item, finished), detail: mcpDetail(item, finished, previous) }
    }
    case 'webSearch':
      return { title: '搜索网页', toolKind: 'search', status: toolStatus(item, finished), detail: webSearchDetail(item, previous) }
    case 'imageView':
      return { title: '查看图片', toolKind: 'read', status: toolStatus(item, finished), detail: imageViewDetail(item, previous) }
    case 'dynamicToolCall':
      return { title: nonEmpty(item.tool) ?? '调用工具', toolKind: 'tool', status: toolStatus(item, finished), detail: dynamicDetail(item, finished, previous) }
    default:
      return undefined
  }
}

/** One tool event plus its call id, after updating the per-turn accumulation map. */
export interface TrackedCodexTool {
  readonly callId: string
  readonly description: CodexToolDescription
}

/**
 * Accumulate in-flight tool facts by call id and clear the entry once the call settles.
 * Non-tool items return undefined and leave the map untouched.
 */
export function trackCodexTool(
  pending: Map<string, HarnessEngineToolDetail>,
  item: JsonRecord,
  finished: boolean,
): TrackedCodexTool | undefined {
  const id = typeof item.id === 'string' ? item.id : undefined
  const callId = id ?? randomUUID()
  const previous = id === undefined ? undefined : pending.get(id)
  const description = describeCodexTool(item, finished, previous)
  if (description === undefined) return undefined
  if (id !== undefined) {
    if (finished) pending.delete(id)
    else pending.set(id, description.detail)
  }
  return { callId, description }
}
