/** Public model settings shared by the owner UI and the engine registry. */
export declare const SETTINGS_CHANNEL = "/harness-settings";
/** A child agent of the current conversation. Never include its prompt or response. */
export interface HarnessSubagent {
    readonly id: string;
    readonly name?: string;
    readonly status: 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
    /** Engine-reported role or agent type, such as `explorer` or `general-purpose`. Never a task prompt. */
    readonly role?: string;
    /** Model serving the child, when the engine reports it. */
    readonly model?: string;
    /** Epoch milliseconds when the child was first observed in flight. */
    readonly startedAt?: number;
    /** Epoch milliseconds when the child reached a settled status. */
    readonly finishedAt?: number;
    /** Settled wall time, derived by the adapter when both ends are known. */
    readonly durationMs?: number;
    /** Active or total token count the engine reports for the child, when any. */
    readonly tokens?: number;
    /** Parent thread or agent id, when the engine nests the child under another child. */
    readonly parentId?: string;
    /** Short activity label supplied by engine metadata, never a prompt or reply. */
    readonly lastActivity?: string;
    /** Whether the child runs in the background after its launching call settles. */
    readonly background?: boolean;
    /**
     * Host-issued id of the real read-only child Session bridged for this engine subagent, when the
     * host could persist one. It is stable across restarts; absent means the row stays expand-only.
     */
    readonly sessionId?: string;
}
/** Session-scoped readings returned by the live engine observer. */
export interface EngineProcessStatus {
    readonly engine: string;
    /** Human-readable engine name, when the host knows it. */
    readonly engineName?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly busy: boolean;
    readonly children: number;
    readonly subagents?: readonly HarnessSubagent[];
    readonly contextWindow?: number;
    readonly contextUsed?: number;
    readonly tools?: readonly EngineTool[];
    /** Epoch milliseconds when the active turn began, or the last turn when idle. */
    readonly startedAt?: number;
    /** Epoch milliseconds of the latest engine event or turn settle. */
    readonly lastActiveAt?: number;
    /** Prompt plus completion tokens accumulated in the active or last turn. */
    readonly turnTokens?: number;
    /** Wall time of the last settled turn, used when the process is idle. */
    readonly turnDurationMs?: number;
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
    /** Engine-issued tool name, when it differs from the human title. */
    readonly name?: string;
    /** Engine tool category, such as `execute`, `read`, or `edit`. */
    readonly kind?: string;
    /** Short one-line summary derived from the input, never raw output. */
    readonly summary?: string;
    readonly startedAt?: number;
    readonly finishedAt?: number;
    readonly exitCode?: number;
    /** Short error summary, bounded by the host. */
    readonly error?: string;
    /** Bounded head/tail result preview for hover and process detail surfaces. */
    readonly outputPreview?: string;
    /** Bounded live file changes for the expanded process drawer; never persisted with turn records. */
    readonly diffs?: readonly {
        readonly path: string;
        readonly oldText: string | null;
        readonly newText: string;
    }[];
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