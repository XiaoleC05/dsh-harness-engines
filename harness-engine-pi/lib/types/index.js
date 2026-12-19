/** Persistent Pi Coding Agent conversations and locally configured provider routes. */
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout';
import { readPiCatalog } from "./catalog.js";
import { openPiConversation } from "./conversation.js";
import { PI_CCSWITCH_VARIABLE, readCcSwitchCredential } from "./credential.js";
import { piLaunch } from "./launch.js";
export const name = 'harness-engine-pi';
export const inject = ['harness', 'subprocess'];
const tools = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'];
const permission = z.union(['allow', 'ask', 'reject']);
const duration = () => z.natural().min(1).max(MAX_TIMER_DELAY_MS);
const model = z.object({
    id: z.string().min(1).required(),
    name: z.string().min(1),
    default: z.boolean().default(false),
    contextWindow: z.natural().min(1),
    efforts: z.array(z.string().min(1)).default([]),
    defaultEffort: z.string().min(1),
    inputModalities: z.array(z.union(['text', 'image'])).default(['text']),
});
const route = z.object({
    provider: z.string().min(1).description('Pi provider id as passed to --provider.'),
    displayName: z.string().min(1).required(),
    env: z.dict(z.string()).default({}),
    credentialEnv: z.dict(z.string()).default({}),
    models: z.array(model).default([]),
});
export const Config = z.object({
    engine: z.string().min(1).default('pi'),
    displayName: z.string().min(1).default('Pi'),
    preset: z.string().min(1).default('harness-pi'),
    command: z.string().min(1).default('pi').description('Pi executable, or Node with the absolute path to Pi cli.js in args.'),
    args: z.array(z.string()).default([]),
    agentDir: z.string().min(1).description('Pi agent directory containing settings.json and models.json.'),
    tools: z.array(z.union(tools)).default([])
        .description('Pi tools gated by the session permission policy. Empty disables all tools.'),
    routes: z.dict(route).default({}),
    ccswitchCredential: z.union([z.object({
            name: z.string().min(1).max(256).required(),
        }), z.const(undefined)]),
    auxiliaryRoute: z.union([z.object({
            provider: z.string().min(1).required(),
            model: z.string().min(1).required(),
        }), z.const(undefined)]),
    permission: z.object({
        presets: z.dict(permission).default({ 'workspace-write': 'ask', 'danger-full-access': 'allow' }),
        fallback: permission.default('reject'),
    }).default({}),
    idleTimeoutMs: duration().default(30 * 60_000),
    approvalTimeoutMs: duration(),
    startTimeoutMs: duration().default(60_000),
    cancelGraceMs: duration().default(10_000),
    disposeEofGraceMs: duration().default(6_000),
    disposeGraceMs: duration().default(3_000),
});
/** Register one DSH provider per Pi provider and keep the model picker in sync with local changes. */
export function apply(ctx, config) {
    const settings = config;
    const launch = piLaunch(settings.command, settings.args);
    const originalAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
    const nativeAgentDir = resolve(originalAgentDir);
    const agentDir = resolve(settings.agentDir ?? originalAgentDir);
    let catalog = readPiCatalog(agentDir, settings.routes);
    const providers = Object.fromEntries(Object.entries(catalog.routes).map(([id, row]) => [id, row.provider]));
    const routes = Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
        const base = Object.hasOwn(settings.routes, id) ? settings.routes[id] : undefined;
        return [id, {
                displayName: base?.displayName ?? `${settings.displayName} · ${provider}`,
                env: { ...base?.env, PI_CODING_AGENT_DIR: agentDir },
                credentialEnv: base?.credentialEnv ?? {},
                get models() { return catalog.routes[id]?.models ?? []; },
            }];
    }));
    const spec = {
        displayName: settings.displayName, ...launch, tools: settings.tools, agentDir, nativeAgentDir,
        startTimeoutMs: settings.startTimeoutMs, cancelGraceMs: settings.cancelGraceMs,
        disposeEofGraceMs: settings.disposeEofGraceMs, disposeGraceMs: settings.disposeGraceMs,
        spawn: request => ctx.subprocess.spawn(request),
        warn: (message, error) => { ctx.logger.warn(`harness-engine-pi: ${message}: %o`, error); },
    };
    ctx.harness.registerEngine({
        id: settings.engine, displayName: settings.displayName, preset: settings.preset,
        launch,
        routes,
        get defaultModel() { return catalog.selection; },
        ...settings.auxiliaryRoute && { auxiliaryRoute: settings.auxiliaryRoute },
        permission: { presets: settings.permission?.presets ?? {}, fallback: settings.permission?.fallback ?? 'reject' },
        idleTimeoutMs: settings.idleTimeoutMs,
        ...settings.approvalTimeoutMs !== undefined && { approvalTimeoutMs: settings.approvalTimeoutMs },
        open: async (request) => {
            let env = request.env;
            const source = settings.ccswitchCredential;
            if (source !== undefined) {
                let key;
                try {
                    key = await readCcSwitchCredential(source.name);
                }
                catch {
                    throw new HarnessError('Pi could not read the selected CC Switch credential. Check the provider in CC Switch.', 'HARNESS_ENGINE_AUTH_REQUIRED');
                }
                env = { ...env, [PI_CCSWITCH_VARIABLE]: key };
            }
            return openPiConversation({ ...spec, provider: providers[request.provider] }, { ...request, env });
        },
    });
    // The host registers the provider ids once. Newly added providers join on reload.
    watchCatalog(ctx, agentDir, () => {
        const next = readPiCatalog(agentDir, settings.routes, providers);
        if (JSON.stringify(catalog) === JSON.stringify(next))
            return;
        catalog = next;
        for (const id of Object.keys(providers))
            ctx.emit('llm/models-updated', id);
    });
}
function watchCatalog(ctx, dir, refresh) {
    let timer;
    let watcher;
    try {
        watcher = watch(dir, { persistent: false }, (_event, file) => {
            if (file !== null && file !== 'settings.json' && file !== 'models.json')
                return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                try {
                    refresh();
                }
                catch {
                    ctx.logger.warn('Pi model catalog is temporarily empty. Keeping the last valid selection.');
                }
            }, 200);
        });
    }
    catch {
        ctx.logger.warn('The Pi agent directory is unavailable. Using the configured model list.');
        return;
    }
    const stop = () => {
        clearTimeout(timer);
        watcher.close();
    };
    watcher.on('error', stop);
    ctx.effect(() => stop, 'Pi model catalog');
}
//# sourceMappingURL=index.js.map