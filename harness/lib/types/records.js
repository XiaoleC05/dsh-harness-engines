/**
 * The harness plugin records and the two projections that fold them: the Session's binding,
 * published to clients as `modelSelectionLock`, and its external engine conversations.
 * @module
 */
import { z } from 'zod';
import { readHostRecord } from "./host.js";
/** Record of the binding a Session's first model step wrote. */
export const BOUND_RECORD = 'plugin:harness/bound';
/** Record of an external engine conversation opened for a Session. */
export const ENGINE_SESSION_RECORD = 'plugin:harness/engine-session';
/** Record of the last Session message an external engine conversation accepted. */
export const DELIVERED_RECORD = 'plugin:harness/delivered';
const bindingSchema = z.object({
    engine: z.string().min(1),
    preset: z.string().min(1).exactOptional(),
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1).exactOptional(),
    collaboration: z.boolean().exactOptional(),
}).strict();
const engineSessionRecordSchema = z.object({
    engine: z.string().min(1),
    externalSessionId: z.string().min(1),
    cwd: z.string().min(1),
}).strict();
const deliveredRecordSchema = z.object({
    engine: z.string().min(1),
    externalSessionId: z.string().min(1),
    throughMessageId: z.string().min(1),
}).strict();
const lockSchema = z.object({
    selection: z.object({
        provider: z.string().min(1),
        model: z.string().min(1),
        reasoningEffort: z.string().min(1).exactOptional(),
    }).strict(),
}).strict();
const bindingStateSchema = z.object({
    inheritedEventCount: z.number().int().nonnegative(),
    binding: bindingSchema.nullable(),
    lock: lockSchema.nullable(),
}).strict();
export const bindingProjection = {
    key: 'modelSelectionLock',
    stateVersion: 2,
    stateSchema: bindingStateSchema,
    init: (_header, inheritedEventCount) => ({ inheritedEventCount, binding: null, lock: null }),
    apply: (state, event) => {
        if (state.binding !== null)
            return state;
        const record = readHostRecord(event);
        if (record?.type !== BOUND_RECORD || record.seq < state.inheritedEventCount)
            return state;
        const parsed = bindingSchema.safeParse(record.data);
        if (!parsed.success)
            return state;
        const { provider, model, reasoningEffort } = parsed.data;
        return {
            ...state,
            binding: parsed.data,
            lock: { selection: { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } } },
        };
    },
    wire: {
        viewSchema: lockSchema.nullable(),
        view: state => state.lock,
        summary: false,
    },
};
const engineSessionStateSchema = z.object({
    externalSessionId: z.string().min(1),
    cwd: z.string().min(1),
    deliveredThrough: z.string().min(1).nullable(),
    inherited: z.boolean(),
}).strict();
const engineSessionsStateSchema = z.object({
    inheritedEventCount: z.number().int().nonnegative(),
    engines: z.record(z.string(), engineSessionStateSchema),
}).strict();
/**
 * Fold `plugin:harness/engine-session` and `plugin:harness/delivered` records into each engine's latest
 * conversation. A delivery record applies only to the conversation it names. A conversation recorded
 * inside the fork-inherited prefix is marked `inherited`. Invalid payloads are skipped, as a restored
 * record carries whatever an earlier build wrote.
 */
export const engineSessionsProjection = {
    key: 'harnessEngineSessions',
    stateVersion: 1,
    stateSchema: engineSessionsStateSchema,
    init: (_header, inheritedEventCount) => ({ inheritedEventCount, engines: {} }),
    apply: (state, event) => {
        const record = readHostRecord(event);
        if (record?.type === ENGINE_SESSION_RECORD) {
            const parsed = engineSessionRecordSchema.safeParse(record.data);
            if (!parsed.success)
                return state;
            const { engine, externalSessionId, cwd } = parsed.data;
            const next = {
                externalSessionId,
                cwd,
                deliveredThrough: null,
                inherited: record.seq < state.inheritedEventCount,
            };
            return { ...state, engines: { ...state.engines, [engine]: next } };
        }
        if (record?.type !== DELIVERED_RECORD)
            return state;
        const parsed = deliveredRecordSchema.safeParse(record.data);
        if (!parsed.success)
            return state;
        const current = state.engines[parsed.data.engine];
        if (current?.externalSessionId !== parsed.data.externalSessionId)
            return state;
        return {
            ...state,
            engines: { ...state.engines, [parsed.data.engine]: { ...current, deliveredThrough: parsed.data.throughMessageId } },
        };
    },
};
const engineChoiceSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    provider: z.string(),
    providers: z.array(z.string().min(1)).exactOptional(),
    model: z.string(),
    reasoningEffort: z.string().min(1).exactOptional(),
}).strict();
const engineRosterSchema = z.object({
    engines: z.array(engineChoiceSchema),
}).strict();
/**
 * Publish the composer engine button's roster. The folded state is the roster at initialization.
 * The wire view reads the live registry, so a checkpoint from an earlier registration still lists
 * engines that registered later.
 * @param read - current engines, including the native row.
 * @returns the projection definition.
 */
export function enginesProjection(read) {
    return {
        key: 'harnessEngines',
        stateVersion: 1,
        stateSchema: engineRosterSchema,
        init: () => read(),
        apply: (state) => state,
        wire: { viewSchema: engineRosterSchema, view: () => read(), summary: false },
    };
}
//# sourceMappingURL=records.js.map