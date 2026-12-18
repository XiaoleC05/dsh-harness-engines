/**
 * Engine row selection and the session header summary.
 * The native id matches `NATIVE_ENGINE_ID` in the host plugin.
 * @module
 */
/** Engine id of the native DeepSeek Agent loop. */
export declare const NATIVE_ENGINE_ID = "deepseek-harness";
export { formatContextWindow, formatTokenCount } from '../context-window.ts';
/** Pane key of the engine list inside the composer model menu. */
export declare const ENGINE_PANE_KEY = "harness-engine";
/** One engine the composer row can apply by selecting its model. */
export interface EngineChoice {
    readonly id: string;
    readonly name: string;
    /** Empty when the native engine has no configured default model. */
    readonly provider: string;
    /** All routes of an external engine. Earlier hosts sent only the default provider. */
    readonly providers?: readonly string[];
    readonly model: string;
    readonly reasoningEffort?: string;
}
/** A provider, model, and optional effort. */
export interface RouteSelection {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
}
/** The Host model-directory field shared by the native model trigger and harness rows. */
export interface HostRouteState {
    /** `undefined` only on the synthetic face injected when no Host directory exists. */
    readonly current?: RouteSelection | null;
}
/** One catalog model used to name a selection and to pick a native fallback. */
export interface NamedModel {
    readonly id: string;
    readonly name: string;
    readonly contextWindow?: number;
    readonly badge?: {
        readonly text: unknown;
        readonly tone: string;
    };
    readonly reasoning?: {
        readonly defaultEffort?: string;
        readonly efforts: readonly {
            readonly id: string;
            readonly name: string;
        }[];
    };
}
/** Older model catalog responses carry the route's context limit only in its selector badge. */
export declare function contextWindowOf(model: NamedModel | undefined): number | undefined;
/** One provider group in the model catalog. */
export interface NamedGroup {
    readonly id: string;
    readonly models: readonly NamedModel[];
}
/** Catalog fields the engine row and header read. */
export interface ModelCatalogSnapshot {
    /** Fresher than the session's initial projection after model or profile changes. */
    readonly engines?: readonly EngineChoice[];
    readonly default?: RouteSelection;
    readonly groups: readonly NamedGroup[];
}
/** What choosing an engine does. */
export type EnginePick = {
    readonly action: 'close';
} | {
    readonly action: 'none';
} | {
    readonly action: 'select';
    readonly selection: RouteSelection;
};
/**
 * The engine whose provider matches the selection, or the native row.
 * @param engines - roster from `harnessEngines`.
 * @param provider - current selection provider, when one exists.
 * @returns the active engine, or undefined when the roster has no native row and no provider match.
 */
export declare function activeEngine(engines: readonly EngineChoice[], provider: string | undefined): EngineChoice | undefined;
/**
 * Join engine lists without dropping a live row while a cached catalog lags behind.
 * Later lists override field values for the same engine id.
 * @param lists - engine lists in increasing freshness order.
 * @returns unique engines in first-seen order.
 */
export declare function mergeEngineChoices(...lists: readonly (readonly EngineChoice[] | undefined)[]): readonly EngineChoice[];
/**
 * Provider ids the model menu lists for the active engine.
 * DeepSeek Harness lists every group that no external engine owns.
 * @param engines - roster from `harnessEngines`, or undefined before that projection arrives.
 * @param provider - current selection provider, when one exists.
 * @param groups - catalog groups in catalog order.
 * @returns the provider ids to list, or null when the roster does not limit the menu.
 */
export declare function visibleProviderIds(engines: readonly EngineChoice[] | undefined, provider: string | undefined, groups: readonly {
    readonly id: string;
}[]): readonly string[] | null;
/**
 * Parse a `harnessEngines` snapshot into engine rows.
 * @param value - the projection snapshot, which is undefined before the host publishes it.
 * @returns the rows, or undefined when the snapshot is absent or malformed.
 */
export declare function engineChoices(value: unknown): readonly EngineChoice[] | undefined;
/**
 * The model selection recorded when an engine row is chosen.
 * A model the chosen engine already lists stays selected. Any other current model
 * becomes that engine's default. A native row with no configured model keeps a
 * selection that belongs to no engine, and otherwise selects the first catalog
 * model that belongs to no engine.
 * @param engine - the chosen row.
 * @param engines - the full roster.
 * @param current - the selection already shown, or null.
 * @param groups - catalog groups used for the native fallback and the engine's own models.
 * @returns close when the choice is already selected, none when no fallback model exists, or the selection to record.
 */
export declare function pickEngine(engine: EngineChoice, engines: readonly EngineChoice[], current: RouteSelection | null, groups: readonly NamedGroup[]): EnginePick;
/** Display-ready parts of the current route. */
export interface RouteDetails {
    readonly engine?: string;
    readonly model: string;
    readonly effort?: string;
}
/**
 * Resolve the display names of the current engine, model, and effort.
 * @param input - roster, selection, and catalog groups.
 * @returns the parts, or undefined before a selection exists.
 */
export declare function routeDetails(input: {
    readonly engines: readonly EngineChoice[] | undefined;
    readonly selection: RouteSelection | null;
    readonly groups: readonly NamedGroup[];
}): RouteDetails | undefined;
/**
 * Header text for the current engine, model, and effort.
 * @param input - roster, selection, and catalog groups.
 * @returns `Engine · Model · effort`, or undefined before a selection exists.
 */
export declare function routeSummary(input: {
    readonly engines: readonly EngineChoice[] | undefined;
    readonly selection: RouteSelection | null;
    readonly groups: readonly NamedGroup[];
}): string | undefined;
//# sourceMappingURL=route.d.ts.map