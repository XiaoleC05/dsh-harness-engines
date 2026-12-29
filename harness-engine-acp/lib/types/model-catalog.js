/**
 * Read the Antigravity/agy effective model catalog from its local config JSON.
 * Only model metadata leaves this module: credentials elsewhere in the same document
 * are never returned, cached, logged, or included in derived rows.
 * @module
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
/** Known effort suffixes used by agy model variants. */
const EFFORT_SUFFIXES = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
/** ACP agents also advertise an orchestrator built-in; the four CC Switch families are the catalog contract. */
const ACP_BUILTIN_MODEL_IDS = new Set(['gemini-pro-orchestrator']);
const MAX_CACHED_CATALOGS = 8;
const DEFAULT_AGY_CONFIG_DIR = '.gemini';
const AGY_ROOT_SUBDIRS = new Set(['antigravity-cli', 'antigravity', 'config']);
/** Derived catalogs by absolute path; raw configuration documents are never retained. */
const catalogs = new Map();
function record(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function text(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
}
function positiveInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function variantParts(raw) {
    const cut = raw.lastIndexOf('-');
    if (cut > 0) {
        const suffix = raw.slice(cut + 1).toLowerCase();
        if (EFFORT_SUFFIXES.has(suffix))
            return { id: raw.slice(0, cut), effort: suffix };
    }
    return { id: raw };
}
function displayName(id) {
    return id.split(/[-_]+/u).filter(Boolean).map(part => /^\d/u.test(part) ? part : part[0].toUpperCase() + part.slice(1)).join(' ');
}
/**
 * Derive model families from a parsed agy config document.
 * Variants such as `gemini-4-hydrogen-high` collapse into one family with efforts;
 * `models.defaultModelId` selects the default family and its default effort.
 * @param value - parsed `config.json`.
 * @returns derived rows, or undefined when the document lists no usable model.
 */
export function agyModelsFromConfig(value) {
    if (!record(value) || !record(value.models))
        return undefined;
    const list = value.models.list;
    if (!Array.isArray(list))
        return undefined;
    const defaultId = text(value.models.defaultModelId);
    const defaultVariant = defaultId === undefined ? undefined : variantParts(defaultId);
    const families = new Map();
    for (const entry of list) {
        if (!record(entry))
            continue;
        const rawId = text(entry.modelId);
        if (rawId === undefined)
            continue;
        const { id, effort } = variantParts(rawId);
        if (ACP_BUILTIN_MODEL_IDS.has(id))
            continue;
        let family = families.get(id);
        if (family === undefined) {
            family = { id, efforts: [], supportsImages: false };
            families.set(id, family);
        }
        const window = positiveInteger(entry.maxTokens);
        if (window !== undefined)
            family.contextWindow = Math.max(family.contextWindow ?? 0, window);
        if (entry.supportsImages === true)
            family.supportsImages = true;
        if (effort !== undefined) {
            if (!family.efforts.includes(effort))
                family.efforts.push(effort);
            if (defaultVariant?.id === id && defaultVariant.effort === effort)
                family.defaultEffort = effort;
        }
    }
    if (families.size === 0)
        return undefined;
    const defaultFamily = defaultVariant !== undefined && families.has(defaultVariant.id)
        ? defaultVariant.id
        : families.values().next().value.id;
    return [...families.values()].map(family => {
        const defaultEffort = family.id === defaultFamily
            ? family.defaultEffort ?? defaultVariant?.effort
            : defaultVariant?.effort;
        const supportedEffort = defaultEffort !== undefined && family.efforts.includes(defaultEffort) ? defaultEffort : undefined;
        return {
            id: family.id,
            name: displayName(family.id),
            default: family.id === defaultFamily,
            ...(family.contextWindow === undefined ? {} : { contextWindow: family.contextWindow }),
            efforts: [...family.efforts],
            ...(supportedEffort === undefined ? {} : { defaultEffort: supportedEffort }),
            inputModalities: family.supportsImages ? ['text', 'image'] : ['text'],
        };
    });
}
/**
 * Read derived models from an agy config file. The cache stores only derived rows
 * keyed by modification time and size; unreadable or partial files return undefined.
 * @param file - absolute or relative path to agy's `config.json`.
 * @returns derived rows, or undefined when the file is unavailable or has no models.
 */
export function readAgyCatalogFile(file) {
    try {
        const stats = statSync(file);
        const cached = catalogs.get(file);
        if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size)
            return cached.value;
        const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
        const value = agyModelsFromConfig(parsed);
        if (catalogs.size >= MAX_CACHED_CATALOGS) {
            const oldest = catalogs.keys().next();
            if (oldest.done !== true)
                catalogs.delete(oldest.value);
        }
        catalogs.set(file, { mtimeMs: stats.mtimeMs, size: stats.size, value });
        return value;
    }
    catch {
        catalogs.delete(file);
        return undefined;
    }
}
/**
 * Forget the cached derived catalog of one file, or all files.
 * @param file - absolute path whose cache is dropped; omission drops every entry.
 */
export function invalidateAgyCatalog(file) {
    if (file === undefined)
        catalogs.clear();
    else
        catalogs.delete(file);
}
function expandHome(dir, home) {
    if (dir === '~')
        return home;
    if (dir.startsWith('~/') || dir.startsWith('~\\')) {
        return dir.slice(2).split(/[\\/]+/u).filter(Boolean).reduce((path, part) => join(path, part), home);
    }
    return dir;
}
/** CC Switch settings file holding the optional `agyConfigDir` override. */
export function agySwitchSettingsFile(home = homedir()) {
    return join(home, '.cc-switch', 'settings.json');
}
/**
 * Normalize CC Switch's Antigravity root override like `agy_root_from_override`:
 * trim, expand `~`, and move `antigravity-cli` / `antigravity` / `config` up to their parent.
 * Relative paths stay unresolved: guessing them under the home directory would read the wrong file.
 * @param dir - raw `agyConfigDir` setting value.
 * @param home - home directory used for `~` expansion.
 * @returns an absolute shared root, or undefined when the override is blank or relative.
 */
export function normalizeAgyRootDir(dir, home = homedir()) {
    const trimmed = dir.trim();
    if (trimmed.length === 0)
        return undefined;
    const expanded = expandHome(trimmed, home);
    if (!isAbsolute(expanded))
        return undefined;
    const normalized = normalize(expanded);
    if (!AGY_ROOT_SUBDIRS.has(basename(normalized)))
        return normalized;
    const parent = dirname(normalized);
    return parent === normalized ? normalized : parent;
}
/**
 * Resolve the local agy config path without reading any credentials.
 * An explicit `modelCatalogFile` wins; otherwise CC Switch's normalized `agyConfigDir`
 * is authoritative (missing or relative override does not fall back). Only an absent override
 * uses the default `~/.gemini/config/config.json`. Private CC Switch provider dirs are never scanned.
 * @param configured - explicit `modelCatalogFile`, when configured.
 * @param options - home directory override for deterministic discovery.
 * @returns an existing config file path, or undefined when none is available.
 */
export function resolveAgyCatalogFile(configured, options = {}) {
    if (configured !== undefined)
        return isAbsolute(configured) ? configured : resolve(configured);
    const home = options.home ?? homedir();
    let override;
    try {
        const parsed = JSON.parse(readFileSync(agySwitchSettingsFile(home), 'utf8').replace(/^\uFEFF/u, ''));
        if (record(parsed))
            override = text(parsed.agyConfigDir);
    }
    catch {
        // Missing or malformed CC Switch settings mean no override; use the default agy profile.
    }
    if (override !== undefined) {
        const root = normalizeAgyRootDir(override, home);
        if (root === undefined)
            return undefined;
        const candidate = join(root, 'config', 'config.json');
        return existsSync(candidate) ? candidate : undefined;
    }
    const fallback = join(home, DEFAULT_AGY_CONFIG_DIR, 'config', 'config.json');
    return existsSync(fallback) ? fallback : undefined;
}
/**
 * Normalize a live ACP catalog into route rows. `value` is either the `models` object advertised by
 * session/new / resume / load, or `{ configOptions }` captured after startup model selection from agents (such as ZCode)
 * that publish their model directory only as a `configOptions` model selector.
 * @param value - raw ACP `models` object or a `configOptions` snapshot wrapper.
 * @param fallback - configured route rows used for policy and unchanged defaults.
 * @param options - selector ids used when reading a `configOptions` snapshot.
 * @returns normalized rows, or undefined when the agent advertised no usable model.
 */
export function acpModelsFromSession(value, fallback, options = {}) {
    if (!record(value))
        return undefined;
    if (Array.isArray(value.availableModels))
        return acpModelsFromAvailable(value.availableModels, fallback, text(value.currentModelId));
    if (Array.isArray(value.configOptions))
        return acpModelsFromConfigOptions(value.configOptions, fallback, options);
    return undefined;
}
/**
 * Read the ordered model membership from a ZCode `provider_config.json` document. Enabled provider rules list
 * their models in `config.modelOrder` (display order) followed by `config.personalModelIds` (the selected set),
 * which is the same additive shape cc-switch writes when its ZCode provider is saved. Disabled rules and rules
 * without a provider id are ignored. Returns undefined when the document contains no enabled provider rule.
 * @param value - parsed `provider_config.json` value.
 * @returns provider/model membership ordered like the cc-switch model list, or undefined when not a provider config.
 */
export function acpCatalogSelectionFromProviderConfig(value) {
    if (!record(value) || !record(value.config))
        return undefined;
    const ruleContainer = record(value.config.providerConfigRules) ? value.config.providerConfigRules : undefined;
    if (ruleContainer === undefined || !Array.isArray(ruleContainer.providerRules))
        return undefined;
    const providers = [];
    const seenProviders = new Set();
    for (const raw of ruleContainer.providerRules) {
        if (!record(raw) || raw.enabled === false)
            continue;
        const providerId = text(raw.providerId);
        if (providerId === undefined || seenProviders.has(providerId))
            continue;
        const config = record(raw.config) ? raw.config : undefined;
        const models = [];
        const seenModels = new Set();
        for (const key of ['modelOrder', 'personalModelIds']) {
            const list = config?.[key];
            if (!Array.isArray(list))
                continue;
            for (const entry of list) {
                const modelId = text(entry);
                if (modelId === undefined || seenModels.has(modelId))
                    continue;
                seenModels.add(modelId);
                models.push(modelId);
            }
        }
        seenProviders.add(providerId);
        providers.push({ providerId, models });
    }
    return providers.length > 0 ? { providers } : undefined;
}
/**
 * Keep only the live ACP rows configured for the selected providers, in configured order. Rows are matched by the
 * exact `providerId\modelId` value the adapter accepts. Names become the configured model ids (as cc-switch lists
 * them); the first selected row is the default. Returns undefined when none of the configured models is advertised.
 * @param rows - rows derived from the ACP live snapshot.
 * @param selection - ordered provider/model membership from `acpCatalogSelectionFromProviderConfig`.
 * @returns selected rows with the first marked default, or undefined when the intersection is empty.
 */
export function acpModelsForSelection(rows, selection) {
    const advertised = new Map(rows.map(row => [row.id, row]));
    const selected = [];
    const seen = new Set();
    for (const provider of selection.providers) {
        for (const modelId of provider.models) {
            const id = provider.providerId + '\\' + modelId;
            if (seen.has(id))
                continue;
            const row = advertised.get(id);
            if (row === undefined)
                continue;
            seen.add(id);
            selected.push({ ...row, name: modelId, default: false });
        }
    }
    if (selected.length === 0)
        return undefined;
    return selected.map((row, index) => ({ ...row, default: index === 0 }));
}
/**
 * Normalize an ACP catalog from session/new or session/load into route rows.
 * MiniMax's extension carries per-model context and effort metadata under `_meta['minimax-code/model']`;
 * when it advertises `custom_provider:*` entries (CC Switch configured providers), only those rows are returned so
 * built-in MiniMax models do not pollute the CC Switch-configured list. Unknown models inherit effort, effort default,
 * context, and modality policy from the route's static rows.
 * @param availableModels - advertised `availableModels` rows.
 * @param fallback - configured route rows used for policy and unchanged defaults.
 * @param current - advertised `currentModelId`.
 * @returns normalized rows, or undefined when the agent advertised no usable model.
 */
function acpModelsFromAvailable(availableModels, fallback, current) {
    const policy = fallback.find(model => model.default === true) ?? fallback[0];
    const parsed = [];
    const seen = new Set();
    for (const raw of availableModels) {
        if (!record(raw))
            continue;
        const id = text(raw.modelId);
        if (id === undefined || seen.has(id))
            continue;
        seen.add(id);
        const known = fallback.find(model => model.id === id);
        const meta = record(raw._meta) && record(raw._meta['minimax-code/model']) ? raw._meta['minimax-code/model'] : undefined;
        const thinking = meta !== undefined && record(meta.thinking) ? meta.thinking : undefined;
        const providerId = text(meta?.providerId);
        const customProvider = providerId?.startsWith('custom_provider:') === true;
        const advertisedEfforts = Array.isArray(thinking?.effortOptions)
            ? thinking.effortOptions.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
            : [];
        // Custom-provider models expose no thinkingEffort config option: ACP drops it after selecting one.
        // Do not inherit the route's built-in effort policy for them or DSH offers values the CLI rejects.
        const inheritedEfforts = customProvider ? [] : (known?.efforts ?? policy?.efforts ?? []);
        const efforts = [...new Set(advertisedEfforts.length > 0 ? advertisedEfforts : inheritedEfforts)];
        const preferredEffort = text(thinking?.defaultEffort) ?? known?.defaultEffort ?? policy?.defaultEffort;
        const defaultEffort = preferredEffort !== undefined && efforts.includes(preferredEffort) ? preferredEffort : undefined;
        const contextWindow = positiveInteger(meta?.contextLimit) ?? known?.contextWindow ?? policy?.contextWindow;
        const inputModalities = [...(known?.inputModalities ?? policy?.inputModalities ?? ['text'])];
        parsed.push({
            row: {
                id,
                name: text(raw.name) ?? known?.name ?? id,
                ...contextWindow === undefined ? {} : { contextWindow },
                efforts,
                ...defaultEffort === undefined ? {} : { defaultEffort },
                inputModalities,
            },
            ...providerId === undefined ? {} : { providerId },
        });
    }
    const customRows = parsed.filter(entry => entry.providerId?.startsWith('custom_provider:') === true);
    const rows = (customRows.length > 0 ? customRows : parsed).map(entry => entry.row);
    if (rows.length === 0)
        return undefined;
    const previousDefault = fallback.find(model => model.default === true)?.id;
    const suffixOf = (id) => id.slice(id.lastIndexOf('/') + 1).replace(/#.*$/u, '');
    let defaultId;
    if (current !== undefined && rows.some(row => row.id === current))
        defaultId = current;
    else if (previousDefault !== undefined && rows.some(row => row.id === previousDefault))
        defaultId = previousDefault;
    else
        defaultId = rows.find(row => suffixOf(row.id) === suffixOf(current ?? previousDefault ?? ''))?.id;
    defaultId ??= rows[0].id;
    return rows.map(row => ({ ...row, default: row.id === defaultId }));
}
/** Flatten a select config option's choices, including ACP grouped option lists, preserving advertised order. */
function selectChoices(option) {
    if (!record(option) || option.type !== 'select' || !Array.isArray(option.options))
        return [];
    const choices = [];
    const append = (item) => {
        if (!record(item))
            return;
        const value = text(item.value);
        if (value === undefined)
            return;
        choices.push({ value, name: text(item.name) ?? value });
    };
    for (const item of option.options) {
        if (record(item) && Array.isArray(item.options)) {
            for (const nested of item.options)
                append(nested);
            continue;
        }
        append(item);
    }
    return choices;
}
/**
 * Read effort values from a thought_level selector. Kimi Code can carry a previous on/off toggle's `on` value into
 * a concrete effort selector right after switching models (e.g. `[low, high, max, on]`); drop that transient boolean
 * when concrete levels exist, while keeping genuine on/off-only toggles intact.
 */
function effortValues(option) {
    const values = [...new Set(selectChoices(option).map(choice => choice.value))];
    if (values.every(value => value === 'on' || value === 'off'))
        return values;
    return values.filter(value => value !== 'on');
}
/**
 * Extract the reasoning efforts an ACP `configOptions` snapshot observed for its currently selected model. These
 * adapters only report thought levels for the selected row, so engines probe each configured model once and merge the
 * observed vocabularies back into the rest of the filtered catalog.
 * @param value - raw ACP snapshot (must carry a `configOptions` array).
 * @param options - selector ids used when reading a `configOptions` snapshot.
 * @returns the selected model id with its observed efforts (an empty list when no effort choices are advertised), or
 * undefined when the snapshot has no selected model to attribute an observation to.
 */
export function acpObservedReasoning(value, options = {}) {
    if (!record(value) || !Array.isArray(value.configOptions))
        return undefined;
    const declared = value.configOptions.filter(record);
    const modelOption = declared.find(option => option.category === 'model') ?? declared.find(option => option.id === 'model');
    const id = modelOption === undefined ? undefined : text(modelOption.currentValue);
    if (id === undefined)
        return undefined;
    const effortOption = options.effortOptionId === undefined
        ? declared.find(option => option.category === 'thought_level')
        : declared.find(option => option.id === options.effortOptionId);
    const efforts = effortValues(effortOption);
    if (efforts.length === 0)
        return { id, efforts: [] };
    const observedDefault = text(effortOption?.currentValue);
    const defaultEffort = observedDefault !== undefined && efforts.includes(observedDefault) ? observedDefault : undefined;
    return {
        id,
        efforts,
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
    };
}
/**
 * Apply reasoning vocabularies learned from earlier probes to matching catalog rows. The current probe's row already
 * carries its own observed vocabulary; rows for the other configured models receive what their own probes reported.
 * @param rows - live rows from the current ACP snapshot.
 * @param observed - learned reasoning choices keyed by full `providerId\modelId` id.
 * @returns rows with matching learned efforts and default effort applied.
 */
export function acpModelsWithObservedReasoning(rows, observed) {
    return rows.map(row => {
        const learned = observed.get(row.id);
        if (learned === undefined)
            return row;
        const { defaultEffort: _discarded, ...rest } = row;
        return {
            ...rest,
            efforts: [...learned.efforts],
            ...(learned.defaultEffort === undefined ? {} : { defaultEffort: learned.defaultEffort }),
        };
    });
}
/**
 * Derive route rows from an ACP `configOptions` snapshot. Some adapters (ZCode 0.91.0) never publish
 * `models.availableModels`: the complete directory appears only in the model selector echoed after the session has been
 * materialized. Only the currently selected model has observed effort choices; other unknown rows declare no effort so
 * DSH never sends a level the model does not accept. Static rows still supply names, context, modality, and effort policy.
 */
function acpModelsFromConfigOptions(options, fallback, catalogOptions) {
    const declared = options.filter(record);
    const modelOption = declared.find(option => option.category === 'model') ?? declared.find(option => option.id === 'model');
    const choices = selectChoices(modelOption);
    if (choices.length === 0)
        return undefined;
    const policy = fallback.find(model => model.default === true) ?? fallback[0];
    const current = modelOption === undefined ? undefined : text(modelOption.currentValue);
    const effortOption = catalogOptions.effortOptionId === undefined
        ? declared.find(option => option.category === 'thought_level')
        : declared.find(option => option.id === catalogOptions.effortOptionId);
    const observedEfforts = effortValues(effortOption);
    const observedDefault = text(effortOption?.currentValue);
    const rows = [];
    const seen = new Set();
    for (const choice of choices) {
        if (seen.has(choice.value))
            continue;
        seen.add(choice.value);
        const known = fallback.find(model => model.id === choice.value);
        // Effort options follow the selected model: they describe only the row that is current in this snapshot.
        const observed = choice.value === current && observedEfforts.length > 0;
        const efforts = observed ? observedEfforts : [...known?.efforts ?? []];
        const preferredEffort = observed && observedDefault !== undefined && efforts.includes(observedDefault)
            ? observedDefault
            : known?.defaultEffort;
        const defaultEffort = preferredEffort !== undefined && efforts.includes(preferredEffort) ? preferredEffort : undefined;
        // Context follows the same exact-row-then-default-policy precedence as modalities. ZCode advertises a single
        // shared context window through the route's default row; dropping the policy fallback made every live row windowless.
        const contextWindow = known?.contextWindow ?? policy?.contextWindow;
        rows.push({
            id: choice.value,
            name: choice.name,
            default: false,
            ...contextWindow === undefined ? {} : { contextWindow },
            efforts,
            ...defaultEffort === undefined ? {} : { defaultEffort },
            inputModalities: [...known?.inputModalities ?? policy?.inputModalities ?? ['text']],
        });
    }
    const previousDefault = policy?.id;
    let defaultId;
    if (current !== undefined && rows.some(row => row.id === current))
        defaultId = current;
    else if (previousDefault !== undefined && rows.some(row => row.id === previousDefault))
        defaultId = previousDefault;
    defaultId ??= rows[0].id;
    return rows.map(row => ({ ...row, default: row.id === defaultId }));
}
//# sourceMappingURL=model-catalog.js.map