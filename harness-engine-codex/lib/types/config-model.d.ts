/**
 * Codex model catalog read from a shared `config.toml`.
 * Only the top-level `model` field, before the first table, is a catalog id.
 * The reader never starts the CLI and does not return other fields.
 * @module
 */
/**
 * Forget the cached contents of one file, or of every file.
 * @param file - absolute path whose entry is dropped; omission drops all.
 */
export declare function invalidateCodexConfig(file?: string): void;
/** The model named by a Codex `config.toml`. */
export interface CodexConfigModel {
    /** Model id passed to the Codex thread. */
    readonly id: string;
    /** `model_context_window` when it is a positive integer. */
    readonly contextWindow?: number;
    /** `model_reasoning_effort` when it is a non-empty string. */
    readonly effort?: string;
    /** `model_catalog_json` path when it is a non-empty string. */
    readonly catalogFile?: string;
}
/** Efforts one Codex catalog row advertises for a model. */
export interface CodexCatalogModel {
    /** `supported_reasoning_levels`, in catalog order. */
    readonly efforts: readonly string[];
    /** `default_reasoning_level` when it is one of `efforts`. */
    readonly defaultEffort?: string;
    /** The greater of `context_window` and `max_context_window` when either is a positive integer. */
    readonly contextWindow?: number;
}
/**
 * Read the top-level model from Codex config text.
 * Lines inside `[tables]` are ignored, so provider credentials there are not catalog fields.
 * @param text - `config.toml` text.
 * @returns the model, or undefined when no top-level `model` is set.
 */
export declare function codexModelFromConfig(text: string): CodexConfigModel | undefined;
/**
 * Read one model's advertised efforts from a CC Switch Codex catalog document.
 * @param value - parsed catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts and context window, or undefined when neither is available.
 */
export declare function codexCatalogModel(value: unknown, modelId: string): CodexCatalogModel | undefined;
/**
 * Read one model's advertised efforts from a CC Switch catalog file.
 * @param file - absolute or relative path of the catalog JSON.
 * @param modelId - the top-level Codex model id.
 * @returns that model's efforts, or undefined when the file is missing, invalid, or has no matching row.
 */
export declare function readCodexCatalogModel(file: string, modelId: string): CodexCatalogModel | undefined;
/**
 * Read the top-level model from a Codex `config.toml` file.
 * @param file - absolute or relative path of `config.toml`.
 * @returns the model, or undefined when the file is missing, unreadable, or has no top-level model.
 */
export declare function readCodexConfigFile(file: string): CodexConfigModel | undefined;
//# sourceMappingURL=config-model.d.ts.map