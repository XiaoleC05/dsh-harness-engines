/** Public model settings shared by the owner UI and the engine registry. */
export declare const SETTINGS_CHANNEL = "/harness-settings";
/** A child agent of the current conversation. Never include its prompt or response. */
export interface HarnessSubagent {
    readonly id: string;
    readonly name?: string;
    readonly status: 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
}
/** Session-scoped readings returned by the live engine observer. */
export interface EngineProcessStatus {
    readonly engine: string;
    readonly busy: boolean;
    readonly children: number;
    readonly subagents?: readonly HarnessSubagent[];
    readonly contextWindow?: number;
    readonly contextUsed?: number;
    readonly tools?: readonly EngineTool[];
    readonly plan?: readonly string[];
    readonly mode?: string;
    readonly modes?: readonly string[];
    readonly capabilities?: readonly string[];
}
export interface CustomEngine {
    id: string;
    name: string;
    command: string;
    args: string[];
    model: string;
}
export interface CheckRow {
    name: string;
    installed: string;
    auth: string;
    network: string;
    models: string;
}
export interface RunRow {
    sessionId: string;
    model: string;
    engine: string;
    busy: boolean;
}
export interface RunSnapshot {
    tasks: RunRow[];
    metrics: TurnMetrics[];
    current: EngineProcessStatus | null;
    isCustom: boolean;
    selected: string;
    fallback?: FallbackRoute | undefined;
    recovery?: {
        sessionId: string;
        model: string;
    } | undefined;
}
export interface FallbackRoute {
    provider: string;
    model: string;
    automatic?: boolean;
}
export interface TurnMetrics {
    engine: string;
    provider: string;
    model: string;
    sessionId: string;
    started: number;
    durationMs: number;
    firstMs?: number;
    input?: number;
    output?: number;
    costUsd?: number;
    status: string;
}
export interface EngineTool {
    readonly id: string;
    readonly title: string;
    readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
}
export interface ModelRow {
    readonly provider: string;
    readonly id: string;
    readonly name: string;
    readonly contextWindow?: number;
    readonly efforts?: readonly string[];
    readonly defaultEffort?: string;
    readonly inputModalities?: readonly ('text' | 'image')[];
}
export interface EnginePreferences {
    readonly id: string;
    readonly preferred?: {
        readonly provider: string;
        readonly model: string;
    };
    readonly switchName?: string;
    readonly fallback?: FallbackRoute;
    readonly idleTimeoutMs?: number;
    readonly models: readonly ModelRow[];
}
/** One complete model route chosen for a new ordinary Session. */
export interface DefaultSelection {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
/** Defaults applied once when a new ordinary Session is created. */
export interface NewSessionDefaults {
    readonly selection?: DefaultSelection;
    readonly collaboration?: boolean;
}
export interface EngineView {
    readonly id: string;
    readonly name: string;
    readonly provider: string;
    readonly model: string;
    readonly providers?: readonly string[];
    readonly reasoningEffort?: string;
    readonly idleTimeoutMs?: number;
    readonly models: readonly ModelRow[];
    readonly preferences: EnginePreferences;
}
/** CC Switch application types exposed by the engine console. */
export type SwitchAppType = 'codex' | 'claude' | 'agy' | 'grokbuild' | 'opencode' | 'omp' | 'kimi' | 'mcode';
export interface SwitchProvider {
    /** Stable CC Switch provider id (the UI key; never derived from the display name). */
    readonly id: string;
    /** CC Switch `providers.app_type` value. */
    readonly appType: SwitchAppType;
    readonly engine: string;
    readonly name: string;
    /** True only for an unambiguous selected/current provider. */
    readonly current: boolean;
}
export interface EngineDocument {
    readonly engines: readonly EngineView[];
    /** Defaults for new ordinary Sessions; absent or empty when nothing is configured. */
    readonly sessionDefaults?: NewSessionDefaults;
    readonly revision: number | null;
    readonly providers: readonly SwitchProvider[];
    readonly canOpenSwitch: boolean;
}
export interface EngineActions {
    request?: (method: string, data?: unknown, signal?: AbortSignal) => Promise<unknown>;
    load(): Promise<EngineDocument>;
    save(preferences: EnginePreferences, revision: number): Promise<EngineDocument>;
    saveSessionDefaults(defaults: NewSessionDefaults, revision: number): Promise<EngineDocument>;
    openSwitch(): Promise<void>;
}
//# sourceMappingURL=preferences.d.ts.map