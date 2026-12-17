import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { z } from 'zod';
import schema from '@deepseek-ai/schemastery';
import { SETTINGS_CHANNEL } from "./preferences.js";
import { openSwitch, readSwitch, switchEnvironment, switchLauncher } from "./switch.js";
import { HarnessEngineError } from "./error.js";
const label = schema.string().min(1).max(256).required();
export const customEngineSchema = schema.array(schema.object({
    id: label, name: label, command: schema.string().min(1).max(2048).required(), args: schema.array(schema.string()).default([]), model: label,
})).default([]).volatile();
export const preferenceSchema = schema.array(schema.object({
    id: label,
    switchName: schema.string().min(1).max(256),
    fallback: schema.union([schema.object({ provider: label, model: label, automatic: schema.boolean() }), schema.const(undefined)]),
    preferred: schema.union([schema.object({ provider: label, model: label }), schema.const(undefined)]),
    idleTimeoutMs: schema.natural().min(1).max(MAX_TIMER_DELAY_MS),
    models: schema.array(schema.object({
        provider: label,
        id: label,
        name: label,
        contextWindow: schema.natural().min(1).max(Number.MAX_SAFE_INTEGER),
        efforts: schema.array(label).default([]),
        defaultEffort: schema.string().min(1),
        inputModalities: schema.array(schema.union(['text', 'image'])).default(['text']),
    })).default([]),
})).default([]).volatile();
export const sessionDefaultsSchema = schema.object({
    selection: schema.union([
        schema.object({ provider: label, model: label, reasoningEffort: schema.string().min(1).max(256) }),
        schema.const(undefined),
    ]),
    collaboration: schema.boolean(),
}).default(undefined).volatile();
const name = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f]+$/u);
const fallback = z.object({ provider: name, model: name, automatic: z.boolean().exactOptional() }).strict();
const selection = z.object({ provider: name, model: name, reasoningEffort: name.exactOptional() }).strict();
const sessionDefaults = z.object({
    selection: selection.exactOptional(),
    collaboration: z.boolean().exactOptional(),
}).strict();
const request = z.object({
    revision: z.number().int().nonnegative(),
    preferences: z.object({
        id: name,
        switchName: name.exactOptional(),
        fallback: fallback.exactOptional(),
        preferred: z.object({ provider: name, model: name }).strict().exactOptional(),
        idleTimeoutMs: z.number().int().positive().max(MAX_TIMER_DELAY_MS).exactOptional(),
        models: z.array(z.object({
            provider: name, id: name, name,
            contextWindow: z.number().int().positive().exactOptional(),
            efforts: z.array(name).max(32).exactOptional(),
            defaultEffort: name.exactOptional(),
            inputModalities: z.array(z.enum(['text', 'image'])).max(2).exactOptional(),
        }).strict()).max(512),
    }).strict(),
}).strict();
const defaultsRequest = z.object({
    revision: z.number().int().nonnegative(),
    sessionDefaults,
}).strict();
export function validPreferences(value, source) {
    if (!source)
        return value.id === 'deepseek-harness' && !value.models.length && value.idleTimeoutMs === undefined;
    const seen = new Set();
    for (const row of value.models) {
        const key = JSON.stringify([row.provider, row.id]);
        const efforts = row.efforts ?? [];
        if (!Object.hasOwn(source.routes, row.provider) || seen.has(key)
            || new Set(efforts).size !== efforts.length || (row.defaultEffort && !efforts.includes(row.defaultEffort))
            || (row.inputModalities && !row.inputModalities.includes('text')))
            return false;
        seen.add(key);
    }
    const choice = value.preferred;
    return !choice || seen.has(JSON.stringify([choice.provider, choice.model]))
        || (Object.hasOwn(source.routes, choice.provider) && source.routes[choice.provider]?.models.some(m => m.id === choice.model) === true);
}
/** Only model facts go over the wire, including for third-party engines. */
export function modelRows(engine) {
    return Object.entries(engine.routes).flatMap(([provider, route]) => route.models.map(({ id, name, contextWindow, efforts, defaultEffort, inputModalities }) => ({
        provider, id, name,
        ...contextWindow === undefined ? {} : { contextWindow },
        ...efforts === undefined ? {} : { efforts },
        ...defaultEffort === undefined ? {} : { defaultEffort },
        ...inputModalities === undefined ? {} : { inputModalities },
    })));
}
/** Keep source getters live so CC Switch writes and user edits both reach the next lookup. */
export function configuredEngine(source, read) {
    const routes = Object.fromEntries(Object.entries(source.routes).map(([provider, route]) => [
        provider, {
            get displayName() { return route.displayName; },
            get env() { return route.env; },
            get credentialEnv() { return route.credentialEnv; },
            get models() {
                const overrides = read()?.models.filter(row => row.provider === provider);
                const original = route.models;
                if (!overrides?.length)
                    return original;
                const models = new Map(original.map(model => [model.id, model]));
                for (const model of overrides)
                    models.set(model.id, model);
                return [...models.values()];
            },
        },
    ]));
    return {
        ...source,
        routes,
        get defaultModel() {
            const choice = read()?.preferred;
            return choice && Object.hasOwn(routes, choice.provider) && routes[choice.provider]?.models.some(row => row.id === choice.model)
                ? choice : source.defaultModel;
        },
        get idleTimeoutMs() { return read()?.idleTimeoutMs ?? source.idleTimeoutMs; },
        open: input => source.open(input),
    };
}
export function mountEngineSettings(ctx, source) {
    const ns = ctx.fiber.entry?.options.id ?? 'harness';
    let forms;
    ctx.inject(['settings'], child => {
        forms = child.settings;
        child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
        child.effect(() => () => { forms = undefined; });
    });
    const revision = () => forms?.writable
        ? forms.describe({ redactSecrets: true }).find(row => row.ns === ns)?.revision ?? null : null;
    // RPC 注册要写入 WebServer，二者都就绪再挂载。
    ctx.inject(['connection', 'webServer'], child => {
        child.connection.rpc.handle(SETTINGS_CHANNEL, async (method, payload, signal, peer) => {
            const fail = (code) => ({ ok: false, error: { code, message: code, details: {} } });
            if (peer.principal.kind !== 'owner')
                return fail('forbidden');
            signal.throwIfAborted();
            try {
                if (method === 'roster')
                    return { ok: true, value: source.roster() };
                if (method === 'processes') {
                    if (typeof payload !== 'string' || !payload || payload.length > 512)
                        return fail('invalid');
                    return { ok: true, value: source.processStatus(payload) };
                }
                if (method === 'open-switch') {
                    await openSwitch();
                    return { ok: true, value: null };
                }
                if (method === 'add-engine' || method === 'remove-engine') {
                    if (!forms?.writable)
                        return fail('readonly');
                    const expected = revision();
                    if (expected === null)
                        return fail('readonly');
                    const parsed = z.object({
                        id: z.string().regex(/^acp-[a-z][a-z0-9-]{0,42}$/u),
                        name, command: z.string().trim().min(1).max(2048).regex(/^[^\x00-\x1f]+$/u),
                        model: name, args: z.array(z.string().max(2048).regex(/^[^\x00-\x1f]*$/u)).max(32),
                    }).strict();
                    let custom = [...source.custom()];
                    if (method === 'add-engine') {
                        const config = parsed.safeParse(payload);
                        if (!config.success || !source.canAdd(config.data.id) || custom.some(row => row.id === config.data.id))
                            return fail('invalid-engine');
                        custom.push(config.data);
                    }
                    else {
                        if (typeof payload !== 'string' || !custom.some(row => row.id === payload))
                            return fail('invalid-engine');
                        custom = custom.filter(row => row.id !== payload);
                    }
                    signal.throwIfAborted();
                    await forms.update(ns, { customEngines: custom }, expected);
                    return { ok: true, value: null };
                }
                if (method === 'provider' || method === 'fallback') {
                    if (!forms?.writable)
                        return fail('readonly');
                    const expected = revision();
                    const choice = z.object({ id: name, value: z.union([name, fallback, z.null()]) }).strict().parse(payload);
                    const base = source.read().engines.find(row => row.id === choice.id);
                    if (expected === null || !base)
                        return fail('invalid');
                    const preferences = { ...base.preferences };
                    if (method === 'provider') {
                        if (choice.value === null)
                            delete preferences.switchName;
                        else if (typeof choice.value === 'string') {
                            await switchEnvironment(choice.id, choice.value);
                            preferences.switchName = choice.value;
                        }
                        else
                            return fail('invalid');
                    }
                    else {
                        if (choice.value === null)
                            delete preferences.fallback;
                        else if (typeof choice.value === 'object') {
                            const { provider, model } = choice.value;
                            if (!(await ctx.llm.listModels(provider)).some(row => row.id === model))
                                return fail('invalid');
                            preferences.fallback = choice.value;
                        }
                        else
                            return fail('invalid');
                    }
                    signal.throwIfAborted();
                    await forms.update(ns, { enginePreferences: [...source.preferences().filter(r => r.id !== choice.id), preferences] }, expected);
                    return { ok: true, value: null };
                }
                if (method === 'save') {
                    const parsed = request.safeParse(payload);
                    if (!parsed.success)
                        return fail('invalid');
                    const { preferences, revision: expected } = parsed.data;
                    if (!forms?.writable)
                        return fail('readonly');
                    if (revision() !== expected)
                        return fail('conflict');
                    if (!await source.validate(preferences))
                        return fail('invalid');
                    const rows = source.preferences().filter(row => row.id !== preferences.id);
                    const old = source.preferences().find(row => row.id === preferences.id);
                    if (old?.switchName)
                        preferences.switchName = old.switchName;
                    else
                        delete preferences.switchName;
                    if (old?.fallback)
                        preferences.fallback = { ...old.fallback };
                    else
                        delete preferences.fallback;
                    if (preferences.models.length || preferences.preferred || preferences.idleTimeoutMs || preferences.switchName || preferences.fallback)
                        rows.push(preferences);
                    signal.throwIfAborted();
                    await forms.update(ns, { enginePreferences: rows }, expected);
                }
                else if (method === 'save-session-defaults') {
                    const parsed = defaultsRequest.safeParse(payload);
                    if (!parsed.success)
                        return fail('invalid');
                    if (!forms?.writable)
                        return fail('readonly');
                    if (revision() !== parsed.data.revision)
                        return fail('conflict');
                    if (!await source.validateSessionDefaults(parsed.data.sessionDefaults))
                        return fail('invalid');
                    signal.throwIfAborted();
                    await forms.update(ns, { sessionDefaults: parsed.data.sessionDefaults }, parsed.data.revision);
                }
                else if (method !== 'load')
                    return { ok: true, value: await source.operate(method, payload, signal) };
                const doc = {
                    ...source.read(), sessionDefaults: source.sessionDefaults() ?? {},
                    revision: revision(), providers: await readSwitch(), canOpenSwitch: !!switchLauncher(),
                };
                return { ok: true, value: doc };
            }
            catch (error) {
                if (signal.aborted)
                    throw error;
                if (error instanceof z.ZodError)
                    return fail('invalid');
                if (error instanceof HarnessEngineError) {
                    return { ok: false, error: { code: error.code, message: error.message, details: {} } };
                }
                if (error instanceof Error && ['no-process', 'unsupported', 'invalid', 'unsupported-provider', 'subagents-unavailable', 'invalid-engine'].includes(error.message))
                    return fail(error.message);
                return fail(error instanceof Error && Reflect.get(error, 'code') === 'SETTINGS_CONFLICT' ? 'conflict' : 'unavailable');
            }
        });
    });
}
//# sourceMappingURL=engine-settings.js.map