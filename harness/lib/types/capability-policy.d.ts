/**
 * Read-only view of the Skills Console capability catalog (`catalog.json`) for one engine.
 *
 * The catalog is a secret-free snapshot: flat `skills` and `mcp` variant lists, each variant carrying
 * resolved cells per engine id. A missing, unreadable, or malformed snapshot resolves to no
 * capabilities so the harness falls back to its legacy behavior instead of failing a turn or a tool
 * call. The file is read on every lookup: the snapshot is small and a stale cache would keep a
 * disabled skill or MCP server alive after the console toggled it.
 * @module dsh-harness/capability-policy
 */
import type { HarnessEngineCapabilities } from './types.ts';
export type { HarnessEngineCapabilities, HarnessEngineSkill } from './types.ts';
/** Engine ids the capability catalog covers, including the native `dsh` loop. */
export declare const HARNESS_CAPABILITY_ENGINE_IDS: readonly ["dsh", "claude-code", "codex", "pi", "antigravity", "grok-build", "opencode", "kimi-code", "zcode", "oh-my-pi", "minimax-code"];
/** One engine id the capability catalog knows. */
export type CapabilityEngineId = typeof HARNESS_CAPABILITY_ENGINE_IDS[number];
/** Resolved cell fields the harness reads for one engine. */
interface CapabilityCell {
    readonly enabled: boolean;
    readonly supported: boolean;
}
/** One skill variant of the snapshot, reduced to the fields enforcement needs. */
export interface CapabilityCatalogSkill {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly path?: string;
    readonly virtual: boolean;
    readonly origin: string;
    readonly valid: boolean;
    readonly engines: ReadonlyMap<string, CapabilityCell>;
}
/** One MCP variant of the snapshot, reduced to the fields enforcement needs. */
export interface CapabilityCatalogMcp {
    readonly name: string;
    readonly origin: string;
    /** Engine ids the variant's native configuration belongs to. */
    readonly bindings: readonly string[];
    readonly engines: ReadonlyMap<string, CapabilityCell>;
}
/** Validated snapshot of `catalog.json`. */
export interface CapabilityCatalog {
    /** Engine ids the snapshot was resolved for. */
    readonly engines: ReadonlySet<string>;
    readonly skills: readonly CapabilityCatalogSkill[];
    readonly mcp: readonly CapabilityCatalogMcp[];
}
/** Default catalog location: `<DSH_HOME>/storages/dsh-skills-console/catalog.json`. */
export declare function defaultCapabilityCatalogFile(): string;
/**
 * Normalize a binding or engine id to a catalog engine id.
 * @param engineId - engine identity, including `deepseek-harness` for the native loop.
 * @returns the catalog id, or undefined when the catalog does not cover the engine.
 */
export declare function normalizeCapabilityEngineId(engineId: string): CapabilityEngineId | undefined;
/**
 * Validate a decoded catalog snapshot. Anything that is not schema version 1 with the variant shape
 * the console writes is rejected as a whole, so a half-written file never narrows what engines see.
 * @param raw - parsed JSON value.
 * @returns the validated snapshot, or undefined when the shape does not match.
 */
export declare function parseCapabilityCatalog(raw: unknown): CapabilityCatalog | undefined;
/**
 * Read and validate one catalog file. Never throws: a missing or unreadable file, invalid JSON, or
 * an unsupported schema all resolve to undefined.
 * @param catalogFile - absolute path of `catalog.json`.
 */
export declare function readCapabilityCatalog(catalogFile: string): CapabilityCatalog | undefined;
/**
 * Resolve the capability policy for one engine from a validated snapshot.
 * @param catalog - validated snapshot.
 * @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
 * @returns the resolved policy, or undefined when the engine is unknown or absent from the snapshot.
 */
export declare function resolveEngineCapabilities(catalog: CapabilityCatalog, engineId: string): HarnessEngineCapabilities | undefined;
/**
 * Whether a Host tool name is visible to an engine under resolved capabilities. Absent capabilities
 * keep every tool visible. The `skill` loader stays only while a DSH registry (or virtual/pathless
 * DSH) skill is enabled. A `mcp__<server>__<tool>` name is hidden only when the catalog lists its
 * DSH MCP server as disabled; servers the snapshot does not know yet stay visible.
 * @param capabilities - resolved capabilities of the Agent's engine, or undefined for legacy behavior.
 * @param name - Host tool name.
 */
export declare function capabilityToolVisible(capabilities: HarnessEngineCapabilities | undefined, name: string): boolean;
/**
 * Render the unified skills section appended to an engine conversation's instructions.
 * @param displayName - engine display name used in the heading.
 * @param capabilities - resolved capabilities of that engine.
 */
export declare function renderCapabilitySkills(displayName: string, capabilities: HarnessEngineCapabilities): string;
/** Resolves the Skills Console catalog for one engine, reading the current snapshot on every call. */
export declare class HarnessCapabilityPolicy {
    /** Absolute path of the catalog snapshot this policy reads. */
    readonly catalogFile: string;
    /**
     * @param catalogFile - catalog snapshot path; defaults to the DSH_HOME location.
     */
    constructor(catalogFile?: string);
    /**
     * Resolve the current capabilities for one engine.
     * @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
     * @returns the resolved policy, or undefined when the catalog is missing/invalid or names no such engine.
     */
    forEngine(engineId: string): HarnessEngineCapabilities | undefined;
}
//# sourceMappingURL=capability-policy.d.ts.map