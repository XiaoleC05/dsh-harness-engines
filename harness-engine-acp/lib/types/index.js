/**
 * Generic ACP engine for the harness: each Session bound to this engine's preset keeps one long-lived ACP agent
 * process and one ACP session, and every model step of the Session is one `session/prompt` turn. One plugin row
 * configures one engine, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`).
 * @module dsh-harness-engine-acp
 */
import z from '@deepseek-ai/schemastery';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { openAcpConversation } from "./conversation.js";
export const name = 'harness-engine-acp';
export const inject = ['harness', 'subprocess'];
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
function harnessRoutes(routes) {
    return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
            displayName: route.displayName,
            env: route.env ?? {},
            credentialEnv: route.credentialEnv ?? {},
            models: route.models.map(model => ({
                id: model.id,
                name: model.name ?? model.id,
                ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
                ...model.efforts === undefined || model.efforts.length === 0 ? {} : { efforts: model.efforts },
                ...model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort },
                inputModalities: model.inputModalities ?? ['text'],
            })),
        }]));
}
/**
 * The model a blank Session records when it switches to this engine: the first model marked `default`, else the
 * first model of the first route.
 */
function defaultModel(engine, routes) {
    for (const [provider, route] of Object.entries(routes)) {
        const marked = route.models.find(model => model.default === true);
        if (marked !== undefined)
            return { provider, model: marked.id };
    }
    for (const [provider, route] of Object.entries(routes)) {
        const first = route.models[0];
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
    };
    ctx.harness.registerEngine({
        id: resolved.engine,
        launch: { command: resolved.command, args: resolved.args },
        displayName: resolved.displayName,
        preset: resolved.preset,
        routes: harnessRoutes(resolved.routes),
        defaultModel: defaultModel(resolved.engine, resolved.routes),
        ...resolved.auxiliaryRoute === undefined ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
        permission: { presets: permission.presets, fallback: permission.fallback },
        idleTimeoutMs: resolved.idleTimeoutMs,
        ...resolved.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
        open: request => openAcpConversation(spec, request),
    });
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
                routes: harnessRoutes({ [id]: { displayName: name, models: [{ id: model }] } }),
                defaultModel: { provider: id, model },
                permission: { presets: {}, fallback: 'ask' },
                idleTimeoutMs: resolved.idleTimeoutMs,
                open: request => openAcpConversation(custom, request),
            };
        }), 'harness-engine-acp factory');
    }
}
//# sourceMappingURL=index.js.map