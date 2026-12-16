/** Live, per-profile overrides. Engine credentials and executable arguments stay on the host. */
import type { Context } from '@deepseek-ai/cordis';
import schema from '@deepseek-ai/schemastery';
import { type EngineDocument, type EnginePreferences, type EngineProcessStatus, type CustomEngine, type ModelRow, type NewSessionDefaults } from './preferences.ts';
import type { HarnessEngine } from './types.ts';
export declare const customEngineSchema: schema<NoInfer<({
    id?: string | null;
    name?: string | null;
    command?: string | null;
    args?: string[] | null;
    model?: string | null;
} & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
    id: schema<string, string, "defined">;
    name: schema<string, string, "defined">;
    command: schema<string, string, "defined">;
    args: schema<string[], string[], "defined">;
    model: schema<string, string, "defined">;
}>>[]>, "volatile-defined">;
export declare const preferenceSchema: schema<NoInfer<({
    id?: string | null;
    switchName?: string | null;
    fallback?: ({
        provider?: string | null;
        model?: string | null;
        automatic?: boolean | null;
    } & import("@deepseek-ai/cosmokit").Dict) | null | undefined;
    preferred?: ({
        provider?: string | null;
        model?: string | null;
    } & import("@deepseek-ai/cosmokit").Dict) | null | undefined;
    idleTimeoutMs?: number | null;
    models?: ({
        provider?: string | null;
        id?: string | null;
        name?: string | null;
        contextWindow?: number | null;
        efforts?: string[] | null;
        defaultEffort?: string | null;
        inputModalities?: ("text" | "image")[] | null;
    } & import("@deepseek-ai/cosmokit").Dict)[] | null;
} & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
    id: schema<string, string, "defined">;
    switchName: schema<string, string, "plain">;
    fallback: schema<({
        provider?: string | null;
        model?: string | null;
        automatic?: boolean | null;
    } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
        provider: schema<string, string, "defined">;
        model: schema<string, string, "defined">;
        automatic: schema<boolean, boolean, "plain">;
    }>> | undefined, "plain">;
    preferred: schema<({
        provider?: string | null;
        model?: string | null;
    } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
        provider: schema<string, string, "defined">;
        model: schema<string, string, "defined">;
    }>> | undefined, "plain">;
    idleTimeoutMs: schema<number, number, "plain">;
    models: schema<({
        provider?: string | null;
        id?: string | null;
        name?: string | null;
        contextWindow?: number | null;
        efforts?: string[] | null;
        defaultEffort?: string | null;
        inputModalities?: ("text" | "image")[] | null;
    } & import("@deepseek-ai/cosmokit").Dict)[], Schemastery.ObjectT<NoInfer<{
        provider: schema<string, string, "defined">;
        id: schema<string, string, "defined">;
        name: schema<string, string, "defined">;
        contextWindow: schema<number, number, "plain">;
        efforts: schema<string[], string[], "defined">;
        defaultEffort: schema<string, string, "plain">;
        inputModalities: schema<("text" | "image")[], ("text" | "image")[], "defined">;
    }>>[], "defined">;
}>>[]>, "volatile-defined">;
export declare const sessionDefaultsSchema: schema<NoInfer<NewSessionDefaults | undefined>, NoInfer<NewSessionDefaults | undefined>, "volatile-defined">;
export declare function validPreferences(value: EnginePreferences, source: HarnessEngine | undefined): boolean;
/** Only model facts go over the wire, including for third-party engines. */
export declare function modelRows(engine: HarnessEngine): ModelRow[];
/** Keep source getters live so CC Switch writes and user edits both reach the next lookup. */
export declare function configuredEngine(source: HarnessEngine, read: () => EnginePreferences | undefined): HarnessEngine;
interface SettingsSource {
    processStatus(sessionId: string): EngineProcessStatus | null;
    roster(): unknown;
    read(): Pick<EngineDocument, 'engines'>;
    validate(value: EnginePreferences): Promise<boolean>;
    validateSessionDefaults(value: NewSessionDefaults): Promise<boolean>;
    reconcileSessionDefaults(value: NewSessionDefaults): Promise<void>;
    preferences(): readonly EnginePreferences[];
    sessionDefaults(): NewSessionDefaults | undefined;
    custom(): readonly CustomEngine[];
    canAdd(id: string): boolean;
    operate(method: string, payload: unknown, signal: AbortSignal): Promise<unknown>;
}
export declare function mountEngineSettings(ctx: Context, source: SettingsSource): void;
export {};
//# sourceMappingURL=engine-settings.d.ts.map