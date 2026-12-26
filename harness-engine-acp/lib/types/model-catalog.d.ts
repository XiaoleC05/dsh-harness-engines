/** One model row derived from agy's `models.list` variants. */
export interface AgyCatalogModel {
    readonly id: string;
    readonly name: string;
    readonly default: boolean;
    readonly contextWindow?: number;
    readonly efforts: readonly string[];
    readonly defaultEffort?: string;
    readonly inputModalities: readonly ('text' | 'image')[];
}
/**
 * Derive model families from a parsed agy config document.
 * Variants such as `gemini-4-hydrogen-high` collapse into one family with efforts;
 * `models.defaultModelId` selects the default family and its default effort.
 * @param value - parsed `config.json`.
 * @returns derived rows, or undefined when the document lists no usable model.
 */
export declare function agyModelsFromConfig(value: unknown): AgyCatalogModel[] | undefined;
/**
 * Read derived models from an agy config file. The cache stores only derived rows
 * keyed by modification time and size; unreadable or partial files return undefined.
 * @param file - absolute or relative path to agy's `config.json`.
 * @returns derived rows, or undefined when the file is unavailable or has no models.
 */
export declare function readAgyCatalogFile(file: string): readonly AgyCatalogModel[] | undefined;
/**
 * Forget the cached derived catalog of one file, or all files.
 * @param file - absolute path whose cache is dropped; omission drops every entry.
 */
export declare function invalidateAgyCatalog(file?: string): void;
interface AgyDiscoveryOptions {
    /** Home directory containing `.cc-switch` and the default `.gemini` profile. */
    readonly home?: string;
}
/** CC Switch settings file holding the optional `agyConfigDir` override. */
export declare function agySwitchSettingsFile(home?: string): string;
/**
 * Normalize CC Switch's Antigravity root override like `agy_root_from_override`:
 * trim, expand `~`, and move `antigravity-cli` / `antigravity` / `config` up to their parent.
 * Relative paths stay unresolved: guessing them under the home directory would read the wrong file.
 * @param dir - raw `agyConfigDir` setting value.
 * @param home - home directory used for `~` expansion.
 * @returns an absolute shared root, or undefined when the override is blank or relative.
 */
export declare function normalizeAgyRootDir(dir: string, home?: string): string | undefined;
/**
 * Resolve the local agy config path without reading any credentials.
 * An explicit `modelCatalogFile` wins; otherwise CC Switch's normalized `agyConfigDir`
 * is authoritative (missing or relative override does not fall back). Only an absent override
 * uses the default `~/.gemini/config/config.json`. Private CC Switch provider dirs are never scanned.
 * @param configured - explicit `modelCatalogFile`, when configured.
 * @param options - home directory override for deterministic discovery.
 * @returns an existing config file path, or undefined when none is available.
 */
export declare function resolveAgyCatalogFile(configured: string | undefined, options?: AgyDiscoveryOptions): string | undefined;
/** One live ACP model row mapped onto the ACP route model shape. */
export interface AcpCatalogModel {
    readonly id: string;
    readonly name: string;
    readonly default: boolean;
    readonly contextWindow?: number;
    readonly efforts: readonly string[];
    readonly defaultEffort?: string;
    readonly inputModalities: readonly ('text' | 'image')[];
}
/** Static fallback fields used to fill facts the ACP `availableModels` rows do not carry. */
export interface AcpCatalogFallback {
    readonly id: string;
    readonly name?: string;
    readonly default?: boolean;
    readonly contextWindow?: number;
    readonly efforts?: readonly string[];
    readonly defaultEffort?: string;
    readonly inputModalities?: readonly ('text' | 'image')[];
}
/** Selector options that shape a live catalog parsed from ACP `configOptions`. */
export interface AcpCatalogOptions {
    /** ACP config option id that carries the reasoning effort for the selected model, when one is configured. */
    readonly effortOptionId?: string;
}
/** One enabled provider rule from a ZCode `provider_config.json`, with its models in configured order. */
export interface AcpCatalogProvider {
    readonly providerId: string;
    readonly models: readonly string[];
}
/** Ordered provider/model membership managed outside ACP, such as the active cc-switch ZCode configuration. */
export interface AcpCatalogSelection {
    readonly providers: readonly AcpCatalogProvider[];
}
/** Reasoning choices a single ACP `configOptions` snapshot actually advertised for its selected model. */
export interface AcpObservedReasoning {
    readonly id: string;
    readonly efforts: readonly string[];
    readonly defaultEffort?: string;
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
export declare function acpModelsFromSession(value: unknown, fallback: readonly AcpCatalogFallback[], options?: AcpCatalogOptions): AcpCatalogModel[] | undefined;
/**
 * Read the ordered model membership from a ZCode `provider_config.json` document. Enabled provider rules list
 * their models in `config.modelOrder` (display order) followed by `config.personalModelIds` (the selected set),
 * which is the same additive shape cc-switch writes when its ZCode provider is saved. Disabled rules and rules
 * without a provider id are ignored. Returns undefined when the document contains no enabled provider rule.
 * @param value - parsed `provider_config.json` value.
 * @returns provider/model membership ordered like the cc-switch model list, or undefined when not a provider config.
 */
export declare function acpCatalogSelectionFromProviderConfig(value: unknown): AcpCatalogSelection | undefined;
/**
 * Keep only the live ACP rows configured for the selected providers, in configured order. Rows are matched by the
 * exact `providerId\modelId` value the adapter accepts. Names become the configured model ids (as cc-switch lists
 * them); the first selected row is the default. Returns undefined when none of the configured models is advertised.
 * @param rows - rows derived from the ACP live snapshot.
 * @param selection - ordered provider/model membership from `acpCatalogSelectionFromProviderConfig`.
 * @returns selected rows with the first marked default, or undefined when the intersection is empty.
 */
export declare function acpModelsForSelection(rows: readonly AcpCatalogModel[], selection: AcpCatalogSelection): AcpCatalogModel[] | undefined;
/**
 * Extract the reasoning efforts an ACP `configOptions` snapshot observed for its currently selected model. These
 * adapters only report thought levels for the selected row, so engines probe each configured model once and merge the
 * observed vocabularies back into the rest of the filtered catalog.
 * @param value - raw ACP snapshot (must carry a `configOptions` array).
 * @param options - selector ids used when reading a `configOptions` snapshot.
 * @returns the selected model id with its observed efforts (an empty list when no effort choices are advertised), or
 * undefined when the snapshot has no selected model to attribute an observation to.
 */
export declare function acpObservedReasoning(value: unknown, options?: AcpCatalogOptions): AcpObservedReasoning | undefined;
/**
 * Apply reasoning vocabularies learned from earlier probes to matching catalog rows. The current probe's row already
 * carries its own observed vocabulary; rows for the other configured models receive what their own probes reported.
 * @param rows - live rows from the current ACP snapshot.
 * @param observed - learned reasoning choices keyed by full `providerId\modelId` id.
 * @returns rows with matching learned efforts and default effort applied.
 */
export declare function acpModelsWithObservedReasoning(rows: readonly AcpCatalogModel[], observed: ReadonlyMap<string, AcpObservedReasoning>): AcpCatalogModel[];
export {};
//# sourceMappingURL=model-catalog.d.ts.map