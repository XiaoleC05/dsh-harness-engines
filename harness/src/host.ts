/**
 * Host APIs whose package and export moved after DeepSeek Harness 0.2.2.
 * Plugin records append through the Session class that created the instance: a newer workspace
 * exports them from `@deepseek-ai/dsh-session-store`, and 0.2.2 exports them from `@deepseek-ai/dsh-session`.
 * Credential values are read from `ctx.credentials` when that service is mounted.
 * @module
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { useHostLlmError } from './error.ts'

/** One plugin record read back from a committed event. */
export interface HostPluginRecord {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

interface RecordApi {
  readonly append: (session: object, type: string, data: unknown) => number
  readonly read: (event: object) => unknown
  readonly Session: (new (...args: never[]) => object) | undefined
}

const RECORD_SPECIFIERS = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'] as const

let workspaceRecords: RecordApi | undefined
let installedRecords: RecordApi | undefined
let recordFailure: unknown

/**
 * Load plugin-record writers and align `LlmError` with the Host that owns `ctx.llm`.
 * @param ctx - harness service context.
 */
export async function prepareHostRuntime(ctx: Context): Promise<void> {
  for (const specifier of RECORD_SPECIFIERS) {
    const loaded = await loadRecords(specifier)
    if (loaded !== undefined) {
      workspaceRecords = loaded
      break
    }
  }
  const installed = packageEntry('dsh-session')
  if (installed !== undefined) {
    const loaded = await loadRecords(pathToFileURL(installed).href)
    if (loaded !== undefined) installedRecords = loaded
  }
  if (workspaceRecords === undefined && installedRecords === undefined) {
    throw new Error('harness: this host does not export plugin records', recordFailure === undefined ? undefined : { cause: recordFailure })
  }
  await alignLlmError(ctx)
}

/**
 * Append one plugin record with the writer that owns `session`.
 * @param session - Session whose log receives the record.
 * @param type - `plugin:` record name.
 * @param data - JSON payload.
 * @returns the committed sequence number.
 */
export function appendHostRecord(session: object, type: string, data: unknown): number {
  const api = recordsFor(session)
  const seq: unknown = api.append(session, type, data)
  if (typeof seq !== 'number') throw new Error(`harness: plugin record "${type}" append did not return a sequence`)
  return seq
}

/**
 * Read one event as a plugin record.
 * @param event - a committed Session event.
 * @returns the record, or undefined when the event is not a plugin record.
 */
export function readHostRecord(event: object): HostPluginRecord | undefined {
  const api = workspaceRecords ?? installedRecords
  if (api === undefined) return undefined
  const value: unknown = api.read(event)
  if (typeof value !== 'object' || value === null) return undefined
  const type: unknown = Reflect.get(value, 'type')
  const seq: unknown = Reflect.get(value, 'seq')
  if (typeof type !== 'string' || typeof seq !== 'number') return undefined
  return { type, seq, data: Reflect.get(value, 'data') }
}

/**
 * Resolve one credential reference through the mounted credentials service, then the process environment.
 * @param ctx - context that may provide `credentials`.
 * @param reference - credential reference name, such as an environment variable.
 * @returns the value, or undefined when it is unset or blank.
 */
export async function resolveCredentialValue(ctx: Context, reference: string): Promise<string | undefined> {
  const ref = credentialRef(reference)
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const resolve = Reflect.get(credentials, 'resolve')
    if (typeof resolve === 'function') {
      const resolved: unknown = await resolve.call(credentials, ref)
      if (typeof resolved === 'object' && resolved !== null) {
        const value: unknown = Reflect.get(resolved, 'value')
        if (typeof value === 'string' && value.length > 0) return value
      }
      return undefined
    }
  }
  const ambient = process.env[reference]
  return ambient === undefined || ambient.length === 0 ? undefined : ambient
}

function recordsFor(session: object): RecordApi {
  if (workspaceRecords?.Session !== undefined && session instanceof workspaceRecords.Session) return workspaceRecords
  const api = installedRecords ?? workspaceRecords
  if (api === undefined) throw new Error('harness: plugin records are not loaded')
  return api
}

async function loadRecords(specifier: string): Promise<RecordApi | undefined> {
  try {
    const loaded: unknown = await import(specifier)
    const api = recordApi(loaded)
    if (api === undefined) return undefined
    return api
  } catch (error: unknown) {
    // The other specifier is the export site on this host.
    recordFailure = error
    return undefined
  }
}

function recordApi(loaded: unknown): RecordApi | undefined {
  if (typeof loaded !== 'object' || loaded === null) return undefined
  const append = Reflect.get(loaded, 'appendPluginRecord')
  const read = Reflect.get(loaded, 'pluginRecordOf')
  if (typeof append !== 'function' || typeof read !== 'function') return undefined
  const Session = Reflect.get(loaded, 'Session')
  return {
    append: append as RecordApi['append'],
    read: read as RecordApi['read'],
    Session: typeof Session === 'function' ? Session as RecordApi['Session'] : undefined,
  }
}

async function alignLlmError(ctx: Context): Promise<void> {
  const entry = packageEntry('dsh-llm')
  if (entry === undefined) return
  const loaded: unknown = await import(pathToFileURL(entry).href)
  if (typeof loaded !== 'object' || loaded === null) return
  const service = Reflect.get(loaded, 'default')
  const errorClass = Reflect.get(loaded, 'LlmError')
  const llm = ctx.get('llm')
  if (typeof service !== 'function' || typeof errorClass !== 'function') return
  if (typeof Reflect.get(errorClass, 'fromFailure') !== 'function') return
  if (llm instanceof service) useHostLlmError(errorClass as typeof LlmError)
}

/**
 * Find a package entry that ships beside the running Host, including a packaged desktop runtime.
 * @param name - package directory under `@deepseek-ai`, such as `dsh-session`.
 * @returns the `lib/index.js` path, or undefined when this process is not that Host.
 */
function packageEntry(name: string): string | undefined {
  const needle = join('node_modules', '@deepseek-ai', name, 'lib', 'index.js')
  const starts = [process.execPath]
  const resources = Reflect.get(process, 'resourcesPath')
  if (typeof resources === 'string') starts.push(resources)
  starts.push(...process.argv)
  const seen = new Set<string>()
  for (const start of starts) {
    if (start.length === 0 || seen.has(start)) continue
    seen.add(start)
    const found = entryNear(start, needle)
    if (found !== undefined) return found
  }
  return undefined
}

function entryNear(start: string, needle: string): string | undefined {
  let dir = start
  for (let depth = 0; depth < 8; depth += 1) {
    const candidates = [
      join(dir, needle),
      join(dir, 'resources', 'app', 'dsh', needle),
      join(dir, 'dsh', needle),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}
