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
    readonly idleTimeoutMs?: number;
    readonly models: readonly ModelRow[];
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
export interface SwitchProvider {
    readonly engine: string;
    readonly name: string;
    readonly current: boolean;
}
export interface EngineDocument {
    readonly engines: readonly EngineView[];
    readonly revision: number | null;
    readonly providers: readonly SwitchProvider[];
    readonly canOpenSwitch: boolean;
}
export interface EngineActions {
    load(): Promise<EngineDocument>;
    save(preferences: EnginePreferences, revision: number): Promise<EngineDocument>;
    openSwitch(): Promise<void>;
}
//# sourceMappingURL=preferences.d.ts.map