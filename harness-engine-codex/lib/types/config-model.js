/**
 * Codex model catalog read from a shared `config.toml`.
 * Only the top-level `model` field, before the first table, is a catalog id.
 * The reader never starts the CLI and does not return other fields.
 * @module
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
/** Most cached files kept; one process reads a handful of config and catalog paths. */
const MAX_CACHED_FILES = 8;
/**
 * File contents by absolute path. The catalog is read on every model query (selection, roster,
 * resolution), so each file is read and parsed once per change instead of once per query.
 */
const texts = new Map();
const documents = new Map();
/**
 * Forget the cached contents of one file, or of every file.
 * @param file - absolute path whose entry is dropped; omission drops all.
 */
export function invalidateCodexConfig(file) {
    if (file === undefined) {
        texts.clear();
        documents.clear();
        return;
    }
    texts.delete(file);
    documents.delete(file);
}
/** Read one file, reusing the text while its modification time and size are unchanged. */
function readText(file) {
    try {
        const stats = statSync(file);
        const cached = texts.get(file);
        if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size)
            return cached.text;
        const text = readFileSync(file, 'utf8');
        if (texts.size >= MAX_CACHED_FILES) {
            const oldest = texts.keys().next();
            if (oldest.done !== true)
                texts.delete(oldest.value);
        }
        texts.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, text });
        return text;
    }
    catch (error) {
        // A missing file or a partial write keeps the route's models.
        void error;
        texts.delete(file);
        return undefined;
    }
}
/** Read and parse one JSON file, reusing the document while the file is unchanged. */
function readDocument(file) {
    try {
        const stats = statSync(file);
        const cached = documents.get(file);
        if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size)
            return cached.value;
        const value = JSON.parse(readFileSync(file, 'utf8'));
        if (documents.size >= MAX_CACHED_FILES) {
            const oldest = documents.keys().next();
            if (oldest.done !== true)
                documents.delete(oldest.value);
        }
        documents.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, value });
        return value;
    }
    catch (error) {
        // A missing catalog or a partial write keeps the route's efforts.
        void error;
        documents.delete(file);
        return undefined;
    }
}
/**
 * Read the top-level model from Codex config text.
 * Lines inside `[tables]` are ignored, so provider credentials there are not catalog fields.
 * @param text - `config.toml` text.
 * @returns the model, or undefined when no top-level `model` is set.
 */
export function codexModelFromConfig(text) {
    let id;
    let contextWindow;
    let effort;
    let catalogFile;
    for (const line of text.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('['))
            break;
        if (trimmed.length === 0 || trimmed.startsWith('#'))
            continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0)
            continue;
        const key = trimmed.slice(0, eq).trim();
        const raw = trimmed.slice(eq + 1).trim();
        if (key === 'model')
            id = scalar(raw);
        else if (key === 'model_context_window')
            contextWindow = positiveInteger(scalar(raw));
        else if (key === 'model_reasoning_effort')
            effort = scalar(raw);
        else if (key === 'model_catalog_json')
            catalogFile = scalar(raw);
    }
    if (id === undefined)
        return undefined;
    return {
        id,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...effort === undefined ? {} : { effort },
        ...catalogFile === undefined ? {} : { catalogFile },
    };
}
/**
 * Read one model's advertised efforts from a CC Switch Codex catalog document.
 * @param value - parsed catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts and context window, or undefined when neither is available.
 */
export function codexCatalogModel(value, modelId) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const models = Reflect.get(value, 'models');
    if (!Array.isArray(models))
        return undefined;
    const row = models.find(item => {
        if (typeof item !== 'object' || item === null)
            return false;
        return Reflect.get(item, 'slug') === modelId || Reflect.get(item, 'id') === modelId;
    });
    if (typeof row !== 'object' || row === null)
        return undefined;
    const levels = Reflect.get(row, 'supported_reasoning_levels');
    const efforts = [];
    if (Array.isArray(levels)) {
        for (const level of levels) {
            if (typeof level !== 'object' || level === null)
                continue;
            const effort = text(Reflect.get(level, 'effort'));
            if (effort !== undefined && !efforts.includes(effort))
                efforts.push(effort);
        }
    }
    const preferred = text(Reflect.get(row, 'default_reasoning_level'));
    const contextWindow = widest(positiveNumber(Reflect.get(row, 'context_window')), positiveNumber(Reflect.get(row, 'max_context_window')));
    if (efforts.length === 0 && contextWindow === undefined)
        return undefined;
    return {
        efforts,
        ...preferred !== undefined && efforts.includes(preferred) ? { defaultEffort: preferred } : {},
        ...contextWindow === undefined ? {} : { contextWindow },
    };
}
/**
 * Read one model's advertised efforts from a CC Switch catalog file.
 * @param file - absolute or relative path of the catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts, or undefined when the file is missing, invalid, or has no matching row.
 */
export function readCodexCatalogModel(file, modelId) {
    const parsed = readDocument(file);
    return parsed === undefined ? undefined : codexCatalogModel(parsed, modelId);
}
/**
 * Read the top-level model from a Codex `config.toml` file.
 * @param file - absolute or relative path of `config.toml`.
 * @returns the model, or undefined when the file is missing, unreadable, or has no top-level model.
 */
export function readCodexConfigFile(file) {
    const text = readText(file);
    if (text === undefined)
        return undefined;
    const found = codexModelFromConfig(text);
    if (found?.catalogFile === undefined)
        return found;
    const catalogFile = isAbsolute(found.catalogFile) ? found.catalogFile : resolve(dirname(file), found.catalogFile);
    return { ...found, catalogFile };
}
function scalar(raw) {
    if (raw.startsWith('\'')) {
        const end = raw.indexOf('\'', 1);
        if (end <= 1)
            return undefined;
        return raw.slice(1, end);
    }
    if (raw.startsWith('"')) {
        let value = '';
        for (let i = 1; i < raw.length; i += 1) {
            const char = raw[i];
            if (char === '\\') {
                const next = raw[i + 1];
                if (next === undefined)
                    return undefined;
                value += next;
                i += 1;
                continue;
            }
            if (char === '"')
                return value.length === 0 ? undefined : value;
            value += char;
        }
        return undefined;
    }
    const bare = raw.split(/\s+/u)[0] ?? '';
    const cleaned = bare.startsWith('#') ? '' : bare;
    return cleaned.length === 0 ? undefined : cleaned;
}
function positiveInteger(value) {
    if (value === undefined || !/^[1-9](?:_?\d)*$/u.test(value))
        return undefined;
    const parsed = Number(value.replaceAll('_', ''));
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
function positiveNumber(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
        return value;
    return typeof value === 'string' ? positiveInteger(value) : undefined;
}
function text(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}
function widest(...values) {
    let best;
    for (const value of values) {
        if (value !== undefined && (best === undefined || value > best))
            best = value;
    }
    return best;
}
//# sourceMappingURL=config-model.js.map