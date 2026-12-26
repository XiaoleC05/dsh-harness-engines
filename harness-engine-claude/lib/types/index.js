/**
 * Claude Code engine for the harness. Each Session bound to this engine keeps one `claude -p` process
 * speaking stream-json. Claude Code does not provide an `acp` command; model steps are user messages on
 * that process, and a released process resumes with `--resume`.
 * @module dsh-harness-engine-claude
 */
import { watch } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { openClaudeConversation } from "./conversation.js";
import { readClaudeSettingsEffort, readClaudeSettingsFile, invalidateClaudeSettings } from "./settings-models.js";
export const name = 'harness-engine-claude';
export const inject = ['harness', 'subprocess'];
const STREAM_ARGS = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Foreground subagent text and thinking arrive as parent_tool_use_id messages; claudeArgv keeps
    // this flag once when a profile's args omit it and leaves a profile-supplied flag untouched.
    '--forward-subagent-text',
    '--permission-prompts', 'host',
    '--permission-prompt-tool', 'stdio',
];
const permissionMode = z.union(['allow', 'ask', 'reject']);
const Model = z.object({
    id: z.string().min(1).required().description('Model id passed to claude --model.'),
    name: z.string().min(1).description('Name shown in model selectors; omission shows the id.'),
    default: z.boolean().default(false).description('Whether a blank session that switches to this engine records this model.'),
    contextWindow: z.natural().min(1).description('Combined request and response context in tokens.'),
    efforts: z.array(z.string().min(1)).default([]).description('Selectable reasoning efforts passed to --effort.'),
    defaultEffort: z.string().min(1).description('Effort used when a session selects none.'),
    inputModalities: z.array(z.union(['text', 'image'])).default(['text']).description('Input modalities the model accepts.'),
});
const Route = z.object({
    displayName: z.string().min(1).required().description('Provider group name in model selectors.'),
    env: z.dict(z.string()).default({}).description('Literal environment entries for the Claude process.'),
    credentialEnv: z.dict(z.string()).default({}).description('Environment entries resolved from credential references, keyed by variable name.'),
    models: z.array(Model).required().description('Models of the route.'),
});
export const Config = z.object({
    engine: z.string().min(1).required().description('Engine identity recorded in session bindings.'),
    displayName: z.string().min(1).required().description('Display name in lock and failure messages.'),
    preset: z.string().min(1).required().description('Agent preset whose sessions this engine serves.'),
    command: z.string().min(1).required().description('Claude executable.'),
    settingsFile: z.string().min(1).description('Claude Code settings.json. Catalog models are read from its env; route models are the fallback.'),
    args: z.array(z.string()).default(STREAM_ARGS).description('Arguments before --model, --effort, and --resume.'),
    routes: z.dict(Route).required().description('Provider routes of the engine, keyed by route name.'),
    auxiliaryRoute: z.union([z.object({
            provider: z.string().min(1).required(),
            model: z.string().min(1).required(),
        }), z.const(undefined)]).description('Route answering auxiliary requests such as session titles.'),
    permission: z.object({
        presets: z.dict(permissionMode).default({ 'workspace-write': 'ask', 'danger-full-access': 'allow' }),
        fallback: permissionMode.default('reject'),
    }).default({}).description('Answers to permission requests by the session\'s permission preset.'),
    idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 60_000).description('Idle time after which a session\'s Claude process is released.'),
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
function effortFor(modelId, declared, effort, fallbackDefault) {
    return [effort.byModel[modelId], effort.effortLevel, fallbackDefault]
        .find(value => value !== undefined && declared.includes(value));
}
function withPolicy(derived, fallback, effort) {
    const policy = policyModel(fallback);
    return derived.map(model => {
        const known = fallback.find(entry => entry.id === model.id);
        const declared = [...(known?.efforts ?? policy?.efforts ?? [])];
        const defaultEffort = effortFor(model.id, declared, effort, known?.defaultEffort ?? policy?.defaultEffort);
        return {
            id: model.id,
            name: model.name,
            default: model.default,
            contextWindow: model.contextWindow,
            ...declared.length === 0 ? {} : { efforts: declared },
            ...defaultEffort === undefined ? {} : { defaultEffort },
            inputModalities: known?.inputModalities ?? policy?.inputModalities ?? ['text'],
        };
    });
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
    throw new Error(`harness-engine-claude "${engine}": routes must list at least one model`);
}
/**
 * Register the configured Claude Code engine on `ctx.harness` for this plugin's lifetime.
 * Catalog rows are read from `settingsFile` when it is set. The Claude process starts only when a Session opens a turn.
 * @param ctx - plugin context providing the harness and subprocess services.
 * @param config - validated engine settings.
 */
export function apply(ctx, config) {
    const resolved = config;
    const permission = resolved.permission;
    const settingsFile = resolved.settingsFile === undefined ? undefined : (isAbsolute(resolved.settingsFile) ? resolved.settingsFile : resolve(resolved.settingsFile));
    let reportedFallback = false;
    const read = (route) => {
        if (settingsFile === undefined)
            return route.models;
        const derived = readClaudeSettingsFile(settingsFile);
        if (derived === undefined) {
            if (!reportedFallback) {
                reportedFallback = true;
                ctx.logger.warn(`harness-engine-claude "${resolved.engine}": ${settingsFile} has no usable model env; using configured models`);
            }
            return route.models;
        }
        reportedFallback = false;
        return withPolicy(derived, route.models, readClaudeSettingsEffort(settingsFile));
    };
    const routes = harnessRoutes(resolved.routes, read);
    const spec = {
        displayName: resolved.displayName,
        command: resolved.command,
        args: resolved.args,
        ...settingsFile === undefined ? {} : { settingsFile },
        startTimeoutMs: resolved.startTimeoutMs,
        cancelGraceMs: resolved.cancelGraceMs,
        disposeEofGraceMs: resolved.disposeEofGraceMs,
        disposeGraceMs: resolved.disposeGraceMs,
        spawn: request => ctx.subprocess.spawn({
            ...request,
            env: claudeChildEnv(request.env, settingsFile),
        }),
        warn: (message, error) => { ctx.logger.warn(`harness-engine-claude "${resolved.engine}": ${message}: %o`, error); },
    };
    ctx.harness.registerEngine({
        id: resolved.engine,
        launch: { command: resolved.command, args: resolved.args, configFile: settingsFile },
        displayName: resolved.displayName,
        preset: resolved.preset,
        routes,
        get defaultModel() { return selectionOf(resolved.engine, resolved.routes, read); },
        ...resolved.auxiliaryRoute === undefined ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
        permission: { presets: permission.presets, fallback: permission.fallback },
        idleTimeoutMs: resolved.idleTimeoutMs,
        ...resolved.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
        open: request => openClaudeConversation(spec, request),
    });
    if (settingsFile !== undefined)
        watchSettings(ctx, resolved.engine, settingsFile, routes);
}
/** Reload the composer catalog when CC Switch rewrites the shared settings file. */
function watchSettings(ctx, engine, file, routes) {
    const base = basename(file);
    let previous = catalogKey(routes);
    let timer;
    let watcher;
    try {
        watcher = watch(dirname(file), { persistent: false }, (_event, filename) => {
            if (filename != null && basename(filename.toString()) !== base)
                return;
            if (timer !== undefined)
                clearTimeout(timer);
            timer = setTimeout(() => {
                timer = undefined;
                // A write that keeps the file's size and modification time must still reach the catalog.
                invalidateClaudeSettings(file);
                const next = catalogKey(routes);
                if (next === previous)
                    return;
                previous = next;
                for (const provider of Object.keys(routes))
                    ctx.emit('llm/models-updated', provider);
            }, 200);
        });
    }
    catch (error) {
        const detail = error instanceof Error ? error.message : 'watch failed';
        ctx.logger.warn(`harness-engine-claude "${engine}": not watching ${file}: ${detail}`);
        return;
    }
    // A watcher failure arrives asynchronously; an unhandled `error` event would take the host down.
    watcher.on('error', (error) => {
        ctx.logger.warn(`harness-engine-claude "${engine}": stopped watching ${file}: %o`, error);
        if (timer !== undefined)
            clearTimeout(timer);
        timer = undefined;
        watcher.close();
    });
    ctx.effect(() => () => {
        if (timer !== undefined)
            clearTimeout(timer);
        watcher.close();
    }, `harness-engine-claude "${engine}": settings watch`);
}
/**
 * Child environment for one Claude process.
 * `settingsFile`'s directory is `CLAUDE_CONFIG_DIR` unless the route already set it,
 * so the CLI reads the same shared settings the catalog uses.
 * @param env - route environment, including resolved credentials.
 * @param settingsFile - absolute `settings.json` path, when configured.
 * @returns the environment passed to the Claude process.
 */
function claudeChildEnv(env, settingsFile) {
    const copy = { ...env };
    if (settingsFile !== undefined && typeof copy.CLAUDE_CONFIG_DIR !== 'string')
        copy.CLAUDE_CONFIG_DIR = dirname(settingsFile);
    return copy;
}
function catalogKey(routes) {
    return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map(model => `${model.id}\t${model.name}\t${model.contextWindow ?? ''}\t${model.defaultEffort ?? ''}\t${(model.efforts ?? []).join(',')}\t${(model.inputModalities ?? ['text']).join(',')}`).join('\n')}`).join('\n');
}
//# sourceMappingURL=index.js.map