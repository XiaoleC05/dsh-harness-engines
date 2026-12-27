/**
 * The harness plugin records and the two projections that fold them: the Session's binding,
 * published to clients as `modelSelectionLock`, and its external engine conversations.
 * @module
 */
import { z } from 'zod';
import type { HarnessBinding, HarnessDeliveredRecord, HarnessEngineSessionRecord, HarnessEngineSessionState } from './types.ts';
/** Record of the binding a Session's first model step wrote. */
export declare const BOUND_RECORD = "plugin:harness/bound";
/** Record of an external engine conversation opened for a Session. */
export declare const ENGINE_SESSION_RECORD = "plugin:harness/engine-session";
/** Record of the last Session message an external engine conversation accepted. */
export declare const DELIVERED_RECORD = "plugin:harness/delivered";
/** One engine the composer button can select, with the model it records. */
export interface HarnessEngineChoice {
    readonly id: string;
    readonly name: string;
    /** Empty for the native engine when no native default model is configured. */
    readonly provider: string;
    /** All routes owned by an external engine, including its default provider. */
    readonly providers?: readonly string[];
    readonly model: string;
    readonly reasoningEffort?: string;
}
/** Engines offered beside the model button. */
export interface HarnessEngineRoster {
    readonly engines: readonly HarnessEngineChoice[];
}
declare module '@deepseek-ai/dsh-session-projection/types' {
    interface SessionProjectionMap {
        /** Bound model selection published by this plugin. DSH 0.4 no longer declares this key. */
        modelSelectionLock: SelectionLock | null;
        /** Engine button roster. Excluded from Session summary payloads. */
        harnessEngines: SessionProjectionSummaryExcluded<HarnessEngineRoster>;
    }
}
declare module '@deepseek-ai/dsh-session/types' {
    interface PluginRecordMap {
        /** The engine, preset, and model route of the Session's first model step; every later step keeps the route. */
        'plugin:harness/bound': HarnessBinding;
        /** An external engine conversation opened for the Session, which later turns resume. */
        'plugin:harness/engine-session': HarnessEngineSessionRecord;
        /** The last Session message whose content the external engine conversation accepted. */
        'plugin:harness/delivered': HarnessDeliveredRecord;
    }
}
/** Client view of a bound model selection. Hosts that do not know this projection ignore it. */
export interface SelectionLock {
    readonly selection: {
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    };
}
/** Each fork may select its own route before its first local step. */
export interface BindingState {
    readonly inheritedEventCount: number;
    readonly binding: HarnessBinding | null;
    readonly lock: SelectionLock | null;
}
export declare const bindingProjection: {
    key: "modelSelectionLock";
    stateVersion: number;
    stateSchema: z.ZodType<BindingState, unknown, z.core.$ZodTypeInternals<BindingState, unknown>>;
    init: (_header: import("@deepseek-ai/dsh-session").SessionHeader, inheritedEventCount: import("@deepseek-ai/dsh-session").SessionLogOffset) => {
        inheritedEventCount: import("@deepseek-ai/dsh-session").SessionLogOffset;
        binding: null;
        lock: null;
    };
    apply: (state: NoInfer<BindingState>, event: import("@deepseek-ai/dsh-session").SessionEvent) => BindingState;
    wire: {
        viewSchema: z.ZodNullable<z.ZodType<SelectionLock, unknown, z.core.$ZodTypeInternals<SelectionLock, unknown>>>;
        view: (state: NoInfer<BindingState>) => SelectionLock | null;
        summary: false;
    };
};
/** Fold state of the external engine conversations of one Session. */
export interface EngineSessionsState {
    readonly inheritedEventCount: number;
    /** Latest conversation of each engine, keyed by engine identity. */
    readonly engines: Readonly<Record<string, HarnessEngineSessionState>>;
}
/**
 * Fold `plugin:harness/engine-session` and `plugin:harness/delivered` records into each engine's latest
 * conversation. A delivery record applies only to the conversation it names. A conversation recorded
 * inside the fork-inherited prefix is marked `inherited`. Invalid payloads are skipped, as a restored
 * record carries whatever an earlier build wrote.
 */
export declare const engineSessionsProjection: {
    key: "harnessEngineSessions";
    stateVersion: number;
    stateSchema: z.ZodType<EngineSessionsState, unknown, z.core.$ZodTypeInternals<EngineSessionsState, unknown>>;
    init: (_header: import("@deepseek-ai/dsh-session").SessionHeader, inheritedEventCount: import("@deepseek-ai/dsh-session").SessionLogOffset) => {
        inheritedEventCount: import("@deepseek-ai/dsh-session").SessionLogOffset;
        engines: {};
    };
    apply: (state: NoInfer<EngineSessionsState>, event: import("@deepseek-ai/dsh-session").SessionEvent) => EngineSessionsState;
};
/**
 * Publish the composer engine button's roster. The folded state is the roster at initialization.
 * The wire view reads the live registry, so a checkpoint from an earlier registration still lists
 * engines that registered later.
 * @param read - current engines, including the native row.
 * @returns the projection definition.
 */
export declare function enginesProjection(read: () => HarnessEngineRoster): {
    key: "harnessEngines";
    stateVersion: number;
    stateSchema: z.ZodType<HarnessEngineRoster, unknown, z.core.$ZodTypeInternals<HarnessEngineRoster, unknown>>;
    init: () => HarnessEngineRoster;
    apply: (state: HarnessEngineRoster) => HarnessEngineRoster;
    wire: {
        viewSchema: z.ZodType<HarnessEngineRoster, unknown, z.core.$ZodTypeInternals<HarnessEngineRoster, unknown>>;
        view: () => HarnessEngineRoster;
        summary: false;
    };
};
//# sourceMappingURL=records.d.ts.map