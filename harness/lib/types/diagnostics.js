import { execFile } from 'node:child_process';
import { access, readFile, stat, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';
const run = promisify(execFile);
const defaults = {
    'claude-code': 'https://api.anthropic.com',
    codex: 'https://api.openai.com',
    'deepseek-harness': 'https://api.deepseek.com',
};
export async function executable(command) {
    const candidates = isAbsolute(command) ? [command]
        : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, command));
    const suffixes = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
    for (const candidate of candidates) {
        for (const suffix of suffixes) {
            try {
                await access(candidate + suffix, constants.X_OK);
                if ((await stat(candidate + suffix)).isFile())
                    return candidate + suffix;
            }
            catch { /* 继续查找 */ }
        }
    }
    return undefined;
}
export async function network(base, signal) {
    signal.throwIfAborted();
    if (!base)
        return '未配置服务地址';
    try {
        const url = new URL(base);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
            return '需检查地址';
        const response = await fetch(url.origin, {
            method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
        });
        return (response.status >= 500 ? '服务异常' : '地址可达') + ' (HTTP ' + response.status + ')';
    }
    catch {
        signal.throwIfAborted();
        return '连接失败，请检查地址、代理或网络';
    }
}
export async function diagnose(engine, signal, selected = {}) {
    signal.throwIfAborted();
    const { provider, model } = engine.defaultModel;
    const route = engine.routes[provider];
    const launch = engine.launch;
    const cmd = launch ? await executable(launch.command) : undefined;
    const installed = !launch ? '由宿主管理' : cmd ? '已安装' : '未找到启动程序';
    const env = { ...process.env, ...route?.env, ...selected };
    let base = engine.id === 'claude-code' ? env.ANTHROPIC_BASE_URL
        : engine.id === 'codex' ? env.DSH_CODEX_BASE_URL ?? env.OPENAI_BASE_URL : undefined;
    let auth = '由引擎 CLI 管理';
    let codexCustomAuth = false;
    let models = route?.models.some(m => m.id === model) ? '已配置 ' + model : '模型不在目录中';
    const file = launch?.configFile;
    if (file && engine.id === 'codex') {
        env.CODEX_HOME ??= dirname(file);
        if (!base) {
            const toml = await readFile(file, 'utf8').catch(() => '');
            const providerId = /^model_provider\s*=\s*["']([^"']+)/mu.exec(toml)?.[1];
            const block = toml.split(/^\[/mu).find(section => section.startsWith('model_providers.' + providerId + ']'));
            base = block && /^base_url\s*=\s*["']([^"']+)/mu.exec(block)?.[1];
            codexCustomAuth = Boolean(block
                && /^requires_openai_auth\s*=\s*false\s*$/mu.test(block)
                && /^(?:experimental_bearer_token|experimental_api_key|env_key)\s*=\s*\S+/mu.test(block));
        }
    }
    if (file && engine.id === 'claude-code') {
        env.CLAUDE_CONFIG_DIR ??= dirname(file);
        try {
            const data = JSON.parse(await readFile(file, 'utf8'));
            if (typeof data?.env?.ANTHROPIC_BASE_URL === 'string')
                base ??= data.env.ANTHROPIC_BASE_URL;
        }
        catch { /* CLI 继续检查 */ }
    }
    if (engine.id === 'pi') {
        const piProvider = provider.replace(/^pi[-:]/u, '');
        try {
            const data = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), 'models.json'), 'utf8'));
            if (typeof data?.providers?.[piProvider]?.baseUrl === 'string')
                base = data.providers[piProvider].baseUrl;
        }
        catch { /* 内置供应商没有配置文件 */ }
        if (piProvider === 'deepseek')
            base ??= defaults['deepseek-harness'];
    }
    const knownBase = base ?? defaults[engine.id];
    // ACP CLIs own their provider endpoint; inventing an HTTP address here produces false alarms.
    const online = knownBase ? network(knownBase, signal).catch(() => '已取消') : Promise.resolve('由引擎 CLI 管理');
    if (codexCustomAuth)
        auth = '已配置自定义供应商凭据';
    const args = engine.id === 'codex' && !codexCustomAuth ? ['login', 'status'] : engine.id === 'claude-code'
        ? ['auth', 'status', '--json'] : engine.id === 'pi' && env.DSH_PI_API_KEY ? ['--offline', '--list-models'] : [];
    if (cmd && args.length && !/\.(cmd|bat)$/iu.test(cmd)) {
        try {
            const prefix = engine.id === 'pi' && launch?.args[0]?.endsWith('.js') ? [launch.args[0]] : [];
            const { stdout } = await run(cmd, [...prefix, ...args], { env, windowsHide: true, timeout: 7000, signal, maxBuffer: 2 ** 20 });
            if (engine.id === 'pi') {
                const found = stdout.split(/\r?\n/u).some(line => line.trim().split(/\s+/u).includes(model));
                models = found ? '本机已列出 ' + model : '本机未列出 ' + model;
                auth = found ? '已发现可用配置，未验证密钥' : '请检查 Pi 登录和模型';
            }
            else if (engine.id === 'claude-code') {
                auth = JSON.parse(stdout).loggedIn === true ? '已登录' : '请登录';
            }
            else
                auth = '已登录';
        }
        catch (error) {
            const detail = String(Reflect.get(error, 'stdout') ?? '') + String(Reflect.get(error, 'stderr') ?? '');
            if (engine.id === 'codex' && /Not logged in/iu.test(detail))
                auth = '未登录，请运行 codex login';
            else
                auth = '无法确认，请检查登录或命令版本';
        }
    }
    if (Object.entries(selected).some(([key, value]) => /API_KEY|AUTH_TOKEN/u.test(key) && value.trim()))
        auth = '已配置凭据，未验证密钥';
    const status = await online;
    signal.throwIfAborted();
    return { name: engine.displayName, installed, auth, network: status, models };
}
const sample = 'Reply with only OK. Do not use tools.';
async function untilAborted(signal, run) {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers();
    const stop = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    try {
        return await Promise.race([run(), cancelled.promise]);
    }
    finally {
        signal.removeEventListener('abort', stop);
    }
}
/**
 * 只发送固定短句，不附带用户会话或工具。
 * accepted 来自会话/CLI 的交付或首个模型事件；completed 仅表示收到完成的非空回复；
 * upstreamConfirmed 永远为 false，没有独立上游证据时不能由前两阶段推出。
 */
export async function probeModelReceipt(ctx, agent, route, signal, external) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const started = Date.now();
    let accepted = false;
    let answered = false;
    let errorCode;
    try {
        bounded.throwIfAborted();
        if (external) {
            const cwd = await mkdtemp(join(tmpdir(), 'dsh-probe-'));
            try {
                bounded.throwIfAborted();
                const conversation = await external.engine.open({ agent, ...route, cwd, env: external.env, signal: bounded });
                try {
                    const outcome = await untilAborted(bounded, () => conversation.turn({
                        text: [sample], content: [sample], images: [], signal: bounded,
                        delivered: () => { accepted = true; }, decide: async () => 'deny',
                        emit: event => {
                            accepted = true;
                            if (event.kind === 'text' && event.text.trim())
                                answered = true;
                        },
                    }));
                    if (outcome.kind === 'completed' || outcome.kind === 'max-tokens')
                        accepted = true;
                    if (outcome.kind === 'failed')
                        errorCode = outcome.code;
                    if (outcome.kind !== 'completed')
                        answered = false;
                }
                finally {
                    await conversation.close();
                }
            }
            finally {
                await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
            }
        }
        else {
            await untilAborted(bounded, async () => {
                for await (const chunk of ctx.llm.stream({
                    ...route, messages: [{ role: 'user', content: [{ type: 'text', text: sample }] }],
                    maxTokens: 64, signal: bounded,
                })) {
                    accepted = true;
                    if (chunk.type === 'text-delta' && chunk.text.trim())
                        answered = true;
                    if (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text.trim())
                        answered = true;
                    if (chunk.type === 'finish') {
                        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
                            errorCode = chunk.reason.failure?.code;
                            answered = false;
                        }
                        return;
                    }
                }
                answered = false;
            });
        }
    }
    catch (error) {
        signal.throwIfAborted();
        answered = false;
        if (error instanceof Error)
            errorCode = String(Reflect.get(error, 'code') ?? '');
    }
    signal.throwIfAborted();
    const receipt = (completed, message) => ({
        accepted: accepted || completed, completed, upstreamConfirmed: false, message,
    });
    if (bounded.aborted)
        return receipt(false, '等待超过 45 秒，请检查网络或引擎启动状态。');
    if (answered)
        return receipt(true, '模型已回复，用时 ' + (Date.now() - started) + ' ms。');
    if (/AUTH|CREDENTIAL|401|403/iu.test(errorCode ?? ''))
        return receipt(false, '认证失败，请重新登录或检查供应商配置。');
    if (/START_FAILED|ENOENT/iu.test(errorCode ?? ''))
        return receipt(false, '启动失败，请检查程序路径、版本和模型 ID。');
    return receipt(false, '模型未正常回复，请检查登录状态、模型权限、额度和网络。');
}
/** 旧控制台的兼容返回：保持原有的字符串结果。 */
export async function probeModel(ctx, agent, route, signal, external) {
    return (await probeModelReceipt(ctx, agent, route, signal, external)).message;
}
//# sourceMappingURL=diagnostics.js.map