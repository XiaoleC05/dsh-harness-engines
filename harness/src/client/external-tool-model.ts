/**
 * Pure display model for engine-run tools mirrored through the synthetic
 * `harness_external` call. No React, DOM, or Node runtime is touched here:
 * every reader is total and a malformed or legacy block degrades to a generic,
 * honest card instead of throwing.
 */
/** Maximum characters kept in each raw input/output viewer; longer text is clipped with a marker. */
export const EXTERNAL_RAW_TEXT_LIMIT = 12_000

export type ExternalToolVariant = 'execute' | 'edit' | 'read' | 'search' | 'web' | 'generic'
export type ExternalToolStatus = 'pending' | 'running' | 'completed' | 'failed'
export type ExternalToolStage = 'preparing' | 'start' | 'result'

/** One rendered file change. Mirrors the host DiffHunk shape without importing it. */
export interface ExternalToolDiff {
  path: string
  oldText: string | null
  newText: string
}

export interface ExternalToolLocation {
  path: string
  line: number | undefined
}

export interface ExternalToolReadLine {
  number: number
  text: string
}

export interface ExternalToolSearchMatch {
  lineNumber: number
  line: string
}

export interface ExternalToolSearchFile {
  path: string
  matches: ExternalToolSearchMatch[]
}

export interface ExternalToolSearchResult {
  kind: 'matches' | 'paths'
  files: ExternalToolSearchFile[]
  paths: string[]
  total: number
  /** Displayable result text the structure was derived from. */
  text: string
}

/** Display facts extracted from a toolview phase/block pair. */
export interface ExternalToolView {
  stage: ExternalToolStage
  variant: ExternalToolVariant
  /** Engine-issued tool name when available; falls back to the recorded wire/synthetic name. */
  toolName: string
  /** Human action/title recorded in the synthetic arguments. */
  action: string
  /** Best human title to show beside the engine badge. */
  title: string
  engine: string
  engineName: string | undefined
  /** Codex / Claude Code / ACP / Pi / engineName / raw engine id, or undefined when unknown. */
  engineLabel: string | undefined
  kind: string
  description: string | undefined
  input: unknown
  hasInput: boolean
  /** Structured key/value view of the input (synthetic arguments when the engine sent none). */
  inputRecord: Record<string, unknown> | undefined
  output: string | undefined
  structuredOutput: unknown
  rawInputText: string | undefined
  rawOutputText: string | undefined
  inputTruncated: boolean
  outputTruncated: boolean
  inputLength: number | undefined
  outputLength: number | undefined
  exitCode: number | undefined
  signal: string | undefined
  diffs: ExternalToolDiff[]
  locations: ExternalToolLocation[]
  error: string | undefined
  status: ExternalToolStatus
  running: boolean
  failed: boolean
  completed: boolean
  pending: boolean
  startedAt: number | undefined
  finishedAt: number | undefined
  durationMs: number | undefined
  now: number | undefined
  command: string | undefined
  cwd: string | undefined
  path: string | undefined
  pattern: string | undefined
  query: string | undefined
  url: string | undefined
  webTitle: string | undefined
  /** Single-line row summary (command / path / pattern / url / description). */
  summary: string
  readLines: ExternalToolReadLine[]
  /** Exact file line count reported by the engine for Read results, when available. */
  readTotalLines: number | undefined
  search: ExternalToolSearchResult | undefined
}

type Rec = Record<string, unknown>

const SYNTHETIC_TOOL_NAME = 'harness_external'
const PLACEHOLDER_OUTPUTS: ReadonlySet<string> = new Set([
  '已完成', '执行失败', '工具未返回结果，请先核对执行状态。',
])

function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/** Pretty-print JSON or structured values; strings stay text unless they are JSON documents. */
function prettyValue(value: unknown, depth = 0): string {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      const parsed = tryParseJson(trimmed)
      if (parsed.ok && depth < 2) return prettyValue(parsed.value, depth + 1)
    }
    return value
  }
  if (typeof value === 'bigint') return value.toString()
  if (value === undefined) return ''
  try {
    const seen = new WeakSet<object>()
    const result = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString()
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[Circular]'
        seen.add(item)
      }
      return item
    }, 2)
    if (result !== undefined) return result
  } catch {
    // Fall through to a safe string conversion for hostile values.
  }
  try {
    return String(value)
  } catch {
    return '[unserializable]'
  }
}

interface ClippedText {
  text: string
  truncated: boolean
  total: number
}

function clipText(text: string, max: number): ClippedText {
  if (text.length <= max) return { text, truncated: false, total: text.length }
  return { text: text.slice(0, max) + '\n… [truncated ' + String(text.length - max) + ' chars]', truncated: true, total: text.length }
}

/** Format a measured duration; sub-second uses ms, minutes get `m ss`. */
export function formatExternalDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1000) return String(Math.round(ms)) + 'ms'
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's'
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return String(minutes) + 'm ' + String(seconds).padStart(2, '0') + 's'
}

/** Split a tool name/kind/action into lowercase words; camelCase and `mcp__server__tool` are handled. */
function toWords(value: string): string[] {
  let text = value.trim()
  if (text === '') return []
  if (/^mcp__/iu.test(text)) {
    const tail = text.slice(text.lastIndexOf('__') + 2)
    if (tail !== '') text = tail
  }
  const split = text
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
  return split.toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean)
}

const EDIT_JOINED: ReadonlySet<string> = new Set([
  'edit', 'write', 'multiedit', 'strreplace', 'strreplaceeditor', 'strreplacebasededittool',
  'replace', 'replaceinfile', 'replacefilecontent', 'insertcontent', 'delete', 'patch', 'applypatch',
  'filechange', 'filemutation', 'notebookedit', 'notebookeditcell', 'writefile', 'writefilecontent',
  'writetofile', 'editfile', 'editfilecontent', 'createfile', 'deletefile', 'removefile', 'applydiff',
  'updatefile', 'modifyfile', 'fileedit', 'filewrite', 'patchfile', 'movefile', 'renamefile', 'savetofile',
])
const EXEC_JOINED: ReadonlySet<string> = new Set([
  'execute', 'exec', 'execution', 'bash', 'shell', 'sh', 'cmd', 'powershell', 'pwsh', 'terminal', 'command',
  'commandexecution', 'runcommand', 'runshellcommand', 'shellcommand', 'executecommand', 'execcommand',
  'executecode', 'runcode', 'runscript', 'executescript', 'bashcommand', 'runterminalcmd', 'terminalcommand',
  'localrshell', 'localshell', 'containerexec', 'executeshellcommand', 'runprocess', 'spawnprocess',
])
const READ_JOINED: ReadonlySet<string> = new Set([
  'read', 'readfile', 'readfilecontent', 'readtextfile', 'readlines', 'readmanyfiles', 'view', 'viewfile',
  'viewfilecontent', 'cat', 'openfile', 'getfile', 'getfilecontents', 'getfilecontent', 'notebookread',
  'fileread', 'readnotebook', 'readmultiplefiles',
])
const SEARCH_JOINED: ReadonlySet<string> = new Set([
  'search', 'grep', 'glob', 'find', 'ripgrep', 'filesearch', 'codesearch', 'searchfiles', 'searchcode',
  'grepsearch', 'findfiles', 'findinfiles', 'searchinfile', 'searchinfiles', 'searchworkspace',
  'ripgrepsearch', 'grepfiles', 'findinpath',
])
const WEB_JOINED: ReadonlySet<string> = new Set([
  'web', 'websearch', 'webfetch', 'searchweb', 'fetchweb', 'fetch', 'fetchurl', 'fetchpage', 'openurl',
  'openlink', 'visiturl', 'visitpage', 'httpget', 'httpfetch', 'httprequest', 'browse', 'browser', 'browsing',
  'requesturl', 'downloadurl', 'searchweb', 'webopen', 'weblookup', 'webfetchpage', 'urlfetch',
])

const EXEC_TOKENS: ReadonlySet<string> = new Set([
  'execute', 'execution', 'exec', 'bash', 'shell', 'pwsh', 'powershell', 'terminal', 'command', 'cmd',
  'script', 'subprocess', 'shells',
])
const READ_TOKENS: ReadonlySet<string> = new Set(['read', 'readfile', 'view', 'cat'])
const SEARCH_TOKENS: ReadonlySet<string> = new Set(['search', 'grep', 'glob', 'find', 'ripgrep'])
const WEB_TOKENS: ReadonlySet<string> = new Set(['web', 'fetch', 'browse', 'browser'])
const EDIT_TOKENS: ReadonlySet<string> = new Set(['edit', 'write', 'rewrite', 'multiedit', 'notebookedit', 'filechange', 'filemutation'])

function familyOfName(text: string, isKind: boolean): ExternalToolVariant | undefined {
  const words = toWords(text)
  if (words.length === 0) return undefined
  const joined = words.join('')
  const has = (word: string): boolean => words.includes(word)
  const hasAny = (set: ReadonlySet<string>): boolean => words.some(word => set.has(word))
  const todo = has('todo') || has('todos') || joined.includes('todo')
  // File mutations first: explicit diffs already forced edit before this call.
  if (!todo) {
    if (EDIT_JOINED.has(joined)) return 'edit'
    if (hasAny(EDIT_TOKENS)) return 'edit'
    if (has('patch') && (has('apply') || has('file') || isKind)) return 'edit'
    if (has('file') && (has('change') || has('delete') || has('remove') || has('rename') || has('move')
      || has('create') || has('modify') || has('update'))) return 'edit'
    if (isKind && (joined === 'move' || joined === 'rename' || joined === 'delete' || joined === 'mutation' || joined === 'create')) return 'edit'
  }
  // Explicit web names/kinds win over the generic search/read families they contain (web_search, read_web_page).
  if (hasAny(WEB_TOKENS) || WEB_JOINED.has(joined)) return 'web'
  if (EXEC_JOINED.has(joined) || hasAny(EXEC_TOKENS)) return 'execute'
  if (READ_JOINED.has(joined) || hasAny(READ_TOKENS)) return 'read'
  if (SEARCH_JOINED.has(joined) || hasAny(SEARCH_TOKENS)) return 'search'
  return undefined
}

/** Conservative action/title heuristics used only when neither name nor kind decided. */
function familyOfAction(action: string): ExternalToolVariant | undefined {
  const words = toWords(action)
  if (words.length === 0) return undefined
  const first = words[0] ?? ''
  const has = (word: string): boolean => words.includes(word)
  const hasAny = (list: readonly string[]): boolean => words.some(word => list.includes(word))
  const todo = has('todo') || has('todos')
  if (has('web') && hasAny(['search', 'fetch', 'open', 'browse', 'lookup', 'query', 'read'])) return 'web'
  if (first === 'web' || first === 'fetch' || first === 'browse' || first === 'webfetch' || first === 'websearch') return 'web'
  if ((first === 'open' || first === 'visit') && has('url')) return 'web'
  if (!todo) {
    if (first === 'edit' || first === 'patch' || first === 'write') return 'edit'
    if (hasAny(['write', 'create', 'delete', 'remove', 'modify', 'update', 'replace', 'apply', 'rename', 'move'])
      && hasAny(['file', 'files', 'patch', 'diff', 'notebook'])) return 'edit'
  }
  if (hasAny(['execute', 'exec', 'bash', 'shell', 'pwsh', 'powershell', 'terminal', 'command'])) return 'execute'
  if (first === 'run' && hasAny(['command', 'commands', 'shell', 'script', 'terminal'])) return 'execute'
  if (first === 'read' || first === 'cat') return 'read'
  if (first === 'view' && has('file')) return 'read'
  if (hasAny(['search', 'grep', 'glob', 'find', 'ripgrep'])) return 'search'
  return undefined
}

/** Inputs used to classify one external tool call. */
export interface ExternalToolClassifyInput {
  readonly name?: string | undefined
  readonly kind?: string | undefined
  readonly action?: string | undefined
  readonly hasDiffs?: boolean | undefined
}

/**
 * Decide which native-style body an external tool call deserves.
 * Unknown tools stay generic; only explicit diffs or a recognized edit/write family becomes edit.
 */
export function classifyExternalTool(input: ExternalToolClassifyInput): ExternalToolVariant {
  if (input.hasDiffs === true) return 'edit'
  const name = nonEmptyString(input.name)
  if (name !== undefined && name !== SYNTHETIC_TOOL_NAME) {
    const byName = familyOfName(name, false)
    if (byName !== undefined) return byName
  }
  const kind = nonEmptyString(input.kind)
  if (kind !== undefined) {
    const byKind = familyOfName(kind, true)
    if (byKind !== undefined) return byKind
  }
  const action = nonEmptyString(input.action)
  if (action !== undefined) {
    const byAction = familyOfAction(action)
    if (byAction !== undefined) return byAction
  }
  return 'generic'
}

/** Resolve a display badge for an engine id / engine name without inventing an identity. */
export function engineLabelFor(engine: string | undefined, engineName: string | undefined): string | undefined {
  const named = nonEmptyString(engineName)?.trim()
  if (named !== undefined) return named
  const raw = nonEmptyString(engine)?.trim()
  if (raw === undefined) return undefined
  const words = toWords(raw)
  const joined = words.join('')
  if (joined.includes('codex')) return 'Codex'
  if (joined.includes('claude')) return 'Claude Code'
  if (joined === 'acp' || joined.startsWith('acp')) return 'ACP'
  if (joined === 'pi' || joined === 'piai' || joined === 'piagent') return 'Pi'
  return raw
}

/**
 * Structural copy of the harness-side tool detail consumed from meta. Kept local
 * because the client tsconfig only includes src/client and the pure model cannot
 * import src/types.ts across that project boundary.
 */
interface ExtractedDetail {
  readonly name?: string
  readonly input?: unknown
  readonly output?: string
  readonly rawOutput?: unknown
  readonly exitCode?: number
  readonly signal?: string
  readonly diffs?: readonly ExternalToolDiff[]
  readonly locations?: readonly ExternalToolLocation[]
  readonly description?: string
  readonly error?: string
}

function extractDetail(meta: unknown): ExtractedDetail | undefined {
  let value = meta
  if (typeof value === 'string') {
    // A JSON-string meta is only a container to inspect; it is never displayed as output.
    const parsed = tryParseJson(value)
    if (!parsed.ok) return undefined
    value = parsed.value
  }
  if (!isRecord(value)) return undefined
  const external = value['harnessExternal']
  if (!isRecord(external)) return undefined
  const detail = external['detail']
  if (!isRecord(detail)) return undefined
  return detail as ExtractedDetail
}

interface ArgumentRead {
  rawText: string | undefined
  parsed: unknown
  derivedRecord: Rec | undefined
}

function readArguments(block: Rec, resultStage: boolean): ArgumentRead {
  const empty: ArgumentRead = { rawText: undefined, parsed: undefined, derivedRecord: undefined }
  const call = isRecord(block['call']) ? block['call'] : undefined
  let source: unknown
  if (resultStage) source = call?.['arguments'] ?? call?.['argsRaw'] ?? call?.['input'] ?? block['arguments'] ?? block['argsRaw']
  else source = block['argsRaw'] ?? block['arguments'] ?? (typeof block['args'] === 'string' ? block['args'] : undefined)
  if (source !== undefined && source !== null) {
    if (typeof source === 'string') {
      if (source.trim() === '') return empty
      const parsed = tryParseJson(source)
      return { rawText: source, parsed: parsed.ok ? parsed.value : undefined, derivedRecord: undefined }
    }
    return { rawText: undefined, parsed: source, derivedRecord: undefined }
  }
  const args = block['args']
  if (args === undefined || args === null) return empty
  if (typeof args === 'string') {
    if (args.trim() === '') return empty
    const parsed = tryParseJson(args)
    return { rawText: args, parsed: parsed.ok ? parsed.value : undefined, derivedRecord: undefined }
  }
  if (!isRecord(args)) return empty
  // PartialArguments reader: reconstruct the currently known fields without importing the runtime class.
  if (typeof args['keys'] === 'function' && typeof args['value'] === 'function') {
    let keys: unknown
    try { keys = (args['keys'] as () => unknown).call(args) } catch { keys = undefined }
    const record: Rec = {}
    if (Array.isArray(keys)) {
      for (const key of keys) {
        if (typeof key !== 'string') continue
        try {
          const value = (args['value'] as (k: string) => unknown).call(args, key)
          if (value !== undefined) record[key] = value
          else if (typeof args['text'] === 'function') {
            const text = (args['text'] as (k: string) => unknown).call(args, key)
            if (text !== undefined) record[key] = text
          }
        } catch {
          // A partially streamed field may reject reads; keep the rest.
        }
      }
    }
    return { rawText: undefined, parsed: undefined, derivedRecord: record }
  }
  if (typeof args['text'] === 'string') {
    const text = args['text']
    if (text.trim() === '') return empty
    const parsed = tryParseJson(text)
    return { rawText: text, parsed: parsed.ok ? parsed.value : undefined, derivedRecord: undefined }
  }
  return { rawText: undefined, parsed: args, derivedRecord: undefined }
}

function resolveStage(phase: unknown, block: Rec): ExternalToolStage {
  if (phase === 'result' || phase === 'start' || phase === 'preparing') return phase
  if (block['kind'] === 'tool-result') return 'result'
  if ('content' in block || 'isError' in block || 'call' in block || 'callTime' in block || 'meta' in block) return 'result'
  if (block['phase'] === 'preparing') return 'preparing'
  return 'start'
}

function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() !== '' ? content : undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') { parts.push(item); continue }
    if (isRecord(item) && item['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text'])
  }
  const joined = parts.join('\n')
  return joined.trim() !== '' ? joined : undefined
}

function errorFromBlock(value: unknown): string | undefined {
  if (typeof value === 'string') return nonEmptyString(value)
  if (!isRecord(value)) return undefined
  const reason = nonEmptyString(value['reason']) ?? nonEmptyString(value['message'])
  if (reason !== undefined) return reason
  const parts = [nonEmptyString(value['name']), nonEmptyString(value['code'])].filter((part): part is string => part !== undefined)
  return parts.length > 0 ? parts.join(': ') : undefined
}

function normalizeDiffs(value: unknown): ExternalToolDiff[] {
  if (!Array.isArray(value)) return []
  const diffs: ExternalToolDiff[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const path = typeof item['path'] === 'string' ? item['path'] : ''
    const oldText = typeof item['oldText'] === 'string' ? item['oldText'] : null
    const newText = typeof item['newText'] === 'string' ? item['newText']
      : typeof item['content'] === 'string' ? item['content'] : ''
    if (path === '' && oldText === null && newText === '') continue
    diffs.push({ path, oldText, newText })
  }
  return diffs
}

function normalizeLocations(value: unknown): ExternalToolLocation[] {
  if (!Array.isArray(value)) return []
  const locations: ExternalToolLocation[] = []
  for (const item of value) {
    if (!isRecord(item)) continue
    const path = typeof item['path'] === 'string' ? item['path'] : ''
    if (path === '') continue
    locations.push({ path, line: finiteNumber(item['line']) })
  }
  return locations
}

function formatCommand(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() !== '' ? value : undefined
  if (!Array.isArray(value)) return undefined
  const parts: string[] = []
  for (const item of value) {
    if (typeof item === 'string') parts.push(item === '' || /[\s"'\\]/u.test(item) ? JSON.stringify(item) : item)
    else if (typeof item === 'number' || typeof item === 'boolean') parts.push(String(item))
  }
  return parts.length > 0 ? parts.join(' ') : undefined
}

function pickStringField(record: Rec | undefined, keys: readonly string[]): string | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function pickStringOrNull(record: Rec | undefined, keys: readonly string[]): string | null | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    if (!(key in record)) continue
    const value = record[key]
    if (typeof value === 'string') return value
    if (value === null) return null
  }
  return undefined
}

const COMMAND_KEYS = ['command', 'cmd', 'commandLine', 'command_line', 'script', 'executeCommand', 'shellCommand'] as const
const CWD_KEYS = ['cwd', 'workdir', 'working_directory', 'workingDirectory', 'work_dir', 'workDir'] as const
const PATH_KEYS = ['file_path', 'filePath', 'filepath', 'path', 'target_file', 'targetFile', 'notebook_path', 'notebookPath',
  'filename', 'fileName', 'file', 'absolute_path', 'absolutePath', 'directory', 'dir', 'searchPath', 'search_path', 'root'] as const
const PATTERN_KEYS = ['pattern', 'regex', 'regexp', 'searchPattern', 'search_pattern', 'glob', 'query', 'q', 'search', 'term', 'text', 'prompt'] as const
const QUERY_KEYS = ['query', 'q', 'searchQuery', 'search_query', 'search', 'term', 'text', 'prompt', 'pattern', 'keyword', 'keywords'] as const
const URL_KEYS = ['url', 'uri', 'href', 'link', 'target_url', 'targetUrl', 'page_url', 'pageUrl', 'webUrl', 'web_url', 'endpoint'] as const
const WEB_TITLE_KEYS = ['title', 'name', 'pageTitle', 'page_title'] as const

function pickCommand(record: Rec | undefined): string | undefined {
  if (record === undefined) return undefined
  for (const key of COMMAND_KEYS) {
    const formatted = formatCommand(record[key])
    if (formatted !== undefined) return formatted
  }
  return undefined
}

function urlFromText(text: string): string | undefined {
  const match = /https?:\/\/[^\s"'<>)\]]+/u.exec(text)
  if (match === null) return undefined
  return match[0].replace(/[.,;:!?]+$/u, '')
}

function synthesizeDiffs(name: string, kind: string, fields: Rec | undefined, path: string | undefined): ExternalToolDiff[] {
  if (fields === undefined) return []
  const pathValue = path ?? pickStringField(fields, PATH_KEYS) ?? ''
  const words = [...toWords(name), ...toWords(kind)]
  const joined = words.join('')
  const writeLike = words.includes('write') || words.includes('create') || words.includes('save')
    || joined === 'writefile' || joined === 'writefilecontent' || joined === 'notebookedit' || joined === 'notebookeditcell'
  const oldVal = pickStringOrNull(fields, ['old_string', 'oldText', 'old_text', 'oldStr', 'old_str', 'old_content', 'oldContent', 'before', 'old_source', 'oldSource'])
  if (writeLike) {
    const content = pickStringOrNull(fields, ['content', 'file_text', 'fileText', 'contents', 'text', 'newText', 'new_text', 'new_string', 'newStr', 'new_str', 'new_source', 'newSource'])
    if (typeof content === 'string') return [{ path: pathValue, oldText: typeof oldVal === 'string' ? oldVal : null, newText: content }]
    return []
  }
  const newVal = pickStringOrNull(fields, ['new_string', 'newText', 'new_text', 'newStr', 'new_str', 'new_content', 'newContent', 'after', 'new_source', 'newSource'])
  if (oldVal !== undefined && typeof newVal === 'string') return [{ path: pathValue, oldText: oldVal, newText: newVal }]
  return []
}

const READ_NUMBER_PATTERNS: readonly RegExp[] = [
  /^\s*(\d+)\s*→\s?(.*)$/u,
  /^\s*(\d+)\s*\|\s?(.*)$/u,
  /^\s*(\d+):\s?(.*)$/u,
  /^\s*(\d+)\t+(.*)$/u,
  /^\s*(\d+)\s{2,}(.*)$/u,
]

function readTotalLinesOf(rawOutput: Rec | undefined): number | undefined {
  if (rawOutput === undefined) return undefined
  const file = isRecord(rawOutput['file']) ? rawOutput['file'] : undefined
  const metadata = isRecord(rawOutput['metadata']) ? rawOutput['metadata'] : undefined
  for (const source of [rawOutput, file, metadata]) {
    if (source === undefined) continue
    for (const key of ['totalLines', 'total_lines'] as const) {
      const value = source[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value)
    }
  }
  return undefined
}

function parseReadLines(output: string): ExternalToolReadLine[] {
  const rawLines = output.replace(/\r\n?/gu, '\n').split('\n')
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.length === 0) return []
  for (const pattern of READ_NUMBER_PATTERNS) {
    const parsed: ExternalToolReadLine[] = []
    let ok = true
    let previous = 0
    for (const line of rawLines) {
      if (line.trim() === '') {
        const next = previous + 1
        parsed.push({ number: next, text: '' })
        previous = next
        continue
      }
      const match = pattern.exec(line)
      if (match === null) { ok = false; break }
      const number = Number(match[1])
      const text = match[2] ?? ''
      if (!Number.isFinite(number) || number <= previous) { ok = false; break }
      parsed.push({ number, text })
      previous = number
    }
    if (ok && parsed.length > 0) return parsed
  }
  return rawLines.map((text, index) => ({ number: index + 1, text }))
}

function parseSearchOutput(output: string): ExternalToolSearchResult | undefined {
  const rawLines = output.replace(/\r\n?/gu, '\n').split('\n').map(line => line.replace(/\s+$/u, '')).filter(line => line.trim() !== '')
  if (rawLines.length === 0) return undefined
  const groups: ExternalToolSearchFile[] = []
  const byPath = new Map<string, ExternalToolSearchFile>()
  let matched = 0
  for (const line of rawLines) {
    const match = /^(.+?):(\d+)(?::(\d+))?:(.*)$/u.exec(line)
    if (match === null) continue
    const path = (match[1] ?? '').trim()
    const lineNumber = Number(match[2])
    const text = match[4] ?? ''
    if (path === '' || !Number.isFinite(lineNumber) || lineNumber <= 0) continue
    let group = byPath.get(path)
    if (group === undefined) {
      group = { path, matches: [] }
      byPath.set(path, group)
      groups.push(group)
    }
    group.matches.push({ lineNumber, line: text.replace(/^\s/u, '') })
    matched += 1
  }
  if (matched > 0) {
    return { kind: 'matches', files: groups, paths: [], total: matched, text: output }
  }
  const pathLike = rawLines.filter(line => {
    const trimmed = line.trim()
    return !/\s/u.test(trimmed) && (/[\\/]/u.test(trimmed) || /\.[A-Za-z0-9]+$/u.test(trimmed))
  })
  if (pathLike.length > 0 && pathLike.length === rawLines.length) {
    const paths = pathLike.map(line => line.trim())
    return { kind: 'paths', files: [], paths, total: paths.length, text: output }
  }
  return undefined
}

function firstLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  for (const line of value.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return undefined
}

function clipSummary(value: string | undefined): string {
  const line = firstLine(value) ?? ''
  return line.length > 300 ? line.slice(0, 300) + '…' : line
}

function primitiveInputSummary(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input === 'string') return firstLine(input)
  if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'bigint') return String(input)
  return undefined
}

function engineIdFrom(value: unknown): string {
  return nonEmptyString(value) ?? ''
}

/**
 * Build the complete display view for one toolview phase/block pair.
 * @param phase - toolview phase (preparing/start/result); inferred from the block when absent or unknown.
 * @param block - toolview block (StartedToolCall, PreparingToolCall, or ToolResultNode).
 * @param now - current epoch ms when the caller wants a live duration for a running call.
 */
export function externalToolView(phase: unknown, block: unknown, now?: number | undefined): ExternalToolView {
  const record: Rec = isRecord(block) ? block : {}
  const stage: ExternalToolStage = isRecord(block) ? resolveStage(phase, record) : 'preparing'
  const resultStage = stage === 'result'
  const argsRead = readArguments(record, resultStage)
  const argsRecord: Rec = isRecord(argsRead.parsed) ? argsRead.parsed : {}
  const fallbackArgs = argsRead.derivedRecord ?? argsRecord
  const detail = resultStage ? extractDetail(record['meta']) : undefined
  const callRec = isRecord(record['call']) ? record['call'] : undefined

  const rawBlockName = nonEmptyString(callRec?.['name']) ?? nonEmptyString(record['name'])
  const syntheticName = rawBlockName === SYNTHETIC_TOOL_NAME ? undefined : rawBlockName
  const detailName = nonEmptyString(detail?.name)
  const toolFromArgs = nonEmptyString(fallbackArgs['tool'])
  const nameForClassify = detailName ?? toolFromArgs ?? syntheticName
  const toolName = detailName ?? toolFromArgs ?? syntheticName ?? rawBlockName ?? ''

  const engine = engineIdFrom(fallbackArgs['engine'])
  const engineNameRaw = nonEmptyString(fallbackArgs['engineName'])
  const engineLabel = engineLabelFor(engine, engineNameRaw)
  const action = nonEmptyString(fallbackArgs['action']) ?? ''
  const kind = nonEmptyString(fallbackArgs['kind']) ?? ''
  const description = nonEmptyString(detail?.description) ?? nonEmptyString(fallbackArgs['description'])

  const argsInput = 'input' in fallbackArgs ? fallbackArgs['input'] : undefined
  const input = detail !== undefined && 'input' in detail && detail.input !== undefined ? detail.input : argsInput
  const hasInput = input !== undefined
  let fieldRecord: Rec | undefined
  if (isRecord(input)) fieldRecord = input
  else if (typeof input === 'string') {
    const parsed = tryParseJson(input)
    if (parsed.ok && isRecord(parsed.value)) fieldRecord = parsed.value
  }
  const fields = fieldRecord ?? (input === undefined ? fallbackArgs : undefined)

  const content = resultStage ? contentText(record['content']) : undefined
  const placeholder = content !== undefined && PLACEHOLDER_OUTPUTS.has(content.trim())
  const detailOutput = detail !== undefined && typeof detail.output === 'string' && detail.output.trim() !== '' ? detail.output : undefined
  const output = detailOutput ?? (content !== undefined && !placeholder ? content : undefined)
  const rawOutputValue = detail?.rawOutput
  const hasRawOutput = rawOutputValue !== undefined && rawOutputValue !== null && !(typeof rawOutputValue === 'string' && rawOutputValue === '')

  let rawInputSource: string | undefined
  if (input !== undefined) rawInputSource = prettyValue(input)
  else if (argsRead.rawText !== undefined) rawInputSource = prettyValue(argsRead.rawText)
  else if (argsRead.derivedRecord !== undefined) rawInputSource = prettyValue(argsRead.derivedRecord)
  else if (Object.keys(argsRecord).length > 0) rawInputSource = prettyValue(argsRecord)
  if (rawInputSource === '') rawInputSource = undefined
  const inputClip = rawInputSource === undefined ? undefined : clipText(rawInputSource, EXTERNAL_RAW_TEXT_LIMIT)

  const rawOutputSource = hasRawOutput ? prettyValue(rawOutputValue) : output
  const outputClip = rawOutputSource === undefined || rawOutputSource === '' ? undefined : clipText(rawOutputSource, EXTERNAL_RAW_TEXT_LIMIT)

  const exitCode = finiteNumber(detail?.exitCode)
  const signal = nonEmptyString(detail?.signal)
  const normalizedDiffs = normalizeDiffs(detail?.diffs)
  const locations = normalizeLocations(detail?.locations)

  const variant = classifyExternalTool({
    name: nameForClassify,
    kind: kind === '' ? undefined : kind,
    action: action === '' ? undefined : action,
    hasDiffs: normalizedDiffs.length > 0,
  })

  const command = pickCommand(fields)
  const cwd = pickStringField(fields, CWD_KEYS)
  let path = pickStringField(fields, PATH_KEYS)
  const pattern = pickStringField(fields, PATTERN_KEYS)
  const query = pickStringField(fields, QUERY_KEYS)
  const rawOutputRec = isRecord(rawOutputValue) ? rawOutputValue : undefined
  let url = pickStringField(fields, URL_KEYS)
  if (url === undefined) url = pickStringField(rawOutputRec, URL_KEYS)
  if (url === undefined && output !== undefined) url = urlFromText(output)
  const webTitle = pickStringField(rawOutputRec, WEB_TITLE_KEYS)
  if (path === undefined) path = locations.find(location => location.path !== '')?.path

  let status: ExternalToolStatus
  if (stage === 'preparing') status = 'pending'
  else if (stage === 'start') status = 'running'
  else {
    const isError = record['isError'] === true || content?.trim() === '执行失败'
    status = isError || signal !== undefined || (exitCode !== undefined && exitCode !== 0) ? 'failed' : 'completed'
  }
  // A failed edit may not have changed the file; never present request parameters or carried diffs as applied changes.
  let diffs = status === 'failed' ? [] : normalizedDiffs
  if (status !== 'failed' && variant === 'edit' && diffs.length === 0) {
    diffs = synthesizeDiffs(nameForClassify ?? '', kind, fields, path)
  }

  let error = nonEmptyString(detail?.error)
  if (error === undefined) error = errorFromBlock(record['error'])
  if (error === undefined && status === 'failed' && output !== undefined) error = firstLine(output)
  if (error !== undefined && error.length > 500) error = error.slice(0, 500) + '…'

  const blockTime = finiteNumber(record['time'])
  const callTime = resultStage ? finiteNumber(record['callTime']) : undefined
  const startedAt = resultStage ? callTime : blockTime
  const finishedAt = resultStage ? blockTime : undefined
  let durationMs: number | undefined
  if (resultStage) {
    if (startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt) durationMs = finishedAt - startedAt
  } else if (stage === 'start' && startedAt !== undefined && now !== undefined && Number.isFinite(now) && now >= startedAt) {
    durationMs = now - startedAt
  }

  const readLines = variant === 'read' && output !== undefined ? parseReadLines(output) : []
  const readTotalLines = variant === 'read' ? readTotalLinesOf(rawOutputRec) : undefined
  const search = variant === 'search' && output !== undefined ? parseSearchOutput(output) : undefined

  const locationLine = path === undefined ? undefined : locations.find(location => location.path === path)?.line
  let summarySource: string | undefined
  switch (variant) {
    case 'execute':
      summarySource = firstLine(command) ?? description ?? action
      break
    case 'edit':
      summarySource = diffs.map(diff => diff.path).filter(Boolean).join(', ') || path || description || action
      break
    case 'read':
      summarySource = path !== undefined
        ? (locationLine !== undefined ? path + ':' + String(locationLine) : path)
        : (description ?? action)
      break
    case 'search':
      summarySource = pattern ?? query ?? path ?? description ?? action
      break
    case 'web':
      summarySource = url ?? query ?? pattern ?? description ?? action
      break
    default:
      summarySource = description ?? path ?? pattern ?? query ?? url ?? firstLine(command)
        ?? primitiveInputSummary(input) ?? action ?? toolName
      break
  }
  let summary = clipSummary(summarySource)
  if (summary === '') summary = clipSummary(action !== '' ? action : toolName)
  const title = action !== '' ? action : description ?? detailName ?? toolFromArgs ?? syntheticName ?? ''

  const running = status === 'running'
  return {
    stage, variant, toolName, action, title, engine, engineName: engineNameRaw, engineLabel, kind, description,
    input, hasInput, inputRecord: fieldRecord ?? (input === undefined && Object.keys(fallbackArgs).length > 0 ? fallbackArgs : undefined),
    output, structuredOutput: hasRawOutput ? rawOutputValue : undefined,
    rawInputText: inputClip?.text, rawOutputText: outputClip?.text,
    inputTruncated: inputClip?.truncated ?? false, outputTruncated: outputClip?.truncated ?? false,
    inputLength: inputClip?.total, outputLength: outputClip?.total,
    exitCode, signal, diffs, locations, error, status, running, failed: status === 'failed',
    completed: status === 'completed', pending: status === 'pending',
    startedAt, finishedAt, durationMs, now: running ? finiteNumber(now) : undefined,
    command, cwd, path, pattern, query, url, webTitle, summary, readLines, readTotalLines, search,
  }
}
