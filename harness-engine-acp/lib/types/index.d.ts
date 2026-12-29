/**
 * Generic ACP engine for the harness: each Session bound to this engine's preset keeps one long-lived ACP agent
 * process and one ACP session, and every model step of the Session is one `session/prompt` turn. One plugin row
 * configures one engine, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`).
 * @module dsh-harness-engine-acp
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { HarnessPermissionMode } from 'dsh-harness';
export declare const name = "harness-engine-acp";
export declare const inject: string[];
/** One model an engine route lists. */
export interface ModelConfig {
    /** Model id the engine accepts. */
    id: string;
    /** Name shown in model selectors; omission shows the id. */
    name?: string;
    /** Whether a blank Session that switches to this engine records this model. */
    default?: boolean;
    /** Combined request and response context in tokens. */
    contextWindow?: number;
    /** Selectable reasoning efforts, from least to greatest, passed to the engine unchanged. */
    efforts?: string[];
    /** Effort used when a Session selects none; one of `efforts`. */
    defaultEffort?: string;
    /**
     * Input modalities the model accepts; omission declares text only.
     * A model that lists `image` receives the Session's images as `session/prompt` image blocks,
     * which the agent must advertise through `promptCapabilities.image`.
     */
    inputModalities?: ('text' | 'image')[];
}
/** Arguments inserted into `args` to pass the Session's model and effort. */
export interface ModelArgvConfig {
    /** Index in `args` where these arguments are inserted. */
    insertAt: number;
    /** Arguments containing `{model}`, replaced with the Session's model id. */
    model: string[];
    /** Arguments containing `{effort}`, replaced with the Session's effort and omitted without one. */
    effort?: string[];
}
/** ACP session configuration option ids that receive the model and the effort. */
export interface AcpConfigOptions {
    /** Option id that receives the model id. */
    model?: string;
    /** Option id that receives the effort. */
    effort?: string;
}
/** Authentication used when the agent answers `auth_required`. */
export interface AcpAuthenticateConfig {
    /** Method id the agent advertised, such as `grok.com`. */
    methodId: string;
}
/** Route that answers auxiliary model requests such as Session titles. */
export interface AuxiliaryRouteConfig {
    /** Provider of the auxiliary route. */
    provider: string;
    /** Model id of the auxiliary route. */
    model: string;
}
/** Answers to permission requests, chosen by the Session's permission preset. */
export interface PermissionConfig {
    /** Mode for each permission preset name. */
    presets?: Record<string, HarnessPermissionMode>;
    /** Mode used when the Session's preset has no entry. */
    fallback?: HarnessPermissionMode;
}
/** One provider route of the engine. */
export interface RouteConfig {
    /** Provider group name in model selectors. */
    displayName: string;
    /** Literal environment entries for the engine process. */
    env?: Record<string, string>;
    /** Environment entries whose values come from these credential references, keyed by variable name. */
    credentialEnv?: Record<string, string>;
    /** Models of the route. */
    models: ModelConfig[];
}
/** Engine identity, process, protocol, and policy settings. */
export interface Config {
    /** Engine identity recorded in Session bindings, such as `antigravity`. */
    engine: string;
    /** Display name in lock and failure messages. */
    displayName: string;
    /** Agent preset whose Sessions this engine serves. */
    preset: string;
    /** Executable started for each Session's conversation. */
    command: string;
    /**
     * Antigravity `config.json` with `models.list`. Explicit path; when omitted, `antigravity` discovers it from
     * CC Switch's `agyConfigDir` or `~/.gemini`. Route models are the fallback when the file is unavailable.
     */
    modelCatalogFile?: string;
    /** Read the live model directory from the ACP session/new `models.availableModels` response. Configured route models stay the fallback before the first probe and when it fails. */
    modelsFromAcp?: boolean;
    /** Read the live model directory from the startup ACP `configOptions` model selector snapshot. For agents such as ZCode that advertise models only as config options; configured route models stay the fallback. */
    modelsFromAcpConfigOptions?: boolean;
    /** Read per-step usage and timings from the Kimi CLI wire.jsonl when ACP omits usage; feeds session stats and context occupancy. */
    wireStats?: boolean;
    /** Treat `session/prompt` `response.usage` as whole-turn billing totals rather than single-request context occupancy (for ZCode, MiniMax Code). */
    cumulativePromptUsage?: boolean;
    /** Restrict the live catalog to the ordered provider/model membership in a ZCode `provider_config.json` document (for example cc-switch's live file). Enabled provider rules list their models in `config.modelOrder` then `config.personalModelIds`; unlisted rows are never advertised. */
    modelCatalogSelectionFile?: string;
    /** Local file whose changes trigger a new ACP model probe; `~` expands to the home directory. */
    modelCatalogWatchFile?: string;
    /** Model ids excluded from the derived and static catalog. Defaults to `[gemini-4-argon]`; pass `[]` to restore it. Keep at least one model per route. */
    unavailableModels?: string[];
    /** Arguments of the executable. */
    args?: string[];
    /** Model and effort arguments inserted into `args` at `insertAt`; `{model}` and `{effort}` are replaced. */
    modelArgs?: ModelArgvConfig | undefined;
    /** ACP session configuration options that receive the model id and the effort. */
    configOptions?: AcpConfigOptions | undefined;
    /** Authentication method used when the agent answers `auth_required`, such as `grok.com`. */
    authenticate?: AcpAuthenticateConfig | undefined;
    /** Resumption methods tried in order when a Session's recorded conversation is reopened. */
    resume?: ('resume' | 'load')[];
    /** Provider routes of the engine, keyed by route name. */
    routes: Record<string, RouteConfig>;
    /** Route answering auxiliary requests such as Session titles; omission refuses them. */
    auxiliaryRoute?: AuxiliaryRouteConfig | undefined;
    /** Answers to permission requests by the Session's permission preset. */
    permission?: PermissionConfig;
    /** Idle time after which a Session's agent process is released, in milliseconds. */
    idleTimeoutMs?: number;
    /** Time after which an unanswered permission request is denied, in milliseconds; omission waits for the turn. */
    approvalTimeoutMs?: number;
    /** Bound for each startup request, in milliseconds. */
    startTimeoutMs?: number;
    /** Wait for the agent to end a cancelled prompt before its process is released, in milliseconds. */
    cancelGraceMs?: number;
    /** Grace after stdin EOF before the process range is terminated, in milliseconds. */
    disposeEofGraceMs?: number;
    /** Grace between termination tiers, in milliseconds. */
    disposeGraceMs?: number;
}
export declare const Config: z<Config>;
/**
 * Register the configured ACP engine on `ctx.harness` for this plugin's lifetime.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export declare function apply(ctx: Context, config: Config): void;
//# sourceMappingURL=index.d.ts.map