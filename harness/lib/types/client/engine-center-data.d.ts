/** Read-only catalog of the eleven engine entries shown by the Plugins-page engine center. */
import type { HarnessKey } from './locales.ts';
/** Stable ids also passed to the Plugins page as the detail page key. */
export declare const ENGINE_CENTER_IDS: readonly ["deepseek-harness", "claude-code", "codex", "pi", "antigravity", "grok-build", "opencode", "oh-my-pi", "kimi-code-cli", "minimax-code", "zcode"];
export type EngineCenterId = typeof ENGINE_CENTER_IDS[number];
export type EngineCenterIntegration = 'native' | 'integrated' | 'catalog';
export type EngineCenterInstall = {
    readonly kind: 'builtin';
} | {
    readonly kind: 'command';
    readonly commands: readonly string[];
} | {
    readonly kind: 'manual';
} | {
    readonly kind: 'catalog';
};
export interface EngineCenterEntry {
    readonly id: EngineCenterId;
    readonly name: string;
    readonly integration: EngineCenterIntegration;
    readonly install: EngineCenterInstall;
    /** `CheckRow.name` the Harness check diagnostic returns for this registered engine; absent for catalog-only entries. */
    readonly checkName?: string;
}
/** The first batch only describes engines; none of these entries is detected at load. */
export declare const ENGINE_CENTER_ENTRIES: readonly EngineCenterEntry[];
export type EngineCenterCopyField = 'summary' | 'intro' | `feature.${1 | 2 | 3}` | `scenario.${1 | 2}` | `capability.${1 | 2}` | `limit.${1 | 2}`;
/** Build the locale key for one entry field; every field is present in both dictionaries. */
export declare function engineCenterCopyKey(id: EngineCenterId, field: EngineCenterCopyField): HarnessKey;
export declare function findEngineCenterEntry(id: string): EngineCenterEntry | undefined;
/** Only entries backed by a registered runtime row can be configured or checked. */
export declare function isEngineCenterRegistered(entry: EngineCenterEntry): boolean;
/** Only entries backed by a registered runtime row are eligible for the check diagnostic. */
export declare function isEngineCenterDetectable(entry: EngineCenterEntry): boolean;
export declare const ENGINE_CENTER_FEATURES: readonly [1, 2, 3];
export declare const ENGINE_CENTER_SCENARIOS: readonly [1, 2];
export declare const ENGINE_CENTER_CAPABILITIES: readonly [1, 2];
export declare const ENGINE_CENTER_LIMITS: readonly [1, 2];
//# sourceMappingURL=engine-center-data.d.ts.map