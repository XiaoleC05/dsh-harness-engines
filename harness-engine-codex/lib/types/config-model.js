/**
 * Read only model metadata from Codex settings and model catalogs. Never retain
 * the raw TOML (provider credentials) or catalog prompts in the file cache.
 * @module
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'smol-toml';
const configs = new Map();
const catalogs = new Map();
export function invalidateCodexConfig(file) {
    for (const cache of [configs, catalogs]) {
        if (file === undefined)
            cache.clear();
        else
            cache.delete(file);
    }
}
function readCached(file, cache, decode) {
    try {
        const { mtimeMs, size } = statSync(file);
        const cached = cache.get(file);
        if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size)
            return cached.value;
        const value = decode(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
        if (cache.size >= 8) {
            const oldest = cache.keys().next();
            if (!oldest.done)
                cache.delete(oldest.value);
        }
        cache.set(file, { mtimeMs, size, value });
        return value;
    }
    catch {
        // A missing file or a partial write leaves other model sources available.
        cache.delete(file);
        return undefined;
    }
}
function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value) {
    if (typeof value !== 'string')
        return undefined;
    return value.trim() || undefined;
}
function positiveNumber(value) {
    const number = typeof value === 'string' && /^[1-9](?:_?\d)*$/u.test(value) ? Number(value.replaceAll('_', '')) : value;
    return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
function configModel(settings) {
    const id = text(settings.model);
    if (id === undefined)
        return undefined;
    const contextWindow = positiveNumber(settings.model_context_window);
    const effort = text(settings.model_reasoning_effort);
    return { id, ...contextWindow === undefined ? {} : { contextWindow }, ...effort === undefined ? {} : { effort } };
}
function configModels(source) {
    let settings;
    try {
        settings = parse(source);
    }
    catch (error) {
        // Older profiles accepted an unquoted model id. Keep that narrow compatibility.
        const quoted = source.replace(/^([ \t]*model[ \t]*=[ \t]*)([a-zA-Z][\w./:-]*)(?=[ \t]*(?:#|$))/gmu, '$1"$2"');
        if (source === quoted)
            throw error;
        settings = parse(quoted);
    }
    const profiles = record(settings.profiles) ? settings.profiles : {};
    const selected = text(settings.profile);
    const active = selected === undefined ? undefined : profiles[selected];
    const primary = configModel(record(active) ? { ...settings, ...active } : settings);
    const catalogFile = (record(active) ? text(active.model_catalog_json) : undefined) ?? text(settings.model_catalog_json);
    const models = new Map();
    for (const candidate of [primary, configModel(settings), ...Object.values(profiles).filter(record).map(configModel)]) {
        if (candidate && !models.has(candidate.id))
            models.set(candidate.id, candidate);
    }
    return { models, ...primary && { primary }, ...catalogFile && { catalogFile } };
}
export function codexModelFromConfig(source) {
    try {
        const { primary, catalogFile } = configModels(source);
        return primary && { ...primary, ...catalogFile && { catalogFile } };
    }
    catch {
        return undefined;
    }
}
export function readCodexModels(file) {
    return readCached(file, configs, source => {
        const found = configModels(source);
        return found.catalogFile ? { ...found, catalogFile: resolve(dirname(file), found.catalogFile) } : found;
    });
}
export function readCodexConfigFile(file) {
    const found = readCodexModels(file);
    return found?.primary && { ...found.primary, ...found.catalogFile && { catalogFile: found.catalogFile } };
}
function catalogEntries(value) {
    const models = record(value) ? value.models : value;
    const entries = new Map();
    if (!Array.isArray(models))
        return entries;
    for (const row of models) {
        if (!record(row))
            continue;
        const id = text(row.slug) ?? text(row.id);
        if (id === undefined || entries.has(id))
            continue;
        const name = text(row.display_name) ?? text(row.name);
        const efforts = [];
        if (Array.isArray(row.supported_reasoning_levels)) {
            for (const level of row.supported_reasoning_levels) {
                const effort = record(level) ? text(level.effort) : undefined;
                if (effort && !efforts.includes(effort))
                    efforts.push(effort);
            }
        }
        const preferred = text(row.default_reasoning_level);
        const contextWindow = Math.max(positiveNumber(row.context_window) ?? 0, positiveNumber(row.max_context_window) ?? 0);
        const inputModalities = Array.isArray(row.input_modalities)
            ? row.input_modalities.filter((input) => input === 'text' || input === 'image')
            : [];
        entries.set(id, {
            efforts,
            hidden: row.visibility === 'hide' || row.visibility === 'hidden' || row.hidden === true,
            ...name && { name },
            ...preferred && efforts.includes(preferred) && { defaultEffort: preferred },
            ...contextWindow > 0 && { contextWindow },
            ...inputModalities.length > 0 && { inputModalities },
        });
    }
    return entries;
}
export function readCodexCatalog(file) {
    return readCached(file, catalogs, source => catalogEntries(JSON.parse(source)));
}
function metadata(entry) {
    if (!entry || (entry.efforts.length === 0 && entry.contextWindow === undefined))
        return undefined;
    const { efforts, defaultEffort, contextWindow } = entry;
    return { efforts, ...defaultEffort && { defaultEffort }, ...contextWindow && { contextWindow } };
}
export function codexCatalogModel(value, modelId) {
    return metadata(catalogEntries(value).get(modelId));
}
export function readCodexCatalogModel(file, modelId) {
    return metadata(readCodexCatalog(file)?.get(modelId));
}
//# sourceMappingURL=config-model.js.map