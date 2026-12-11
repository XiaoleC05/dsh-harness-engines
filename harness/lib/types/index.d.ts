/**
 * Per-Session harness binding. The first model step of every Session records its engine, preset, and model route;
 * later steps and Session model selections must keep that route. External agent engines register on
 * `ctx.harness`, which answers their provider routes by running one turn of the Session's engine conversation per
 * model step.
 * @module dsh-harness
 */
import { Context, Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { Session } from '@deepseek-ai/dsh-session';
import type { HarnessBinding, HarnessEngine } from './types.ts';
export { HarnessEngineError } from './error.ts';
export type { HarnessErrorCode } from './error.ts';
export type * from './types.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        harness: HarnessService;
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
}
/**
 * The `ctx.harness` service: engine registry, Session binding, and the model-route lock. Every Session binds at its
 * first admitted model step; the binding then refuses Session model selections and fails model steps that name
 * another route, so a Session keeps one harness and one model for its lifetime.
 */
export declare class HarnessService extends Service {
    config: Config;
    static inject: string[];
    static Config: z<Config>;
    private bindingHandle;
    private conversationHandle;
    private readonly owner;
    private readonly engines;
    /**
     * @param ctx - Host context carrying Agents, LLM, and Session projections.
     * @param config - validated harness settings.
     */
    constructor(ctx: Context, config: Config);
    protected [Service.init](): Promise<void>;
    /**
     * Read the binding a Session's first model step recorded.
     * @param session - Session whose committed records are read.
     * @returns the binding, or null before the first model step.
     */
    bindingOf(session: Session): HarnessBinding | null;
    /**
     * Register one external engine for the calling plugin's lifetime: its provider routes join `ctx.llm`, and its
     * preset's Sessions run their model steps as engine turns. Disposal releases the routes and closes every
     * conversation of the engine.
     * @param engine - engine identity, preset, routes, policies, and conversation opener.
     * @returns the effect disposer.
     * @throws {@link HarnessEngineError} `HARNESS_ENGINE_INVALID` when the registration conflicts with another engine
     *   or names an unlisted model.
     */
    registerEngine(engine: HarnessEngine): () => Promise<void>;
    private engineForProvider;
    private engineForPreset;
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
}
export default HarnessService;
//# sourceMappingURL=index.d.ts.map