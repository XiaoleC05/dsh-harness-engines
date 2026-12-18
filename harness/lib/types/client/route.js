/**
 * Engine row selection and the session header summary.
 * The native id matches `NATIVE_ENGINE_ID` in the host plugin.
 * @module
 */
/** Engine id of the native DeepSeek Agent loop. */
export const NATIVE_ENGINE_ID = 'deepseek-harness';
export { formatContextWindow, formatTokenCount } from "../context-window.js";
/** Pane key of the engine list inside the composer model menu. */
export const ENGINE_PANE_KEY = 'harness-engine';
/** Older model catalog responses carry the route's context limit only in its selector badge. */
export function contextWindowOf(model) {
    const capacity = model?.contextWindow;
    if (capacity !== undefined && Number.isSafeInteger(capacity) && capacity > 0)
        return capacity;
    const badge = model?.badge;
    if (badge?.tone !== 'neutral' || typeof badge.text !== 'string')
        return undefined;
    const match = /^([1-9]\d*)(K|M| tokens)$/u.exec(badge.text.trim());
    if (match === null)
        return undefined;
    const tokens = Number(match[1]) * (match[2] === 'M' ? 1_000_000 : match[2] === 'K' ? 1_000 : 1);
    return Number.isSafeInteger(tokens) ? tokens : undefined;
}
/**
 * The engine whose provider matches the selection, or the native row.
 * @param engines - roster from `harnessEngines`.
 * @param provider - current selection provider, when one exists.
 * @returns the active engine, or undefined when the roster has no native row and no provider match.
 */
export function activeEngine(engines, provider) {
    const external = engines.find(engine => engine.id !== NATIVE_ENGINE_ID && provider !== undefined && providersOf(engine).includes(provider));
    return external ?? engines.find(engine => engine.id === NATIVE_ENGINE_ID);
}
function providersOf(engine) {
    return engine.providers ?? (engine.provider === '' ? [] : [engine.provider]);
}
/**
 * Join engine lists without dropping a live row while a cached catalog lags behind.
 * Later lists override field values for the same engine id.
 * @param lists - engine lists in increasing freshness order.
 * @returns unique engines in first-seen order.
 */
export function mergeEngineChoices(...lists) {
    const merged = [];
    const positions = new Map();
    for (const list of lists) {
        for (const engine of list ?? []) {
            const position = positions.get(engine.id);
            if (position === undefined) {
                positions.set(engine.id, merged.length);
                merged.push(engine);
            }
            else {
                merged[position] = engine;
            }
        }
    }
    return merged;
}
/**
 * Provider ids the model menu lists for the active engine.
 * DeepSeek Harness lists every group that no external engine owns.
 * @param engines - roster from `harnessEngines`, or undefined before that projection arrives.
 * @param provider - current selection provider, when one exists.
 * @param groups - catalog groups in catalog order.
 * @returns the provider ids to list, or null when the roster does not limit the menu.
 */
export function visibleProviderIds(engines, provider, groups) {
    if (engines === undefined || engines.length === 0)
        return null;
    const external = engines.filter(entry => entry.id !== NATIVE_ENGINE_ID && entry.provider !== '');
    const active = activeEngine(engines, provider);
    if (active === undefined)
        return null;
    if (active.id === NATIVE_ENGINE_ID || active.provider === '') {
        const owned = new Set(external.flatMap(providersOf));
        return groups.filter(group => !owned.has(group.id)).map(group => group.id);
    }
    return providersOf(active);
}
/**
 * Parse a `harnessEngines` snapshot into engine rows.
 * @param value - the projection snapshot, which is undefined before the host publishes it.
 * @returns the rows, or undefined when the snapshot is absent or malformed.
 */
export function engineChoices(value) {
    if (typeof value !== 'object' || value === null)
        return undefined;
    const engines = Reflect.get(value, 'engines');
    if (!Array.isArray(engines))
        return undefined;
    const rows = [];
    for (const entry of engines) {
        if (typeof entry !== 'object' || entry === null)
            return undefined;
        const id = Reflect.get(entry, 'id');
        const name = Reflect.get(entry, 'name');
        const provider = Reflect.get(entry, 'provider');
        const providers = Reflect.get(entry, 'providers');
        const model = Reflect.get(entry, 'model');
        const reasoningEffort = Reflect.get(entry, 'reasoningEffort');
        if (typeof id !== 'string' || typeof name !== 'string' || typeof provider !== 'string' || typeof model !== 'string') {
            return undefined;
        }
        if (reasoningEffort !== undefined && typeof reasoningEffort !== 'string')
            return undefined;
        if (providers !== undefined && (!Array.isArray(providers) || !providers.every(item => typeof item === 'string' && item.length > 0)
            || !providers.includes(provider)))
            return undefined;
        rows.push({
            id,
            name,
            provider,
            ...providers === undefined ? {} : { providers },
            model,
            ...typeof reasoningEffort === 'string' ? { reasoningEffort } : {},
        });
    }
    return rows;
}
/**
 * Whether `current` is one of the models the engine's catalog group lists.
 * A group the catalog has not loaded yet counts as a match for that provider.
 * @param engine - the chosen row.
 * @param current - the selection already shown, or null.
 * @param groups - catalog groups.
 * @returns whether the selection stays when that engine is chosen.
 */
function modelOnEngine(engine, current, groups) {
    if (current === null || !providersOf(engine).includes(current.provider))
        return false;
    const group = groups.find(entry => entry.id === current.provider);
    return group === undefined || group.models.some(model => model.id === current.model);
}
/**
 * The model selection recorded when an engine row is chosen.
 * A model the chosen engine already lists stays selected. Any other current model
 * becomes that engine's default. A native row with no configured model keeps a
 * selection that belongs to no engine, and otherwise selects the first catalog
 * model that belongs to no engine.
 * @param engine - the chosen row.
 * @param engines - the full roster.
 * @param current - the selection already shown, or null.
 * @param groups - catalog groups used for the native fallback and the engine's own models.
 * @returns close when the choice is already selected, none when no fallback model exists, or the selection to record.
 */
export function pickEngine(engine, engines, current, groups) {
    if (engine.provider !== '') {
        if (modelOnEngine(engine, current, groups))
            return { action: 'close' };
        return {
            action: 'select',
            selection: {
                provider: engine.provider,
                model: engine.model,
                ...engine.reasoningEffort === undefined ? {} : { reasoningEffort: engine.reasoningEffort },
            },
        };
    }
    const owned = new Set(engines.filter(entry => entry.id !== NATIVE_ENGINE_ID).flatMap(providersOf));
    if (current !== null && !owned.has(current.provider))
        return { action: 'close' };
    const group = groups.find(entry => !owned.has(entry.id) && entry.models.length > 0);
    const model = group?.models[0];
    if (group === undefined || model === undefined)
        return { action: 'none' };
    return { action: 'select', selection: { provider: group.id, model: model.id } };
}
/**
 * Resolve the display names of the current engine, model, and effort.
 * @param input - roster, selection, and catalog groups.
 * @returns the parts, or undefined before a selection exists.
 */
export function routeDetails(input) {
    if (input.selection === null)
        return undefined;
    const selection = input.selection;
    const model = input.groups.find(group => group.id === selection.provider)
        ?.models.find(entry => entry.id === selection.model);
    const effortId = selection.reasoningEffort ?? model?.reasoning?.defaultEffort;
    const effortName = effortId === undefined
        ? undefined
        : model?.reasoning?.efforts.find(level => level.id === effortId)?.name ?? effortId;
    const active = activeEngine(input.engines ?? [], selection.provider);
    return {
        ...active === undefined ? {} : { engine: active.name },
        model: model?.name ?? selection.model,
        ...effortName === undefined ? {} : { effort: effortName },
    };
}
/**
 * Header text for the current engine, model, and effort.
 * @param input - roster, selection, and catalog groups.
 * @returns `Engine · Model · effort`, or undefined before a selection exists.
 */
export function routeSummary(input) {
    const details = routeDetails(input);
    if (details === undefined)
        return undefined;
    return [
        ...details.engine === undefined ? [] : [details.engine],
        details.model,
        ...details.effort === undefined ? [] : [details.effort],
    ].join(' · ');
}
//# sourceMappingURL=route.js.map