/**
 * Per-Session harness binding. The first model step of every Session records its engine, preset, and model route;
 * later steps and Session model selections must keep that route. External agent engines register on
 * `ctx.harness`, which answers their provider routes by running one turn of the Session's engine conversation per
 * model step.
 * @module dsh-harness
 */
import { Context, Service, type Volatile } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import type { EnginePreferences, CustomEngine, NewSessionDefaults } from './preferences.ts';
import { type SelectionLock } from './records.ts';
import type { HarnessBinding, HarnessEngine } from './types.ts';
export { HarnessEngineError } from './error.ts';
export type { HarnessErrorCode } from './error.ts';
export type * from './types.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        harness: HarnessService;
    }
    interface Events {
        /**
         * Model selection veto of older Hosts, which dispatched this event before selecting.
         * DSH 0.4 removed the event and calls `agent.model.select` directly; the guard installed by
         * `HarnessService` keeps that path locked, and this listener remains only for older Hosts.
         */
        'api-session/model-selecting'(agent: Agent, selection: ModelSelection): {
            reason: string;
        } | undefined;
    }
}
/** A complete model choice in configuration. */
export interface ConfiguredModel {
    /** Provider route. */
    provider: string;
    /** Provider-owned model id. */
    model: string;
    /** Explicit reasoning effort; omission uses the adapter default. */
    reasoningEffort?: string;
}
/** Harness binding settings. */
export interface Config {
    /**
     * Model the engine button records when DeepSeek Harness is chosen.
     * Omission makes that button select a catalog model that belongs to no engine.
     */
    nativeDefault?: ConfiguredModel | undefined;
    /** Per-engine defaults and model edits in the active desktop profile. */
    enginePreferences?: EnginePreferences[];
    customEngines?: CustomEngine[];
    /** Defaults applied once to each newly created ordinary Session. */
    sessionDefaults?: NewSessionDefaults | undefined;
    /**
     * Loopback MCP endpoint that offers Host tools to engine conversations.
     * Enabled unless `enabled` is false; `tools` limits the visible session tools.
     */
    mcp?: {
        /** Whether engine conversations receive the endpoint. */
        enabled?: boolean;
        /** Candidate tool names; a name no tool registers for the Session is skipped. */
        tools?: readonly string[];
    } | undefined;
    /**
     * Skills Console capability catalog that scopes skills and MCP servers per engine.
     * A missing or invalid catalog keeps the legacy behavior.
     */
    capabilities?: {
        /** Resolved snapshot; defaults to `<DSH_HOME>/storages/dsh-skills-console/catalog.json`. */
        catalogFile?: string;
    } | undefined;
}
/** A provider, model, and optional effort, whether branded by the Agent model API or plain from a Remote request. */
interface RouteChoice {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string | undefined;
}
/**
 * The `ctx.harness` service: engine registry, Session binding, and the model-route lock. Every Session binds at its
 * first admitted model step; the binding then refuses Session model selections and fails model steps that name
 * another route, so a Session keeps one harness and one model for its lifetime.
 */
export declare class HarnessService extends Service {
    config: Pick<Config, 'nativeDefault' | 'mcp' | 'capabilities'> & {
        enginePreferences: Volatile<EnginePreferences[]>;
        customEngines: Volatile<CustomEngine[]>;
        sessionDefaults?: Volatile<NewSessionDefaults | undefined>;
    };
    static inject: string[];
    static Config: z<Schemastery.ObjectS<NoInfer<{
        enginePreferences: z<NoInfer<({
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
            id: z<string, string, "defined">;
            switchName: z<string, string, "plain">;
            fallback: z<({
                provider?: string | null;
                model?: string | null;
                automatic?: boolean | null;
            } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                model: z<string, string, "defined">;
                automatic: z<boolean, boolean, "plain">;
            }>> | undefined, "plain">;
            preferred: z<({
                provider?: string | null;
                model?: string | null;
            } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                model: z<string, string, "defined">;
            }>> | undefined, "plain">;
            idleTimeoutMs: z<number, number, "plain">;
            models: z<({
                provider?: string | null;
                id?: string | null;
                name?: string | null;
                contextWindow?: number | null;
                efforts?: string[] | null;
                defaultEffort?: string | null;
                inputModalities?: ("text" | "image")[] | null;
            } & import("@deepseek-ai/cosmokit").Dict)[], Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                id: z<string, string, "defined">;
                name: z<string, string, "defined">;
                contextWindow: z<number, number, "plain">;
                efforts: z<string[], string[], "defined">;
                defaultEffort: z<string, string, "plain">;
                inputModalities: z<("text" | "image")[], ("text" | "image")[], "defined">;
            }>>[], "defined">;
        }>>[]>, "volatile-defined">;
        customEngines: z<NoInfer<({
            id?: string | null;
            name?: string | null;
            command?: string | null;
            args?: string[] | null;
            model?: string | null;
        } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
            id: z<string, string, "defined">;
            name: z<string, string, "defined">;
            command: z<string, string, "defined">;
            args: z<string[], string[], "defined">;
            model: z<string, string, "defined">;
        }>>[]>, "volatile-defined">;
        sessionDefaults: z<NoInfer<NewSessionDefaults | undefined>, NoInfer<NewSessionDefaults | undefined>, "volatile-defined">;
        nativeDefault: z<({
            provider?: string | null;
            model?: string | null;
            reasoningEffort?: string | null;
        } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
            provider: z<string, string, "defined">;
            model: z<string, string, "defined">;
            reasoningEffort: z<string, string, "plain">;
        }>> | undefined, "plain">;
        mcp: z<Schemastery.ObjectS<NoInfer<{
            enabled: z<boolean, boolean, "plain">;
            tools: z<string[] | undefined, string[] | undefined, "defined">;
        }>>, Schemastery.ObjectT<NoInfer<{
            enabled: z<boolean, boolean, "plain">;
            tools: z<string[] | undefined, string[] | undefined, "defined">;
        }>>, "plain">;
        capabilities: z<Schemastery.ObjectS<NoInfer<{
            catalogFile: z<string, string, "plain">;
        }>>, Schemastery.ObjectT<NoInfer<{
            catalogFile: z<string, string, "plain">;
        }>>, "plain">;
    }>>, Schemastery.ObjectT<NoInfer<{
        enginePreferences: z<NoInfer<({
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
            id: z<string, string, "defined">;
            switchName: z<string, string, "plain">;
            fallback: z<({
                provider?: string | null;
                model?: string | null;
                automatic?: boolean | null;
            } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                model: z<string, string, "defined">;
                automatic: z<boolean, boolean, "plain">;
            }>> | undefined, "plain">;
            preferred: z<({
                provider?: string | null;
                model?: string | null;
            } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                model: z<string, string, "defined">;
            }>> | undefined, "plain">;
            idleTimeoutMs: z<number, number, "plain">;
            models: z<({
                provider?: string | null;
                id?: string | null;
                name?: string | null;
                contextWindow?: number | null;
                efforts?: string[] | null;
                defaultEffort?: string | null;
                inputModalities?: ("text" | "image")[] | null;
            } & import("@deepseek-ai/cosmokit").Dict)[], Schemastery.ObjectT<NoInfer<{
                provider: z<string, string, "defined">;
                id: z<string, string, "defined">;
                name: z<string, string, "defined">;
                contextWindow: z<number, number, "plain">;
                efforts: z<string[], string[], "defined">;
                defaultEffort: z<string, string, "plain">;
                inputModalities: z<("text" | "image")[], ("text" | "image")[], "defined">;
            }>>[], "defined">;
        }>>[]>, "volatile-defined">;
        customEngines: z<NoInfer<({
            id?: string | null;
            name?: string | null;
            command?: string | null;
            args?: string[] | null;
            model?: string | null;
        } & import("@deepseek-ai/cosmokit").Dict)[]>, NoInfer<Schemastery.ObjectT<NoInfer<{
            id: z<string, string, "defined">;
            name: z<string, string, "defined">;
            command: z<string, string, "defined">;
            args: z<string[], string[], "defined">;
            model: z<string, string, "defined">;
        }>>[]>, "volatile-defined">;
        sessionDefaults: z<NoInfer<NewSessionDefaults | undefined>, NoInfer<NewSessionDefaults | undefined>, "volatile-defined">;
        nativeDefault: z<({
            provider?: string | null;
            model?: string | null;
            reasoningEffort?: string | null;
        } & import("@deepseek-ai/cosmokit").Dict) | undefined, Schemastery.ObjectT<NoInfer<{
            provider: z<string, string, "defined">;
            model: z<string, string, "defined">;
            reasoningEffort: z<string, string, "plain">;
        }>> | undefined, "plain">;
        mcp: z<Schemastery.ObjectS<NoInfer<{
            enabled: z<boolean, boolean, "plain">;
            tools: z<string[] | undefined, string[] | undefined, "defined">;
        }>>, Schemastery.ObjectT<NoInfer<{
            enabled: z<boolean, boolean, "plain">;
            tools: z<string[] | undefined, string[] | undefined, "defined">;
        }>>, "plain">;
        capabilities: z<Schemastery.ObjectS<NoInfer<{
            catalogFile: z<string, string, "plain">;
        }>>, Schemastery.ObjectT<NoInfer<{
            catalogFile: z<string, string, "plain">;
        }>>, "plain">;
    }>>, "plain">;
    private bindingHandle;
    private conversationHandle;
    private readonly owner;
    private readonly engines;
    private readonly bridge;
    private readonly policy;
    private readonly metrics;
    private readonly nativeMetrics;
    private readonly recoveries;
    private readonly lastTurn;
    private readonly factories;
    private readonly custom;
    /**
     * @param ctx - Host context carrying Agents, LLM, and Session projections.
     * @param config - validated harness settings.
     */
    constructor(ctx: Context, config: Pick<Config, 'nativeDefault' | 'mcp' | 'capabilities'> & {
        enginePreferences: Volatile<EnginePreferences[]>;
        customEngines: Volatile<CustomEngine[]>;
        sessionDefaults?: Volatile<NewSessionDefaults | undefined>;
    });
    protected [Service.init](): Promise<void>;
    /**
     * Read the binding a Session's first model step recorded.
     * @param session - Session whose committed records are read.
     * @returns the binding, or null before the first model step.
     */
    bindingOf(session: Session): HarnessBinding | null;
    /**
     * Whether a Host tool stays visible to the Agent's engine under the Skills Console catalog.
     * The bound engine selects the policy; unbound Sessions and the native loop read the `dsh` policy.
     * Absent capabilities or an engine the catalog does not cover keep the tool visible.
     * @param agent - Agent whose Session binding selects the engine policy.
     * @param name - Host tool name as the loopback MCP bridge lists it.
     */
    mcpToolVisible(agent: Agent, name: string): boolean;
    /** Read the live teamwork state when the Host exposes a readable team service. */
    private collaborationSnapshot;
    /** Refuse an admitted step when the live teamwork state drifted from the binding snapshot. */
    private assertCollaborationMatches;
    /**
     * Explicitly lock an unbound Session to its currently selected route before the first model step.
     * The durable binding is the same record the first step writes, so the step guard, the `model.select`
     * wrapper and the Agent teamwork guard keep applying without another lock path.
     * @param agent - live Agent whose Session should be bound.
     * @param requested - route shown by the caller; when given it must match the Agent's current selection.
     * @returns the recorded binding in the client `modelSelectionLock` shape.
     */
    lockSelection(agent: Agent, requested?: RouteChoice): Promise<SelectionLock>;
    /**
     * Register one external engine for the calling plugin's lifetime: its provider routes join `ctx.llm`, and its
     * preset's Sessions run their model steps as engine turns. Disposal releases the routes and closes every
     * conversation of the engine.
     * @param engine - engine identity, preset, routes, policies, and conversation opener.
     * @returns the effect disposer.
     * @throws {@link HarnessEngineError} `HARNESS_ENGINE_INVALID` when the registration conflicts with another engine
     *   or names an unlisted model.
     */
    registerEngine(source: HarnessEngine): () => Promise<void>;
    registerAcpFactory(factory: (options: CustomEngine) => HarnessEngine): () => void;
    private syncCustom;
    private providerEnv;
    private report;
    private prepareRecovery;
    private operate;
    /** Query the live pool without loading a session or replaying its projections. */
    processStatus(sessionId: string): import("./preferences.ts").EngineProcessStatus | null;
    private preference;
    private engineForProvider;
    private engineForPreset;
    /** Prefer the user's native selections, then the first non-engine provider as the last resort. */
    private nativeAuxiliaryRoute;
    private engineName;
    private assertRegistrable;
    /**
     * Engines the composer button offers. The native row has an empty provider when no native default is configured;
     * the button then picks a catalog model that belongs to no engine.
     */
    private roster;
    /**
     * Bind at the first admitted model step and refuse a different route afterwards. A step that sends no
     * request needs no check. Throwing before `step/start` returns the claimed input to the inbox.
     */
    private guardStep;
    private bind;
    private refusal;
    /** A bound effort may be dropped once the live catalog no longer advertises it. */
    private isStaleEffortClear;
    /** Clear an Agent's effort after the live catalog stops advertising it. */
    private clearStaleEffortSelection;
    private sessionDefaults;
    private selectionAvailable;
    /** Validate a defaults document saved from the engine console. */
    validateSessionDefaults(value: NewSessionDefaults): Promise<boolean>;
    private isBlankRoot;
    /** Apply configured defaults once to a newly created blank ordinary Session. */
    private applySessionDefaults;
    private applyDefaults;
    /** Reject post-binding Team-mode changes even when the Host's Team pane stays clickable. */
    private guardTeamChanges;
}
export default HarnessService;
//# sourceMappingURL=index.d.ts.map