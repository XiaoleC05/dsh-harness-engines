/**
 * Host APIs whose package and export moved after DeepSeek Harness 0.2.2.
 * Plugin records append through the Session class that created the instance: a newer workspace
 * exports them from `@deepseek-ai/dsh-session-store`, and 0.2.2 exports them from `@deepseek-ai/dsh-session`.
 * Credential values are read from `ctx.credentials` when that service is mounted.
 * @module
 */
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx, extraExtensions, ignoreCase) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        if (extraExtensions) {
            for (var extension in extraExtensions) {
                var suffix = path.slice(-extension.length);
                if (suffix === extension || ignoreCase && suffix.toLowerCase() === extension.toLowerCase()) {
                    var output = extraExtensions[extension];
                    return output === extension ? path : path.slice(0, -extension.length) + output;
                }
            }
        }
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { useHostLlmError } from './error.js';
const RECORD_SPECIFIERS = ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session'];
let workspaceRecords;
let installedRecords;
let recordFailure;
/**
 * Load plugin-record writers and align `LlmError` with the Host that owns `ctx.llm`.
 * @param ctx - harness service context.
 */
export async function prepareHostRuntime(ctx) {
    for (const specifier of RECORD_SPECIFIERS) {
        const loaded = await loadRecords(specifier);
        if (loaded !== undefined) {
            workspaceRecords = loaded;
            break;
        }
    }
    const installed = packageEntry('dsh-session');
    if (installed !== undefined) {
        const loaded = await loadRecords(pathToFileURL(installed).href);
        if (loaded !== undefined)
            installedRecords = loaded;
    }
    if (workspaceRecords === undefined && installedRecords === undefined) {
        throw new Error('harness: this host does not export plugin records', recordFailure === undefined ? undefined : { cause: recordFailure });
    }
    await alignLlmError(ctx);
}
/**
 * Append one plugin record with the writer that owns `session`.
 * @param session - Session whose log receives the record.
 * @param type - `plugin:` record name.
 * @param data - JSON payload.
 * @returns the committed sequence number.
 */
export function appendHostRecord(session, type, data) {
    const api = recordsFor(session);
    const seq = api.append(session, type, data);
    if (typeof seq !== 'number')
        throw new Error(`harness: plugin record "${type}" append did not return a sequence`);
    return seq;
}
/**
 * Read one event as a plugin record.
 * @param event - a committed Session event.
 * @returns the record, or undefined when the event is not a plugin record.
 */
export function readHostRecord(event) {
    const api = workspaceRecords ?? installedRecords;
    if (api === undefined)
        return undefined;
    const value = api.read(event);
    if (typeof value !== 'object' || value === null)
        return undefined;
    const type = Reflect.get(value, 'type');
    const seq = Reflect.get(value, 'seq');
    if (typeof type !== 'string' || typeof seq !== 'number')
        return undefined;
    return { type, seq, data: Reflect.get(value, 'data') };
}
/**
 * Resolve one credential reference through the mounted credentials service, then the process environment.
 * @param ctx - context that may provide `credentials`.
 * @param reference - credential reference name, such as an environment variable.
 * @returns the value, or undefined when it is unset or blank.
 */
export async function resolveCredentialValue(ctx, reference) {
    const ref = credentialRef(reference);
    const credentials = ctx.get('credentials');
    if (credentials !== undefined) {
        const resolve = Reflect.get(credentials, 'resolve');
        if (typeof resolve === 'function') {
            const resolved = await resolve.call(credentials, ref);
            if (typeof resolved === 'object' && resolved !== null) {
                const value = Reflect.get(resolved, 'value');
                if (typeof value === 'string' && value.length > 0)
                    return value;
            }
            return undefined;
        }
    }
    const ambient = process.env[reference];
    return ambient === undefined || ambient.length === 0 ? undefined : ambient;
}
function recordsFor(session) {
    if (workspaceRecords?.Session !== undefined && session instanceof workspaceRecords.Session)
        return workspaceRecords;
    const api = installedRecords ?? workspaceRecords;
    if (api === undefined)
        throw new Error('harness: plugin records are not loaded');
    return api;
}
async function loadRecords(specifier) {
    try {
        const loaded = await import(__rewriteRelativeImportExtension(specifier));
        const api = recordApi(loaded);
        if (api === undefined)
            return undefined;
        return api;
    }
    catch (error) {
        // The other specifier is the export site on this host.
        recordFailure = error;
        return undefined;
    }
}
function recordApi(loaded) {
    if (typeof loaded !== 'object' || loaded === null)
        return undefined;
    const append = Reflect.get(loaded, 'appendPluginRecord');
    const read = Reflect.get(loaded, 'pluginRecordOf');
    if (typeof append !== 'function' || typeof read !== 'function')
        return undefined;
    const Session = Reflect.get(loaded, 'Session');
    return {
        append: append,
        read: read,
        Session: typeof Session === 'function' ? Session : undefined,
    };
}
async function alignLlmError(ctx) {
    const entry = packageEntry('dsh-llm');
    if (entry === undefined)
        return;
    const loaded = await import(__rewriteRelativeImportExtension(pathToFileURL(entry).href));
    if (typeof loaded !== 'object' || loaded === null)
        return;
    const service = Reflect.get(loaded, 'default');
    const errorClass = Reflect.get(loaded, 'LlmError');
    const llm = ctx.get('llm');
    if (typeof service !== 'function' || typeof errorClass !== 'function')
        return;
    if (typeof Reflect.get(errorClass, 'fromFailure') !== 'function')
        return;
    if (llm instanceof service)
        useHostLlmError(errorClass);
}
/**
 * Find a package entry that ships beside the running Host, including a packaged desktop runtime.
 * @param name - package directory under `@deepseek-ai`, such as `dsh-session`.
 * @returns the `lib/index.js` path, or undefined when this process is not that Host.
 */
function packageEntry(name) {
    const needle = join('node_modules', '@deepseek-ai', name, 'lib', 'index.js');
    const starts = [process.execPath];
    const resources = Reflect.get(process, 'resourcesPath');
    if (typeof resources === 'string')
        starts.push(resources);
    starts.push(...process.argv);
    const seen = new Set();
    for (const start of starts) {
        if (start.length === 0 || seen.has(start))
            continue;
        seen.add(start);
        const found = entryNear(start, needle);
        if (found !== undefined)
            return found;
    }
    return undefined;
}
function entryNear(start, needle) {
    let dir = start;
    for (let depth = 0; depth < 8; depth += 1) {
        const candidates = [
            join(dir, needle),
            join(dir, 'resources', 'app', 'dsh', needle),
            join(dir, 'dsh', needle),
        ];
        for (const candidate of candidates) {
            if (existsSync(candidate))
                return candidate;
        }
        const parent = dirname(dir);
        if (parent === dir)
            return undefined;
        dir = parent;
    }
    return undefined;
}
//# sourceMappingURL=host.js.map