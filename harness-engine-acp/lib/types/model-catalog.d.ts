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
/**
 * Normalize an ACP `models` catalog from session/new or session/load into route rows.
 * MiniMax's extension carries per-model context and effort metadata under `_meta['minimax-code/model']`;
 * when it advertises `custom_provider:*` entries (CC Switch configured providers), only those rows are returned so
 * built-in MiniMax models do not pollute the CC Switch-configured list. Unknown models inherit effort, effort default,
 * context, and modality policy from the route's static rows.
 * @param value - raw ACP `models` object.
 * @param fallback - configured route rows used for policy and unchanged defaults.
 * @returns normalized rows, or undefined when the agent advertised no usable model.
 */
export declare function acpModelsFromSession(value: unknown, fallback: readonly AcpCatalogFallback[]): AcpCatalogModel[] | undefined;
export {};
//# sourceMappingURL=model-catalog.d.ts.map