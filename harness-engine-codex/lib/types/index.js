/**
 * Codex engine for the harness. Each Session bound to this engine keeps one `codex app-server --stdio`
 * process. Model steps are `turn/start` requests on a thread, resumed with `thread/resume` after the
 * process is released.
 * @module dsh-harness-engine-codex
 */
import { watch } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { invalidateCodexConfig, readCodexCatalogModel, readCodexConfigFile } from "./config-model.js";
import { openCodexConversation } from "./conversation.js";
export const name = 'harness-engine-codex';
export const inject = ['harness', 'subprocess'];
const APP_SERVER_ARGS = ['app-server', '--stdio'];
const permissionMode = z.union(['allow', 'ask', 'reject']);
const Model = z.object({
    id: z.string().min(1).required().description('Model id passed to the Codex thread.'),
    name: z.string().min(1).description('Name shown in model selectors; omission shows the id.'),
    default: z.boolean().default(false).description('Whether a blank session that switches to this engine records this model.'),
    contextWindow: z.natural().min(1).description('Combined request and response context in tokens.'),
    efforts: z.array(z.string().min(1)).default([]).description('Selectable reasoning efforts passed as turn effort.'),
    defaultEffort: z.string().min(1).description('Effort used when a session selects none.'),
    inputModalities: z.array(z.union(['text', 'image'])).default(['text']).description('Input modalities the model accepts.'),
});
const Route = z.object({
    displayName: z.string().min(1).required().description('Provider group name in model selectors.'),
    env: z.dict(z.string()).default({}).description('Literal environment entries for the Codex process.'),
    credentialEnv: z.dict(z.string()).default({}).description('Environment entries resolved from credential references, keyed by variable name.'),
    models: z.array(Model).required().description('Models of the route.'),
});
export const Config = z.object({
    engine: z.string().min(1).required().description('Engine identity recorded in session bindings.'),
    displayName: z.string().min(1).required().description('Display name in lock and failure messages.'),
    preset: z.string().min(1).required().description('Agent preset whose sessions this engine serves.'),
    command: z.string().min(1).required().description('Codex executable.'),
    configFile: z.string().min(1).description('Codex config.toml. The catalog model is its top-level model field; route models are the fallback.'),
    args: z.array(z.string()).default(APP_SERVER_ARGS).description('Arguments of the executable. Omission starts app-server --stdio.'),
    routes: z.dict(Route).required().description('Provider routes of the engine, keyed by route name.'),
    auxiliaryRoute: z.union([z.object({
            provider: z.string().min(1).required(),
            model: z.string().min(1).required(),
        }), z.const(undefined)]).description('Route answering auxiliary requests such as session titles.'),
    permission: z.object({
        presets: z.dict(permissionMode).default({ 'workspace-write': 'ask', 'danger-full-access': 'allow' }),
        fallback: permissionMode.default('reject'),
    }).default({}).description('Answers to permission requests by the session\'s permission preset.'),
    idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 60_000).description('Idle time after which a session\'s Codex process is released.'),
    approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description('Time after which an unanswered permission request is denied.'),
    startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(60_000).description('Bound for startup.'),
    cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(10_000).description('Wait for a cancelled turn before the process is released.'),
    disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6_000).description('Grace after stdin EOF before termination.'),
    disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3_000).description('Grace between termination tiers.'),
});
function listedModels(models) {
    return models.map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
        ...model.efforts === undefined || model.efforts.length === 0 ? {} : { efforts: model.efforts },
        ...model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort },
        inputModalities: model.inputModalities ?? ['text'],
    }));
}
function policyModel(models) {
    return models.find(model => model.default === true) ?? models[0];
}
function included(efforts, preferred) {
    return preferred !== undefined && efforts.includes(preferred) ? preferred : undefined;
}
function widest(...values) {
    let best;
    for (const value of values) {
        if (value !== undefined && (best === undefined || value > best))
            best = value;
    }
    return best;
}
function fromConfig(found, fallback) {
    const known = fallback.find(model => model.id === found.id);
    const policy = policyModel(fallback);
    const catalog = found.catalogFile === undefined ? undefined : readCodexCatalogModel(found.catalogFile, found.id);
    const efforts = [...(catalog?.efforts.length ? catalog.efforts : known?.efforts ?? policy?.efforts ?? [])];
    const defaultEffort = included(efforts, found.effort)
        ?? included(efforts, catalog?.defaultEffort)
        ?? included(efforts, known?.defaultEffort ?? policy?.defaultEffort);
    const contextWindow = widest(found.contextWindow, known?.contextWindow, policy?.contextWindow, catalog?.contextWindow);
    return [{
            id: found.id,
            name: known?.name ?? found.id,
            default: true,
            ...contextWindow === undefined ? {} : { contextWindow },
            ...efforts.length === 0 ? {} : { efforts },
            ...defaultEffort === undefined ? {} : { defaultEffort },
            inputModalities: known?.inputModalities ?? policy?.inputModalities ?? ['text'],
        }];
}
function harnessRoutes(routes, read) {
    return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
            displayName: route.displayName,
            env: route.env ?? {},
            credentialEnv: route.credentialEnv ?? {},
            get models() { return listedModels(read(route)); },
        }]));
}
function selectionOf(engine, routes, read) {
    for (const [provider, route] of Object.entries(routes)) {
        const marked = read(route).find(model => model.default === true);
        if (marked !== undefined)
            return { provider, model: marked.id };
    }
    for (const [provider, route] of Object.entries(routes)) {
        const first = read(route)[0];
        if (first !== undefined)
            return { provider, model: first.id };
    }
    throw new Error(`harness-engine-codex "${engine}": routes must list at least one model`);
}
/**
 * Register the configured Codex engine on `ctx.harness` for this plugin's lifetime.
 * Catalog rows are read from `configFile` when it is set. The Codex process starts only when a Session opens a turn.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export function apply(ctx, config) {
    const resolved = config;
    const permission = resolved.permission;
    const configFile = resolved.configFile === undefined ? undefined : (isAbsolute(resolved.configFile) ? resolved.configFile : resolve(resolved.configFile));
    let reportedFallback = false;
    const read = (route) => {
        if (configFile === undefined)
            return route.models;
        const derived = readCodexConfigFile(configFile);
        if (derived === undefined) {
            if (!reportedFallback) {
                reportedFallback = true;
                ctx.logger.warn(`harness-engine-codex "${resolved.engine}": ${configFile} has no usable model; using configured models`);
            }
            return route.models;
        }
        reportedFallback = false;
        return fromConfig(derived, route.models);
    };
    const routes = harnessRoutes(resolved.routes, read);
    const spec = {
        displayName: resolved.displayName,
        command: resolved.command,
        args: resolved.args,
        startTimeoutMs: resolved.startTimeoutMs,
        cancelGraceMs: resolved.cancelGraceMs,
        disposeEofGraceMs: resolved.disposeEofGraceMs,
        disposeGraceMs: resolved.disposeGraceMs,
        spawn: request => ctx.subprocess.spawn(request),
        warn: (message, error) => { ctx.logger.warn(`harness-engine-codex "${resolved.engine}": ${message}: %o`, error); },
    };
    ctx.harness.registerEngine({
        id: resolved.engine,
        displayName: resolved.displayName,
        preset: resolved.preset,
        routes,
        get defaultModel() { return selectionOf(resolved.engine, resolved.routes, read); },
        ...resolved.auxiliaryRoute === undefined ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
        permission: { presets: permission.presets, fallback: permission.fallback },
        idleTimeoutMs: resolved.idleTimeoutMs,
        ...resolved.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
        open: request => openCodexConversation(spec, request),
    });
    if (configFile !== undefined)
        watchConfig(ctx, resolved.engine, configFile, routes);
}
/** Reload the composer catalog when CC Switch rewrites the shared Codex config. */
function watchConfig(ctx, engine, file, routes) {
    let previous = catalogKey(routes);
    let timer;
    const watchers = new Map();
    let catalog = readCodexConfigFile(file)?.catalogFile;
    function changed(dir, filename) {
        const path = filename === null ? undefined : join(dir, filename.toString());
        if (path !== undefined && path !== file && path !== catalog)
            return;
        if (timer !== undefined)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = undefined;
            invalidateCodexConfig(file);
            catalog = readCodexConfigFile(file)?.catalogFile;
            if (catalog !== undefined)
                invalidateCodexConfig(catalog);
            updateWatchers();
            const next = catalogKey(routes);
            if (next === previous)
                return;
            previous = next;
            for (const provider of Object.keys(routes))
                ctx.emit('llm/models-updated', provider);
        }, 200);
    }
    function updateWatchers() {
        const dirs = new Set([dirname(file)]);
        if (catalog !== undefined)
            dirs.add(dirname(catalog));
        for (const [dir, watcher] of watchers) {
            if (dirs.has(dir))
                continue;
            watcher.close();
            watchers.delete(dir);
        }
        for (const dir of dirs) {
            if (watchers.has(dir))
                continue;
            try {
                const watcher = watch(dir, { persistent: false }, (_event, filename) => changed(dir, filename));
                watchers.set(dir, watcher);
                watcher.on('error', (error) => {
                    ctx.logger.warn(`harness-engine-codex "${engine}": stopped watching ${dir}: %o`, error);
                    if (watchers.get(dir) === watcher)
                        watchers.delete(dir);
                    watcher.close();
                });
            }
            catch (error) {
                ctx.logger.warn(`harness-engine-codex "${engine}": not watching ${dir}: %o`, error);
            }
        }
    }
    updateWatchers();
    ctx.effect(() => () => {
        if (timer !== undefined)
            clearTimeout(timer);
        for (const watcher of watchers.values())
            watcher.close();
        watchers.clear();
    }, `harness-engine-codex "${engine}": config watch`);
}
function catalogKey(routes) {
    return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map(model => `${model.id}\t${model.name}\t${model.contextWindow ?? ''}\t${model.defaultEffort ?? ''}\t${(model.efforts ?? []).join(',')}\t${(model.inputModalities ?? ['text']).join(',')}`).join('\n')}`).join('\n');
}
//# sourceMappingURL=index.js.map