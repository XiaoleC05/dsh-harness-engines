import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { HarnessPermissionMode } from 'dsh-harness';
import { type CcSwitchCredentialConfig } from './credential.ts';
export declare const name = "harness-engine-pi";
export declare const inject: string[];
declare const tools: readonly ["read", "grep", "find", "ls", "edit", "write", "bash"];
export interface ModelConfig {
    id: string;
    name?: string;
    default?: boolean;
    contextWindow?: number;
    efforts?: string[];
    defaultEffort?: string;
    inputModalities?: ('text' | 'image')[];
}
export interface RouteConfig {
    /** Pi's provider identifier, e.g. deepseek. Defaults to the DSH route key. */
    provider?: string;
    displayName: string;
    env?: Record<string, string>;
    credentialEnv?: Record<string, string>;
    models: ModelConfig[];
}
export interface Config {
    engine: string;
    displayName: string;
    preset: string;
    command: string;
    args?: string[];
    agentDir?: string;
    tools?: (typeof tools)[number][];
    routes: Record<string, RouteConfig>;
    /** Inject a CC Switch provider key into each Pi process as DSH_PI_API_KEY for models.json interpolation. */
    ccswitchCredential?: CcSwitchCredentialConfig | undefined;
    auxiliaryRoute?: {
        provider: string;
        model: string;
    } | undefined;
    permission?: {
        presets?: Record<string, HarnessPermissionMode>;
        fallback?: HarnessPermissionMode;
    };
    idleTimeoutMs?: number;
    approvalTimeoutMs?: number;
    startTimeoutMs?: number;
    cancelGraceMs?: number;
    disposeEofGraceMs?: number;
    disposeGraceMs?: number;
}
export declare const Config: z<Config>;
/** Register one DSH provider per Pi provider and keep the model picker in sync with local changes. */
export declare function apply(ctx: Context, config: Config): void;
export {};
//# sourceMappingURL=index.d.ts.map