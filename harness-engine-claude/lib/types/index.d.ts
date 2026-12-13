/**
 * Claude Code engine for the harness. Each Session bound to this engine keeps one `claude -p` process
 * speaking stream-json. Claude Code does not provide an `acp` command; model steps are user messages on
 * that process, and a released process resumes with `--resume`.
 * @module dsh-harness-engine-claude
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { HarnessPermissionMode } from 'dsh-harness';
export declare const name = "harness-engine-claude";
export declare const inject: string[];
/** One model an engine route lists. */
export interface ModelConfig {
    /** Model id passed to `--model`. Aliases such as `opus` and full ids are both accepted. */
    id: string;
    /** Name shown in model selectors; omission shows the id. */
    name?: string;
    /** Whether a blank Session that switches to this engine records this model. */
    default?: boolean;
    /** Combined request and response context in tokens. */
    contextWindow?: number;
    /** Selectable reasoning efforts, passed to `--effort` unchanged. */
    efforts?: string[];
    /** Effort used when a Session selects none; one of `efforts`. */
    defaultEffort?: string;
    /**
     * Input modalities the model accepts; omission declares text only.
     * A model that lists `image` receives the Session's images as Anthropic image blocks.
     */
    inputModalities?: ('text' | 'image')[];
}
/** One provider route of the engine. */
export interface RouteConfig {
    /** Provider group name in model selectors. */
    displayName: string;
    /** Literal environment entries for the Claude process. */
    env?: Record<string, string>;
    /** Environment entries whose values come from these credential references, keyed by variable name. */
    credentialEnv?: Record<string, string>;
    /** Models of the route. */
    models: ModelConfig[];
}
/** Answers to permission requests, chosen by the Session's permission preset. */
export interface PermissionConfig {
    /** Mode for each permission preset name. */
    presets?: Record<string, HarnessPermissionMode>;
    /** Mode used when the Session's preset has no entry. */
    fallback?: HarnessPermissionMode;
}
/** Route that answers auxiliary model requests such as Session titles. */
export interface AuxiliaryRouteConfig {
    /** Provider of the auxiliary route. */
    provider: string;
    /** Model id of the auxiliary route. */
    model: string;
}
/** Engine identity, Claude executable, and policy settings. */
export interface Config {
    /** Engine identity recorded in Session bindings. */
    engine: string;
    /** Display name in lock and failure messages. */
    displayName: string;
    /** Agent preset whose Sessions this engine serves. */
    preset: string;
    /** Claude executable. `claude` uses `PATH`; an installed profile can pass an absolute path. */
    command: string;
    /**
     * Claude Code `settings.json`. When set, every catalog read takes model ids and display names from its `env`.
     * `routes` keep the models used when the file is missing or has no model id. The CLI is not started to read it.
     */
    settingsFile?: string;
    /**
     * Arguments before `--model`, `--effort`, and `--resume`.
     * Omission starts stream-json with host permission prompts.
     */
    args?: string[];
    /** Provider routes of the engine, keyed by route name. */
    routes: Record<string, RouteConfig>;
    /** Route answering auxiliary requests such as Session titles. */
    auxiliaryRoute?: AuxiliaryRouteConfig | undefined;
    /** Answers to permission requests by the Session's permission preset. */
    permission?: PermissionConfig;
    /** Idle time after which a Session's Claude process is released, in milliseconds. */
    idleTimeoutMs?: number;
    /** Time after which an unanswered permission request is denied, in milliseconds. */
    approvalTimeoutMs?: number;
    /** Bound for startup, in milliseconds. */
    startTimeoutMs?: number;
    /** Wait for a cancelled turn before the process is released, in milliseconds. */
    cancelGraceMs?: number;
    /** Grace after stdin EOF before termination, in milliseconds. */
    disposeEofGraceMs?: number;
    /** Grace between termination tiers, in milliseconds. */
    disposeGraceMs?: number;
}
export declare const Config: z<Config>;
/**
 * Register the configured Claude Code engine on `ctx.harness` for this plugin's lifetime.
 * Catalog rows are read from `settingsFile` when it is set. The Claude process starts only when a Session opens a turn.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export declare function apply(ctx: Context, config: Config): void;
//# sourceMappingURL=index.d.ts.map