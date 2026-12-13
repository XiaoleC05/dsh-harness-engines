/**
 * Claude Code model catalog read from a shared `settings.json`.
 * CC Switch writes the active provider into `env`; this reader never starts the CLI.
 * @module
 */
/** Context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or not a positive integer. */
export declare const CLAUDE_SETTINGS_CONTEXT_FALLBACK = 1000000;
/**
 * Forget the parsed document of one settings file, or of every file.
 * @param file - absolute path whose cached document is dropped; omission drops all.
 */
export declare function invalidateClaudeSettings(file?: string): void;
/** Effort defaults written by CC Switch into `settings.json`. */
export interface ClaudeSettingsEffort {
    /** Top-level `effortLevel`, when it is a non-empty string. */
    readonly effortLevel?: string;
    /** `modelSettings[id].effortLevel`, keyed by model id. */
    readonly byModel: Readonly<Record<string, string>>;
}
/** One model derived from Claude Code settings. */
export interface ClaudeSettingsModel {
    /** Model id passed to `claude --model`. */
    readonly id: string;
    /** Name shown in model selectors. */
    readonly name: string;
    /** Whether a blank Session that switches to this engine records this model. */
    readonly default: boolean;
    /** Combined request and response context in tokens. */
    readonly contextWindow: number;
}
/**
 * Read model rows from a parsed Claude Code settings document.
 * Duplicate ids collapse to one row. The display name is the first matching `*_MODEL_NAME`.
 * The default row is `ANTHROPIC_MODEL` when that id is present, otherwise the first row.
 * @param value - parsed `settings.json`.
 * @param contextFallback - context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or invalid.
 * @returns the models, or undefined when `env` lists no model id.
 */
export declare function claudeModelsFromSettings(value: unknown, contextFallback?: number): ClaudeSettingsModel[] | undefined;
/**
 * Read effort defaults from a parsed Claude Code settings document.
 * `modelSettings` entries override the top-level `effortLevel` for that model id.
 * @param value - parsed `settings.json`.
 * @returns the effort defaults; both are absent when the document names none.
 */
export declare function claudeEffortFromSettings(value: unknown): ClaudeSettingsEffort;
/**
 * Read model rows from a Claude Code `settings.json` file.
 * @param file - absolute or relative path of `settings.json`.
 * @param contextFallback - context window used when the compact-window field is absent or invalid.
 * @returns the models, or undefined when the file is missing, unreadable, invalid, or has no model id.
 */
export declare function readClaudeSettingsFile(file: string, contextFallback?: number): ClaudeSettingsModel[] | undefined;
/**
 * Read effort defaults from a Claude Code `settings.json` file.
 * @param file - absolute or relative path of `settings.json`.
 * @returns the effort defaults, or an empty result when the file is missing or invalid.
 */
export declare function readClaudeSettingsEffort(file: string): ClaudeSettingsEffort;
//# sourceMappingURL=settings-models.d.ts.map