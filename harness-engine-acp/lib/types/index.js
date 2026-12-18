/**
 * Generic ACP engine for the harness: each Session bound to this engine's preset keeps one long-lived ACP agent
 * process and one ACP session, and every model step of the Session is one `session/prompt` turn. One plugin row
 * configures one engine, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`).
 * @module dsh-harness-engine-acp
 */
import { existsSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import z from '@deepseek-ai/schemastery';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { openAcpConversation } from "./conversation.js";
import { acpModelsFromSession, agySwitchSettingsFile, invalidateAgyCatalog, readAgyCatalogFile, resolveAgyCatalogFile } from "./model-catalog.js";
export const name = 'harness-engine-acp';
export const inject = ['harness', 'subprocess'];
/** Deprecated gateway model excluded unless a config explicitly overrides the list. */
const DEFAULT_UNAVAILABLE_MODELS = ['gemini-4-argon'];
const permissionMode = z.union(['allow', 'ask', 'reject']);
const Model = z.object({
    id: z.string().min(1).required().description('Model id the engine accepts.'),
    name: z.string().min(1).description('Name shown in model selectors; omission shows the id.'),
    default: z.boolean().default(false).description('Whether a blank session that switches to this engine records this model.'),
    contextWindow: z.natural().min(1).description('Combined request and response context in tokens.'),
    efforts: z.array(z.string().min(1)).default([]).description('Selectable reasoning efforts, from least to greatest.'),
    defaultEffort: z.string().min(1).description('Effort used when a session selects none.'),
    inputModalities: z.array(z.union(['text', 'image'])).default(['text']).description('Input modalities the model accepts.'),
});
const Route = z.object({
    displayName: z.string().min(1).required().description('Provider group name in model selectors.'),
    env: z.dict(z.string()).default({}).description('Literal environment entries for the engine process.'),
    credentialEnv: z.dict(z.string()).default({}).description('Environment entries resolved from credential references, keyed by variable name.'),
    models: z.array(Model).required().description('Models of the route.'),
});
export const Config = z.object({
    engine: z.string().min(1).required().description('Engine identity recorded in session bindings.'),
    displayName: z.string().min(1).required().description('Display name in lock and failure messages.'),
    preset: z.string().min(1).required().description('Agent preset whose sessions this engine serves.'),
    command: z.string().min(1).required().description('Executable started for each session\'s conversation.'),
    modelCatalogFile: z.string().min(1).description('Antigravity config.json with models.list; explicit path. When omitted, antigravity discovers it from CC Switch agyConfigDir or ~/.gemini; route models are the fallback.'),
    modelsFromAcp: z.boolean().default(false).description('Read the live route model catalog from the ACP session/new models.availableModels response; route models are the fallback.'),
    modelCatalogWatchFile: z.string().min(1).description('Local file whose changes trigger a new ACP models.availableModels probe; ~ expands to the home directory.'),
    unavailableModels: z.array(z.string().min(1)).default([...DEFAULT_UNAVAILABLE_MODELS]).description('Model ids excluded from the derived and static catalog. Defaults to gemini-4-argon; pass an empty array to restore it. Keep at least one model per route.'),
    args: z.array(z.string()).default([]).description('Arguments of the executable.'),
    modelArgs: z.union([z.object({
            insertAt: z.natural().required(),
            model: z.array(z.string()).required(),
            effort: z.array(z.string()).default([]),
        }), z.const(undefined)]).description('Model and effort arguments inserted into args; {model} and {effort} are replaced.'),
    configOptions: z.union([z.object({
            model: z.string().min(1),
            effort: z.string().min(1),
        }), z.const(undefined)]).description('ACP session configuration options that receive the model id and the effort.'),
    authenticate: z.union([z.object({
            methodId: z.string().min(1).required(),
        }), z.const(undefined)]).description('Authentication method used when the agent answers auth_required.'),
    resume: z.array(z.union(['resume', 'load'])).default(['resume', 'load']).description('Resumption methods tried in order.'),
    routes: z.dict(Route).required().description('Provider routes of the engine, keyed by route name.'),
    auxiliaryRoute: z.union([z.object({
            provider: z.string().min(1).required(),
            model: z.string().min(1).required(),
        }), z.const(undefined)]).description('Route answering auxiliary requests such as session titles.'),
    permission: z.object({
        presets: z.dict(permissionMode).default({ 'workspace-write': 'ask', 'danger-full-access': 'allow' }),
        fallback: permissionMode.default('reject'),
    }).default({}).description('Answers to permission requests by the session\'s permission preset.'),
    idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 60_000).description('Idle time after which a session\'s agent process is released.'),
    approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description('Time after which an unanswered permission request is denied.'),
    startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(60_000).description('Bound for each startup request.'),
    cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(10_000).description('Wait for the agent to end a cancelled prompt.'),
    disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6_000).description('Grace after stdin EOF before termination.'),
    disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3_000).description('Grace between termination tiers.'),
});
/**
 * Resolve configured routes, keeping every model's id as its default name.
 * @param routes - validated route configuration.
 * @returns harness route descriptions.
 */
function harnessRoutes(routes, read) {
    return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
            displayName: route.displayName,
            env: route.env ?? {},
            credentialEnv: route.credentialEnv ?? {},
            get models() { return listedModels(read(route)); },
        }]));
}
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
/** Map derived agy families onto route rows, retaining configured names and effort defaults. */
function withPolicy(derived, fallback) {
    const policy = fallback.find(model => model.default === true) ?? fallback[0];
    return derived.map(row => {
        const known = fallback.find(entry => entry.id === row.id);
        const efforts = [...row.efforts.length > 0 ? row.efforts : (known?.efforts ?? policy?.efforts ?? [])];
        const preferredEffort = row.defaultEffort ?? known?.defaultEffort ?? policy?.defaultEffort;
        const defaultEffort = preferredEffort !== undefined && efforts.includes(preferredEffort) ? preferredEffort : undefined;
        const contextWindow = row.contextWindow ?? known?.contextWindow ?? policy?.contextWindow;
        const inputModalities = row.inputModalities.length > 0 ? [...row.inputModalities] : (known?.inputModalities ?? policy?.inputModalities ?? ['text']);
        return {
            id: row.id,
            name: known?.name ?? row.name,
            default: row.default,
            ...contextWindow === undefined ? {} : { contextWindow },
            ...efforts.length === 0 ? {} : { efforts },
            ...defaultEffort === undefined ? {} : { defaultEffort },
            inputModalities,
        };
    });
}
/**
 * The model a blank Session records when it switches to this engine: the first model marked `default`, else the
 * first model of the first route.
 */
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
    throw new Error(`harness-engine-acp "${engine}": routes must list at least one model`);
}
/**
 * Register the configured ACP engine on `ctx.harness` for this plugin's lifetime.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export function apply(ctx, config) {
    // Schemastery (Config) has already filled every defaulted field.
    const resolved = config;
    const permission = resolved.permission;
    // Auto-discovery targets agy only; other ACP rows must opt in with modelCatalogFile.
    const explicitCatalog = resolved.modelCatalogFile !== undefined;
    const autoCatalog = !explicitCatalog && resolved.engine === 'antigravity';
    let catalogFile = explicitCatalog
        ? resolveAgyCatalogFile(resolved.modelCatalogFile)
        : autoCatalog ? resolveAgyCatalogFile(undefined) : undefined;
    const refreshCatalogFile = () => {
        if (!autoCatalog)
            return false;
        let next;
        try {
            next = resolveAgyCatalogFile(undefined);
        }
        catch {
            next = undefined;
        }
        if (next === catalogFile)
            return false;
        invalidateAgyCatalog(catalogFile);
        invalidateAgyCatalog(next);
        catalogFile = next;
        return true;
    };
    let reportedFallback = false;
    const unavailable = new Set((resolved.unavailableModels ?? DEFAULT_UNAVAILABLE_MODELS).map(id => id.trim()).filter(id => id.length > 0));
    const visible = (models) => unavailable.size === 0 ? models : models.filter(model => !unavailable.has(model.id));
    let liveModels;
    const read = (route) => {
        if (liveModels !== undefined)
            return visible(liveModels);
        refreshCatalogFile();
        if (catalogFile === undefined)
            return visible(route.models);
        const derived = readAgyCatalogFile(catalogFile);
        if (derived === undefined) {
            if (!reportedFallback) {
                reportedFallback = true;
                ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${catalogFile} has no usable agy models; using configured models`);
            }
            return visible(route.models);
        }
        reportedFallback = false;
        return visible(withPolicy(derived, route.models));
    };
    const spec = {
        displayName: resolved.displayName,
        command: resolved.command,
        args: resolved.args,
        ...resolved.modelArgs === undefined ? {} : {
            modelArgs: { insertAt: resolved.modelArgs.insertAt, model: resolved.modelArgs.model, effort: resolved.modelArgs.effort ?? [] },
        },
        ...resolved.configOptions === undefined ? {} : { configOptions: resolved.configOptions },
        ...resolved.authenticate === undefined ? {} : { authenticate: resolved.authenticate },
        resume: resolved.resume,
        startTimeoutMs: resolved.startTimeoutMs,
        cancelGraceMs: resolved.cancelGraceMs,
        disposeEofGraceMs: resolved.disposeEofGraceMs,
        disposeGraceMs: resolved.disposeGraceMs,
        spawn: request => ctx.subprocess.spawn(request),
        warn: (message, error) => { ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${message}: %o`, error); },
        onModelReceipt: receipt => {
            ctx.logger.info(`harness-engine-acp "${resolved.engine}": model selection ${receipt.completed === null ? 'accepted' : 'completed'} %o`, receipt);
        },
    };
    const routes = harnessRoutes(resolved.routes, read);
    ctx.harness.registerEngine({
        id: resolved.engine,
        launch: { command: resolved.command, args: resolved.args },
        displayName: resolved.displayName,
        preset: resolved.preset,
        routes,
        get defaultModel() { return selectionOf(resolved.engine, resolved.routes, read); },
        ...resolved.auxiliaryRoute === undefined ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
        permission: { presets: permission.presets, fallback: permission.fallback },
        idleTimeoutMs: resolved.idleTimeoutMs,
        ...resolved.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
        open: request => openAcpConversation(spec, request),
    });
    if (catalogFile !== undefined || autoCatalog)
        watchCatalog(ctx, resolved.engine, () => catalogFile, refreshCatalogFile, autoCatalog, routes);
    if (resolved.modelsFromAcp === true) {
        const entry = Object.entries(resolved.routes)[0];
        if (entry !== undefined) {
            const [providerName, primary] = entry;
            const watchFile = resolved.modelCatalogWatchFile === undefined ? undefined : expandCatalogPath(resolved.modelCatalogWatchFile);
            let lastCatalogKey = modelCatalogKey(primary.models);
            let repairingDefault = false;
            const repairStaleDefault = () => {
                if (repairingDefault)
                    return;
                try {
                    const service = ctx.get('agentDefaultModel');
                    const current = service?.currentSelection?.();
                    if (current === undefined || current.provider !== providerName || typeof current.model !== 'string')
                        return;
                    const listed = liveModels?.find(model => model.id === current.model);
                    const effort = typeof current.reasoningEffort === 'string' ? current.reasoningEffort : undefined;
                    if (listed !== undefined && (effort === undefined || (listed.efforts ?? []).includes(effort)))
                        return;
                    const chosen = listed ?? liveModels?.find(model => model.default === true) ?? liveModels?.[0];
                    if (chosen === undefined || typeof service?.saveSelection !== 'function')
                        return;
                    repairingDefault = true;
                    void Promise.resolve(service.saveSelection({
                        provider: providerName, model: chosen.id,
                        ...chosen.defaultEffort === undefined ? {} : { reasoningEffort: chosen.defaultEffort },
                    })).then(() => {
                        repairingDefault = false;
                        for (const provider of Object.keys(routes))
                            ctx.emit('llm/models-updated', provider);
                    }, (error) => {
                        repairingDefault = false;
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not repair stale default model: %o`, error);
                    });
                }
                catch (error) {
                    repairingDefault = false;
                    ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not inspect the default model: %o`, error);
                }
            };
            const ingest = (raw) => {
                if (disposed)
                    return;
                const derived = acpModelsFromSession(raw, primary.models);
                if (derived === undefined)
                    return;
                liveModels = derived.map(toModelConfig);
                repairStaleDefault();
                const next = modelCatalogKey(liveModels);
                if (next === lastCatalogKey)
                    return;
                lastCatalogKey = next;
                for (const provider of Object.keys(routes))
                    ctx.emit('llm/models-updated', provider);
            };
            let disposed = false;
            let probing = false;
            let pending = false;
            let activeProbe;
            let timer;
            let watcher;
            const probe = () => {
                if (disposed)
                    return;
                if (probing) {
                    pending = true;
                    return;
                }
                probing = true;
                pending = false;
                const controller = new AbortController();
                activeProbe = controller;
                const seed = liveModels?.[0]?.id ?? primary.models[0]?.id ?? 'probe';
                const request = {
                    provider: providerName, model: seed, cwd: process.cwd(), env: { ...primary.env }, signal: controller.signal,
                };
                const probeSpec = { ...spec, onModels: raw => { ingest(raw); controller.abort(); } };
                void openAcpConversation(probeSpec, request).then(conversation => conversation.close(), (error) => {
                    if (controller.signal.aborted)
                        return;
                    ctx.logger.warn(`harness-engine-acp "${resolved.engine}": live model probe failed: %o`, error);
                }).finally(() => {
                    if (activeProbe === controller)
                        activeProbe = undefined;
                    probing = false;
                    if (pending) {
                        pending = false;
                        probe();
                    }
                });
            };
            const schedule = () => {
                if (timer !== undefined)
                    clearTimeout(timer);
                timer = setTimeout(() => { timer = undefined; probe(); }, 300);
            };
            if (watchFile !== undefined) {
                try {
                    watcher = watch(dirname(watchFile), { persistent: false }, (_event, filename) => {
                        if (filename != null && basename(filename.toString()) !== basename(watchFile))
                            return;
                        schedule();
                    });
                    watcher.on('error', (error) => {
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": stopped watching ${watchFile}: %o`, error);
                        try {
                            watcher?.close();
                        }
                        catch { }
                        watcher = undefined;
                    });
                }
                catch (error) {
                    ctx.logger.warn(`harness-engine-acp "${resolved.engine}": not watching ${watchFile}: %o`, error);
                }
            }
            ctx.effect(() => () => {
                disposed = true;
                pending = false;
                if (timer !== undefined)
                    clearTimeout(timer);
                try {
                    watcher?.close();
                }
                catch { }
                watcher = undefined;
                activeProbe?.abort();
            }, `harness-engine-acp "${resolved.engine}": live model watch`);
            probe();
        }
    }
    if (typeof ctx.harness.registerAcpFactory === 'function') {
        ctx.effect(() => ctx.harness.registerAcpFactory(({ id, name, command, args, model }) => {
            const custom = {
                displayName: name, command, args, discoverModel: true, resume: ['resume', 'load'],
                startTimeoutMs: spec.startTimeoutMs, cancelGraceMs: spec.cancelGraceMs,
                disposeEofGraceMs: spec.disposeEofGraceMs, disposeGraceMs: spec.disposeGraceMs,
                spawn: spec.spawn,
                warn: (message, error) => { ctx.logger.warn(`harness-engine-acp "${id}": ${message}: %o`, error); },
            };
            return {
                id, displayName: name, preset: 'harness-' + id,
                launch: { command, args },
                routes: harnessRoutes({ [id]: { displayName: name, models: [{ id: model }] } }, route => route.models),
                defaultModel: { provider: id, model },
                permission: { presets: {}, fallback: 'ask' },
                idleTimeoutMs: resolved.idleTimeoutMs,
                open: request => openAcpConversation(custom, request),
            };
        }), 'harness-engine-acp factory');
    }
}
/** Reload the composer catalog when agy rewrites its config or CC Switch changes `agyConfigDir`. */
function watchCatalog(ctx, engine, fileOf, refresh, watchSwitchSettings, routes) {
    let previous = catalogKey(routes);
    let timer;
    let fileWatcher;
    let fileDir;
    let fileBase;
    let settingsWatcher;
    function closeFileWatcher() {
        try {
            fileWatcher?.close();
        }
        catch { /* already closed */ }
        fileWatcher = undefined;
        fileDir = undefined;
        fileBase = undefined;
    }
    function schedule() {
        if (timer !== undefined)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = undefined;
            invalidateAgyCatalog();
            refresh();
            attachFileWatcher();
            const next = catalogKey(routes);
            if (next === previous)
                return;
            previous = next;
            for (const provider of Object.keys(routes))
                ctx.emit('llm/models-updated', provider);
        }, 200);
    }
    function attachFileWatcher() {
        const file = fileOf();
        if (file === undefined) {
            closeFileWatcher();
            return;
        }
        const dir = dirname(file);
        const base = basename(file);
        if (fileWatcher !== undefined && dir === fileDir && base === fileBase)
            return;
        closeFileWatcher();
        try {
            const watcher = watch(dir, { persistent: false }, (_event, filename) => {
                if (filename != null && basename(filename.toString()) !== base)
                    return;
                schedule();
            });
            watcher.on('error', (error) => {
                ctx.logger.warn(`harness-engine-acp "${engine}": stopped watching ${file}: %o`, error);
                if (fileWatcher === watcher)
                    closeFileWatcher();
            });
            fileWatcher = watcher;
            fileDir = dir;
            fileBase = base;
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : 'watch failed';
            ctx.logger.warn(`harness-engine-acp "${engine}": not watching ${file}: ${detail}`);
        }
    }
    attachFileWatcher();
    if (watchSwitchSettings) {
        const settingsFile = agySwitchSettingsFile();
        const settingsDir = dirname(settingsFile);
        const settingsBase = basename(settingsFile);
        try {
            if (existsSync(settingsDir)) {
                settingsWatcher = watch(settingsDir, { persistent: false }, (_event, filename) => {
                    if (filename != null && basename(filename.toString()) !== settingsBase)
                        return;
                    schedule();
                });
                settingsWatcher.on('error', (error) => {
                    ctx.logger.warn(`harness-engine-acp "${engine}": stopped watching CC Switch settings: %o`, error);
                    try {
                        settingsWatcher?.close();
                    }
                    catch { /* already closed */ }
                    settingsWatcher = undefined;
                });
            }
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : 'watch failed';
            ctx.logger.warn(`harness-engine-acp "${engine}": not watching CC Switch settings: ${detail}`);
        }
    }
    ctx.effect(() => () => {
        if (timer !== undefined)
            clearTimeout(timer);
        closeFileWatcher();
        try {
            settingsWatcher?.close();
        }
        catch { /* already closed */ }
        settingsWatcher = undefined;
    }, `harness-engine-acp "${engine}": catalog watch`);
}
/** Expand a leading `~` in a configured watch path. */
function expandCatalogPath(file) {
    if (file === '~')
        return homedir();
    if (file.startsWith('~/') || file.startsWith('~\\'))
        return join(homedir(), file.slice(2));
    return file;
}
function toModelConfig(model) {
    return {
        id: model.id, name: model.name, default: model.default,
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        efforts: [...model.efforts],
        ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
        inputModalities: [...model.inputModalities],
    };
}
function modelCatalogKey(models) {
    return models.map(model => `${model.id}\t${model.name}\t${model.default === true ? 'default' : 'other'}\t${model.contextWindow ?? ''}\t${model.defaultEffort ?? ''}\t${(model.efforts ?? []).join(',')}\t${(model.inputModalities ?? ['text']).join(',')}`).join('\n');
}
function catalogKey(routes) {
    return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map(model => `${model.id}\t${model.name}\t${model.contextWindow ?? ''}\t${model.defaultEffort ?? ''}\t${(model.efforts ?? []).join(',')}\t${(model.inputModalities ?? ['text']).join(',')}`).join('\n')}`).join('\n');
}
//# sourceMappingURL=index.js.map