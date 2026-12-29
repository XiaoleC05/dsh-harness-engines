/**
 * Generic ACP engine for the harness: each Session bound to this engine's preset keeps one long-lived ACP agent
 * process and one ACP session, and every model step of the Session is one `session/prompt` turn. One plugin row
 * configures one engine, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`).
 * @module dsh-harness-engine-acp
 */
import { existsSync, readFileSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import z from '@deepseek-ai/schemastery';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { openAcpConversation } from "./conversation.js";
import { acpCatalogSelectionFromProviderConfig, acpModelsForSelection, acpModelsFromSession, acpModelsWithObservedReasoning, acpObservedReasoning, agySwitchSettingsFile, invalidateAgyCatalog, readAgyCatalogFile, resolveAgyCatalogFile } from "./model-catalog.js";
export const name = 'harness-engine-acp';
export const inject = ['harness', 'subprocess'];
/** Deprecated gateway model excluded unless a config explicitly overrides the list. */
const DEFAULT_UNAVAILABLE_MODELS = ['gemini-4-argon'];
/** ZCode CLI initializes contextWindow to this value before it resolves model metadata. */
const ZCODE_INITIAL_CONTEXT_WINDOW = 200_000;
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
    modelsFromAcpConfigOptions: z.boolean().default(false).description('Read the live route model catalog from the startup ACP configOptions model selector snapshot; route models are the fallback.'),
    wireStats: z.boolean().default(false).description('Read per-step usage and timings from the Kimi CLI wire.jsonl log for engines whose ACP server omits usage; emits step and turnUsage events and feeds context occupancy.'),
    cumulativePromptUsage: z.boolean().default(false).description('Treat session/prompt response.usage as whole-turn billing totals rather than single-request context occupancy (for agents such as ZCode and MiniMax Code).'),
    modelCatalogSelectionFile: z.string().min(1).description('ZCode provider_config.json whose enabled provider rules (modelOrder, then personalModelIds) restrict and order the live ACP catalog; unlisted rows are not advertised.'),
    modelCatalogWatchFile: z.string().min(1).description('Local file whose changes trigger a new ACP model catalog probe; ~ expands to the home directory.'),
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
        ...resolved.modelsFromAcpConfigOptions === true ? { modelsFromAcpConfigOptions: true } : {},
        ...resolved.wireStats === true ? { wireStats: true } : {},
        ...resolved.cumulativePromptUsage === true ? { cumulativePromptUsage: true } : {},
        ...resolved.modelsFromAcp === true || resolved.modelsFromAcpConfigOptions === true
            ? { isCatalogModel: (value) => liveModels !== undefined && visible(liveModels).some(model => model.id === value) }
            : {},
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
        open: request => {
            // ZCode can forward its initial 200K size before or after model selection. Filter it whenever the
            // route model (including any configured window) or a matching request/context record gives another limit.
            const context = resolved.engine === 'zcode' ? request.agent.session.requestContext() : undefined;
            const routeWindow = resolved.engine === 'zcode'
                ? routes[request.provider]?.models.find(model => model.id === request.model)?.contextWindow
                : undefined;
            const knownWindow = routeWindow ?? (context?.provider === request.provider && context.model === request.model ? context.contextWindow : undefined);
            if (resolved.engine === 'zcode' && knownWindow !== undefined && knownWindow !== ZCODE_INITIAL_CONTEXT_WINDOW) {
                return openAcpConversation({ ...spec, placeholderContextWindow: ZCODE_INITIAL_CONTEXT_WINDOW }, request);
            }
            return openAcpConversation(spec, request);
        },
    });
    if (catalogFile !== undefined || autoCatalog)
        watchCatalog(ctx, resolved.engine, () => catalogFile, refreshCatalogFile, autoCatalog, routes);
    if (resolved.modelsFromAcp === true || resolved.modelsFromAcpConfigOptions === true) {
        const entry = Object.entries(resolved.routes)[0];
        if (entry !== undefined) {
            const [providerName, primary] = entry;
            const selectionFile = resolved.modelCatalogSelectionFile === undefined ? undefined : expandCatalogPath(resolved.modelCatalogSelectionFile);
            const watchFile = resolved.modelCatalogWatchFile !== undefined
                ? expandCatalogPath(resolved.modelCatalogWatchFile)
                : selectionFile;
            let reportedSelectionIssue = false;
            // Last provider_config.json text read or polled. The fs watcher reacts quickly; the periodic signature check also
            // heals missed/replaced-file events and a probe that happened to run while cc-switch was mid-write.
            let polledSource;
            const readSource = () => {
                if (selectionFile === undefined)
                    return undefined;
                try {
                    return readFileSync(selectionFile, 'utf8');
                }
                catch {
                    return undefined;
                }
            };
            const readSelection = () => {
                if (selectionFile === undefined)
                    return undefined;
                let selection;
                try {
                    const source = readFileSync(selectionFile, 'utf8');
                    polledSource = source;
                    selection = acpCatalogSelectionFromProviderConfig(JSON.parse(source));
                }
                catch (error) {
                    polledSource = readSource();
                    if (!reportedSelectionIssue) {
                        reportedSelectionIssue = true;
                        // Never log the parser message: a SyntaxError from JSON.parse can quote a fragment of the file, which may
                        // contain an API key while cc-switch is rewriting provider_config.json.
                        const errorCode = typeof error?.code === 'string'
                            ? error.code
                            : error instanceof Error ? error.name : 'unknown';
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not read model selection ${selectionFile}: ${errorCode}`);
                    }
                    return undefined;
                }
                if (selection === undefined) {
                    if (!reportedSelectionIssue) {
                        reportedSelectionIssue = true;
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${selectionFile} has no enabled provider model rules; keeping the current catalog`);
                    }
                    return undefined;
                }
                return selection;
            };
            let lastCatalogKey = modelCatalogKey(primary.models);
            // Reasoning vocabularies learned from probing configured models, keyed by providerId\modelId. Adapters like ZCode
            // advertise thought levels only for the selected model, so each configured model must be probed once to learn its
            // own options; the cache is refreshed on every probe cycle and never leaks into unfiltered rows.
            const observedReasoning = new Map();
            let stagedDerived;
            let stageSelectionKey;
            let discovering = false;
            let repairingDefault = false;
            let repairPending = false;
            const repairStaleDefault = () => {
                if (repairingDefault) {
                    repairPending = true;
                    return;
                }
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
                        if (disposed)
                            return;
                        for (const provider of Object.keys(routes))
                            ctx.emit('llm/models-updated', provider);
                        if (repairPending) {
                            repairPending = false;
                            repairStaleDefault();
                        }
                    }, (error) => {
                        repairingDefault = false;
                        repairPending = false;
                        if (!disposed)
                            ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not repair stale default model: %o`, error);
                    });
                }
                catch (error) {
                    repairingDefault = false;
                    repairPending = false;
                    ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not inspect the default model: %o`, error);
                }
            };
            const publish = (input) => {
                let derived = input;
                if (selectionFile !== undefined) {
                    const selection = readSelection();
                    if (selection === undefined)
                        return;
                    const configuredCount = selection.providers.reduce((count, provider) => count + provider.models.length, 0);
                    if (configuredCount === 0) {
                        // DSH requires every registered route to keep a default model, so an empty cc-switch list cannot become an
                        // empty live catalog. Keep the last valid catalog (or the non-Plan static fallback on cold start) and never
                        // leak the adapter's unfiltered defaults.
                        if (!reportedSelectionIssue) {
                            reportedSelectionIssue = true;
                            ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${selectionFile} has no configured models; keeping the current catalog`);
                        }
                        return;
                    }
                    const selected = acpModelsForSelection(acpModelsWithObservedReasoning(derived, observedReasoning), selection);
                    if (selected === undefined) {
                        if (!reportedSelectionIssue) {
                            reportedSelectionIssue = true;
                            ctx.logger.warn(`harness-engine-acp "${resolved.engine}": none of the models in ${selectionFile} is advertised by the live ACP catalog; keeping the current catalog`);
                        }
                        return;
                    }
                    reportedSelectionIssue = false;
                    derived = selected;
                }
                liveModels = derived.map(toModelConfig);
                repairStaleDefault();
                const next = modelCatalogKey(liveModels);
                if (next === lastCatalogKey)
                    return;
                lastCatalogKey = next;
                for (const provider of Object.keys(routes))
                    ctx.emit('llm/models-updated', provider);
            };
            const ingest = (raw) => {
                if (disposed)
                    return;
                const catalogOptions = resolved.configOptions?.effort === undefined ? {} : { effortOptionId: resolved.configOptions.effort };
                const derived = acpModelsFromSession(raw, primary.models, catalogOptions);
                if (derived === undefined)
                    return;
                if (selectionFile !== undefined) {
                    const observed = acpObservedReasoning(raw, catalogOptions);
                    if (observed !== undefined)
                        observedReasoning.set(observed.id, observed);
                }
                // While a cc-switch probe cycle learns each configured model's reasoning options, stage the newest snapshot instead
                // of publishing a catalog whose not-yet-probed rows still look like they accept no efforts. Publishing once at the
                // end also keeps DSH's clearStaleEffortSelection from dropping a valid active or saved effort in between.
                if (discovering) {
                    stagedDerived = derived;
                    return;
                }
                publish(derived);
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
                // Prefer the currently configured cc-switch models as seeds so a removed first row cannot stale the probe, then
                // fall back to the last live rows and static route rows. On a model-selection failure, try each in turn.
                const cycleSelection = readSelection();
                const configuredSeeds = (cycleSelection?.providers ?? []).flatMap(provider => provider.models.map(modelId => provider.providerId + '\\' + modelId));
                const seeds = [...new Set([
                        ...configuredSeeds,
                        ...(liveModels ?? []).map(model => model.id),
                        ...primary.models.map(model => model.id),
                        'probe',
                    ])];
                const configuredIds = new Set(configuredSeeds);
                const probeSpec = {
                    ...spec,
                    // A newly configured cc-switch row may not be in session/new's initial subset yet; the materialized catalog
                    // accepts it, so let the probe select it before the first full snapshot has been learned.
                    isCatalogModel: (value) => configuredIds.has(value) || spec.isCatalogModel?.(value) === true,
                    onModels: raw => {
                        ingest(raw);
                        // `models.availableModels` is complete at session/new. A configOptions snapshot is only complete after startup
                        // model selection, so keep that probe running until openAcpConversation resolves and closes it.
                        if (raw !== null && typeof raw === 'object' && Array.isArray(Reflect.get(raw, 'availableModels')))
                            controller.abort();
                    },
                };
                // Adapters such as ZCode advertise thought levels only for the currently selected model. When a cc-switch
                // selection drives the catalog, probe every configured model so each row learns its own levels instead of
                // leaving every row but the first without a thinking-mode picker. The whole cycle publishes once at the end.
                stagedDerived = undefined;
                stageSelectionKey = cycleSelection === undefined ? undefined : JSON.stringify(cycleSelection);
                // Any cycle driven by a cc-switch selection file is staged, even when the file was missing/invalid/empty when the
                // cycle started. A valid selection written mid-cycle must trigger a fresh configured-seed cycle instead of
                // letting the old fallback probe publish under the new selection (partial rows or empty thinking levels).
                discovering = selectionFile !== undefined;
                const runSeed = async (seed) => {
                    const request = {
                        provider: providerName, model: seed, cwd: process.cwd(), env: { ...primary.env }, signal: controller.signal,
                    };
                    try {
                        const conversation = await openAcpConversation(probeSpec, request);
                        await conversation.close();
                        return controller.signal.aborted ? 'aborted' : 'ok';
                    }
                    catch (error) {
                        if (controller.signal.aborted)
                            return 'aborted';
                        const message = error instanceof Error ? error.message : String(error);
                        // Only explicit model-selection refusals are expected while trying fallback seeds. Timeouts ("did not finish
                        // model selection") are real probe failures and must be logged instead of being retried silently.
                        if (message.includes(' model selection failed: ') || message.includes(' failed during model selection'))
                            return 'model-selection';
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": live model probe failed: %o`, error);
                        return 'error';
                    }
                };
                const run = async () => {
                    if (configuredSeeds.length > 0) {
                        let learnedAny = false;
                        for (const seed of configuredSeeds) {
                            const attempt = await runSeed(seed);
                            if (attempt === 'aborted')
                                return;
                            if (attempt === 'ok')
                                learnedAny = true;
                        }
                        if (learnedAny)
                            return;
                    }
                    for (const seed of seeds) {
                        if (configuredIds.has(seed))
                            continue;
                        const attempt = await runSeed(seed);
                        if (attempt === 'ok' || attempt === 'aborted' || attempt === 'error')
                            return;
                    }
                };
                void run().finally(() => {
                    if (activeProbe === controller)
                        activeProbe = undefined;
                    probing = false;
                    discovering = false;
                    const interrupted = pending;
                    const staged = stagedDerived;
                    stagedDerived = undefined;
                    if (!disposed && !interrupted && staged !== undefined) {
                        if (selectionFile === undefined) {
                            publish(staged);
                        }
                        else {
                            const latest = readSelection();
                            const latestKey = latest === undefined ? undefined : JSON.stringify(latest);
                            if (latestKey !== stageSelectionKey) {
                                // The cc-switch selection changed/arrived while this cycle was probing old seeds: its observations cannot
                                // describe the new rows, so discard them and start a fresh cycle instead of publishing a partial catalog.
                                pending = true;
                            }
                            else if (latest !== undefined) {
                                publish(staged);
                            }
                        }
                    }
                    stageSelectionKey = undefined;
                    if (!disposed)
                        repairStaleDefault();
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
            let watchRetry;
            let watchRetried = false;
            let watchWarningReported = false;
            const startWatching = () => {
                if (disposed || watcher !== undefined || watchFile === undefined)
                    return;
                if (watchRetry !== undefined) {
                    clearTimeout(watchRetry);
                    watchRetry = undefined;
                }
                const watchDir = dirname(watchFile);
                if (!existsSync(watchDir)) {
                    // cc-switch may not have created ~/.zcode/v2 yet; retry until the parent directory exists.
                    watchRetried = true;
                    watchRetry = setTimeout(startWatching, 1000);
                    watchRetry.unref?.();
                    return;
                }
                try {
                    watcher = watch(watchDir, { persistent: false }, (_event, filename) => {
                        if (filename != null && basename(filename.toString()) !== basename(watchFile))
                            return;
                        schedule();
                    });
                    watchWarningReported = false;
                    watcher.on('error', (error) => {
                        if (!watchWarningReported) {
                            watchWarningReported = true;
                            ctx.logger.warn(`harness-engine-acp "${resolved.engine}": stopped watching ${watchFile}: %o`, error);
                        }
                        try {
                            watcher?.close();
                        }
                        catch { }
                        watcher = undefined;
                        if (!disposed) {
                            watchRetried = true;
                            watchRetry = setTimeout(startWatching, 1000);
                            watchRetry.unref?.();
                        }
                    });
                    // A retry may attach after cc-switch already created the directory and wrote the file, so no fs event will
                    // arrive for that write; probe once now to catch up with the catalog it missed while detached.
                    if (watchRetried) {
                        watchRetried = false;
                        schedule();
                    }
                }
                catch (error) {
                    watcher = undefined;
                    if (!watchWarningReported) {
                        watchWarningReported = true;
                        ctx.logger.warn(`harness-engine-acp "${resolved.engine}": not watching ${watchFile}: %o`, error);
                    }
                    watchRetried = true;
                    watchRetry = setTimeout(startWatching, 1000);
                    watchRetry.unref?.();
                }
            };
            if (watchFile !== undefined)
                startWatching();
            let sourcePoll;
            if (selectionFile !== undefined) {
                sourcePoll = setInterval(() => {
                    if (disposed)
                        return;
                    const next = readSource();
                    if (next === polledSource)
                        return;
                    polledSource = next;
                    schedule();
                }, 1000);
                sourcePoll.unref?.();
            }
            ctx.effect(() => () => {
                disposed = true;
                pending = false;
                discovering = false;
                stagedDerived = undefined;
                stageSelectionKey = undefined;
                repairPending = false;
                if (timer !== undefined)
                    clearTimeout(timer);
                if (watchRetry !== undefined)
                    clearTimeout(watchRetry);
                if (sourcePoll !== undefined)
                    clearInterval(sourcePoll);
                sourcePoll = undefined;
                watchRetry = undefined;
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