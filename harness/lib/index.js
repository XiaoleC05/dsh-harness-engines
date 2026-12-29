import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { constants, existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { LlmAdapter, LlmError, assistantStreamFirstTokenTime, createAssistantMessage, createToolResultMessage, createUserMessage, isAgentLoopRequest, lastAssistantStreamChunk, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import { ToolExecutionPipeline, ToolStep, executeToolBatch } from "@deepseek-ai/dsh-tools/pipeline";
import { Service } from "@deepseek-ai/cordis";
import z$1 from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { pathToFileURL } from "node:url";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import { createServer } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server } from "@modelcontextprotocol/server";
//#region lib/types/diagnostics.js
const run = promisify(execFile);
const defaults = {
	"claude-code": "https://api.anthropic.com",
	codex: "https://api.openai.com",
	"deepseek-harness": "https://api.deepseek.com"
};
async function executable(command) {
	const candidates = isAbsolute(command) ? [command] : (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, command));
	const suffixes = process.platform === "win32" ? [
		"",
		".exe",
		".cmd",
		".bat"
	] : [""];
	for (const candidate of candidates) for (const suffix of suffixes) try {
		await access(candidate + suffix, constants.X_OK);
		if ((await stat(candidate + suffix)).isFile()) return candidate + suffix;
	} catch {}
}
async function network(base, signal) {
	signal.throwIfAborted();
	if (!base) return "未配置服务地址";
	try {
		const url = new URL(base);
		if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return "需检查地址";
		const response = await fetch(url.origin, {
			method: "HEAD",
			redirect: "manual",
			signal: AbortSignal.any([signal, AbortSignal.timeout(4500)])
		});
		return (response.status >= 500 ? "服务异常" : "地址可达") + " (HTTP " + response.status + ")";
	} catch {
		signal.throwIfAborted();
		return "连接失败，请检查地址、代理或网络";
	}
}
async function diagnose(engine, signal, selected = {}) {
	signal.throwIfAborted();
	const { provider, model } = engine.defaultModel;
	const route = engine.routes[provider];
	const launch = engine.launch;
	const cmd = launch ? await executable(launch.command) : void 0;
	const installed = !launch ? "由宿主管理" : cmd ? "已安装" : "未找到启动程序";
	const env = {
		...process.env,
		...route?.env,
		...selected
	};
	let base = engine.id === "claude-code" ? env.ANTHROPIC_BASE_URL : engine.id === "codex" ? env.DSH_CODEX_BASE_URL ?? env.OPENAI_BASE_URL : void 0;
	let auth = "由引擎 CLI 管理";
	let codexCustomAuth = false;
	let models = route?.models.some((m) => m.id === model) ? "已配置 " + model : "模型不在目录中";
	const file = launch?.configFile;
	if (file && engine.id === "codex") {
		env.CODEX_HOME ??= dirname(file);
		if (!base) {
			const toml = await readFile(file, "utf8").catch(() => "");
			const providerId = /^model_provider\s*=\s*["']([^"']+)/mu.exec(toml)?.[1];
			const block = toml.split(/^\[/mu).find((section) => section.startsWith("model_providers." + providerId + "]"));
			base = block && /^base_url\s*=\s*["']([^"']+)/mu.exec(block)?.[1];
			codexCustomAuth = Boolean(block && /^requires_openai_auth\s*=\s*false\s*$/mu.test(block) && /^(?:experimental_bearer_token|experimental_api_key|env_key)\s*=\s*\S+/mu.test(block));
		}
	}
	if (file && engine.id === "claude-code") {
		env.CLAUDE_CONFIG_DIR ??= dirname(file);
		try {
			const data = JSON.parse(await readFile(file, "utf8"));
			if (typeof data?.env?.ANTHROPIC_BASE_URL === "string") base ??= data.env.ANTHROPIC_BASE_URL;
		} catch {}
	}
	if (engine.id === "pi") {
		const piProvider = provider.replace(/^pi[-:]/u, "");
		try {
			const data = JSON.parse(await readFile(join(env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "models.json"), "utf8"));
			if (typeof data?.providers?.[piProvider]?.baseUrl === "string") base = data.providers[piProvider].baseUrl;
		} catch {}
		if (piProvider === "deepseek") base ??= defaults["deepseek-harness"];
	}
	const knownBase = base ?? defaults[engine.id];
	const online = knownBase ? network(knownBase, signal).catch(() => "已取消") : Promise.resolve("由引擎 CLI 管理");
	if (codexCustomAuth) auth = "已配置自定义供应商凭据";
	const args = engine.id === "codex" && !codexCustomAuth ? ["login", "status"] : engine.id === "claude-code" ? [
		"auth",
		"status",
		"--json"
	] : engine.id === "pi" && env.DSH_PI_API_KEY ? ["--offline", "--list-models"] : [];
	if (cmd && args.length && !/\.(cmd|bat)$/iu.test(cmd)) try {
		const { stdout } = await run(cmd, [...engine.id === "pi" && launch?.args[0]?.endsWith(".js") ? [launch.args[0]] : [], ...args], {
			env,
			windowsHide: true,
			timeout: 7e3,
			signal,
			maxBuffer: 2 ** 20
		});
		if (engine.id === "pi") {
			const found = stdout.split(/\r?\n/u).some((line) => line.trim().split(/\s+/u).includes(model));
			models = found ? "本机已列出 " + model : "本机未列出 " + model;
			auth = found ? "已发现可用配置，未验证密钥" : "请检查 Pi 登录和模型";
		} else if (engine.id === "claude-code") auth = JSON.parse(stdout).loggedIn === true ? "已登录" : "请登录";
		else auth = "已登录";
	} catch (error) {
		const detail = String(Reflect.get(error, "stdout") ?? "") + String(Reflect.get(error, "stderr") ?? "");
		if (engine.id === "codex" && /Not logged in/iu.test(detail)) auth = "未登录，请运行 codex login";
		else auth = "无法确认，请检查登录或命令版本";
	}
	if (Object.entries(selected).some(([key, value]) => /API_KEY|AUTH_TOKEN/u.test(key) && value.trim())) auth = "已配置凭据，未验证密钥";
	const status = await online;
	signal.throwIfAborted();
	return {
		name: engine.displayName,
		installed,
		auth,
		network: status,
		models
	};
}
const sample = "Reply with only OK. Do not use tools.";
async function untilAborted(signal, run) {
	signal.throwIfAborted();
	const cancelled = Promise.withResolvers();
	const stop = () => cancelled.reject(signal.reason);
	signal.addEventListener("abort", stop, { once: true });
	try {
		return await Promise.race([run(), cancelled.promise]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
/**
* 只发送固定短句，不附带用户会话或工具。
* accepted 来自会话/CLI 的交付或首个模型事件；completed 仅表示收到完成的非空回复；
* upstreamConfirmed 永远为 false，没有独立上游证据时不能由前两阶段推出。
*/
async function probeModelReceipt(ctx, agent, route, signal, external) {
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(45e3)]);
	const started = Date.now();
	let accepted = false;
	let answered = false;
	let errorCode;
	try {
		bounded.throwIfAborted();
		if (external) {
			const cwd = await mkdtemp(join(tmpdir(), "dsh-probe-"));
			try {
				bounded.throwIfAborted();
				const conversation = await external.engine.open({
					agent,
					...route,
					cwd,
					env: external.env,
					signal: bounded
				});
				try {
					const outcome = await untilAborted(bounded, () => conversation.turn({
						text: [sample],
						content: [sample],
						images: [],
						signal: bounded,
						delivered: () => {
							accepted = true;
						},
						decide: async () => "deny",
						emit: (event) => {
							accepted = true;
							if (event.kind === "text" && event.text.trim()) answered = true;
						}
					}));
					if (outcome.kind === "completed" || outcome.kind === "max-tokens") accepted = true;
					if (outcome.kind === "failed") errorCode = outcome.code;
					if (outcome.kind !== "completed") answered = false;
				} finally {
					await conversation.close();
				}
			} finally {
				await rm(cwd, {
					recursive: true,
					force: true,
					maxRetries: 3
				});
			}
		} else await untilAborted(bounded, async () => {
			for await (const chunk of ctx.llm.stream({
				...route,
				messages: [{
					role: "user",
					content: [{
						type: "text",
						text: sample
					}]
				}],
				maxTokens: 64,
				signal: bounded
			})) {
				accepted = true;
				if (chunk.type === "text-delta" && chunk.text.trim()) answered = true;
				if (chunk.type === "block-end" && chunk.block.type === "text" && chunk.block.text.trim()) answered = true;
				if (chunk.type === "finish") {
					if (chunk.reason.kind === "error" || chunk.reason.kind === "aborted") {
						errorCode = chunk.reason.failure?.code;
						answered = false;
					}
					return;
				}
			}
			answered = false;
		});
	} catch (error) {
		signal.throwIfAborted();
		answered = false;
		if (error instanceof Error) errorCode = String(Reflect.get(error, "code") ?? "");
	}
	signal.throwIfAborted();
	const receipt = (completed, message) => ({
		accepted: accepted || completed,
		completed,
		upstreamConfirmed: false,
		message
	});
	if (bounded.aborted) return receipt(false, "等待超过 45 秒，请检查网络或引擎启动状态。");
	if (answered) return receipt(true, "模型已回复，用时 " + (Date.now() - started) + " ms。");
	if (/AUTH|CREDENTIAL|401|403/iu.test(errorCode ?? "")) return receipt(false, "认证失败，请重新登录或检查供应商配置。");
	if (/START_FAILED|ENOENT/iu.test(errorCode ?? "")) return receipt(false, "启动失败，请检查程序路径、版本和模型 ID。");
	return receipt(false, "模型未正常回复，请检查登录状态、模型权限、额度和网络。");
}
//#endregion
//#region lib/types/switch.js
/** Optional CC Switch integration. No provider configuration or credentials cross this boundary. */
const applications = new Map([
	["codex", ["codex", "currentProviderCodex"]],
	["claude", ["claude-code", "currentProviderClaude"]],
	["agy", ["antigravity", "currentProviderAgy"]],
	["grokbuild", ["grok-build", "currentProviderGrokbuild"]],
	["opencode", ["opencode", "currentProviderOpencode"]],
	["omp", ["omp", void 0]],
	["kimi", ["kimi", void 0]],
	["mcode", ["mcode", void 0]]
]);
function settingsProviderId(settings, field) {
	if (field === void 0 || settings === null || typeof settings !== "object") return void 0;
	const value = Reflect.get(settings, field);
	return typeof value === "string" && value.trim().length > 0 ? value : void 0;
}
async function readSwitch(directory = join(homedir(), ".cc-switch")) {
	const file = join(directory, "cc-switch.db");
	if (!existsSync(file)) return [];
	try {
		let settings;
		try {
			settings = JSON.parse(await readFile(join(directory, "settings.json"), "utf8"));
		} catch {}
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(file, { readOnly: true });
		try {
			const rows = db.prepare("SELECT app_type, id, name, is_current FROM providers ORDER BY name, id").all();
			const result = [];
			for (const [app, [engine, field]] of applications) {
				const appType = app;
				const candidates = rows.flatMap((row) => row.app_type === app && typeof row.id === "string" && row.id.length > 0 && typeof row.name === "string" ? [{
					id: row.id,
					name: row.name,
					is_current: row.is_current
				}] : []);
				const selected = settingsProviderId(settings, field);
				let activeId;
				if (selected !== void 0) {
					if (candidates.some((row) => row.id === selected)) activeId = selected;
				} else {
					const marked = candidates.filter((row) => row.is_current === 1);
					if (marked.length === 1) activeId = marked[0].id;
				}
				for (const row of candidates) result.push({
					id: row.id,
					appType,
					engine,
					name: row.name,
					current: row.id === activeId
				});
			}
			return result;
		} finally {
			db.close();
		}
	} catch {
		return [];
	}
}
/** Only fixed local application paths. No command or arguments are accepted from the client. */
function switchLauncher() {
	if (process.platform === "win32") for (const dir of [process.env.APPDATA, process.env.ProgramData]) {
		if (!dir) continue;
		const shortcut = join(dir, "Microsoft", "Windows", "Start Menu", "Programs", "CC Switch", "CC Switch.lnk");
		if (existsSync(shortcut) && process.env.SystemRoot) return [join(process.env.SystemRoot, "explorer.exe"), [shortcut]];
	}
	else if (process.platform === "darwin") {
		if (existsSync("/Applications/CC Switch.app")) return ["/usr/bin/open", ["/Applications/CC Switch.app"]];
	} else if (existsSync("/usr/bin/cc-switch")) return ["/usr/bin/cc-switch", []];
}
async function openSwitch() {
	const launcher = switchLauncher();
	if (!launcher) throw new Error("CC Switch unavailable");
	await new Promise((resolve, reject) => {
		const child = spawn(...launcher, {
			detached: true,
			stdio: "ignore",
			windowsHide: true
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
/** 只向选定引擎子进程传入必要配置。 */
async function switchEnvironment(engine, name, directory = join(homedir(), ".cc-switch")) {
	const app = [...applications].find(([, [id]]) => id === engine)?.[0];
	if (!app || !["codex", "claude"].includes(app)) throw new Error("unsupported-provider");
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(directory, "cc-switch.db"), { readOnly: true });
	try {
		const rows = db.prepare("SELECT settings_config FROM providers WHERE app_type = ? AND name = ? LIMIT 2").all(app, name);
		if (rows.length !== 1 || typeof rows[0]?.settings_config !== "string") throw new Error("unsupported-provider");
		const config = JSON.parse(rows[0].settings_config);
		const https = (value) => {
			if (typeof value !== "string") return false;
			try {
				const url = new URL(value);
				return !url.username && !url.password && (url.protocol === "https:" || url.protocol === "http:" && [
					"localhost",
					"127.0.0.1",
					"[::1]"
				].includes(url.hostname));
			} catch {
				return false;
			}
		};
		if (app === "claude") {
			const env = config?.env;
			const base = env?.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
			const token = env?.ANTHROPIC_AUTH_TOKEN ?? env?.ANTHROPIC_API_KEY;
			if (https(base) && typeof token === "string" && token.trim()) return {
				ANTHROPIC_BASE_URL: base,
				ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN ?? "",
				ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? ""
			};
		} else {
			const key = config?.auth?.OPENAI_API_KEY;
			const toml = typeof config?.config === "string" ? config.config : "";
			const active = /^\s*model_provider\s*=\s*["']([^"']+)/mu.exec(toml)?.[1];
			const section = toml.split(/^\s*\[/mu).find((s) => s.startsWith("model_providers." + active + "]"));
			const base = section ? /^\s*base_url\s*=\s*["']([^"']+)/mu.exec(section)?.[1] : void 0;
			if (typeof key === "string" && key.trim() && base && https(base)) return {
				OPENAI_API_KEY: key,
				DSH_CODEX_BASE_URL: base
			};
		}
		throw new Error("unsupported-provider");
	} finally {
		db.close();
	}
}
//#endregion
//#region lib/types/collaborate.js
const label$1 = z.string().trim().min(1).max(256);
const input = z.object({
	mode: z.enum([
		"compare",
		"assign",
		"relay"
	]),
	prompt: z.string().trim().min(1).max(12e3),
	routes: z.array(z.object({
		provider: label$1,
		model: label$1,
		prefer: z.enum([
			"code",
			"review",
			"docs",
			"general"
		]).optional()
	}).strict()).min(2).max(4),
	sessionId: z.string().min(1).max(512)
}).strict();
function taskType(text) {
	const tag = /^\[(代码|code|文档|docs|审查|review|通用|general)\]/iu.exec(text)?.[1]?.toLowerCase();
	if (tag) return {
		代码: "code",
		文档: "docs",
		审查: "review",
		通用: "general"
	}[tag] ?? tag;
	if (/审查|复核|评审|review/iu.test(text)) return "review";
	if (/文档|说明书|README|release notes|documentation/iu.test(text)) return "docs";
	if (/实现|编写|修复|重构|单测|implement|fix|refactor|write tests/iu.test(text)) return "code";
	return "general";
}
async function collaborate(ctx, parent, payload, signal, metrics) {
	const { prompt, mode, routes, sessionId } = input.parse(payload);
	signal.throwIfAborted();
	const subagents = ctx.get("subagents");
	if (!subagents?.startActivation) throw new Error("subagents-unavailable");
	if (sessionId !== parent.id || new Set(routes.map((r) => JSON.stringify([r.provider, r.model]))).size !== routes.length) throw new Error("invalid");
	await Promise.all(routes.map(async (route) => {
		if (!(await ctx.llm.listModels(route.provider)).some((m) => m.id === route.model)) throw new Error("invalid");
	}));
	const run = async ({ provider, model }, text) => {
		signal.throwIfAborted();
		const aborted = Promise.withResolvers();
		const stop = () => aborted.reject(signal.reason);
		try {
			const activation = await subagents.startActivation({
				provider: "spawn",
				parent,
				signal,
				label: model,
				delivery: "caller",
				agentOptions: {
					provider,
					model
				},
				maxDepth: subagents.resolveMaxDepth?.(),
				prompt: [{
					type: "text",
					text
				}]
			});
			signal.addEventListener("abort", stop, { once: true });
			if (signal.aborted) stop();
			try {
				const result = await Promise.race([activation.result, aborted.promise]);
				signal.throwIfAborted();
				const reply = result.output.flatMap((block) => block.type === "text" && block.text ? [block.text] : []).join("\n");
				return {
					provider,
					model,
					status: result.stopReason,
					text: (reply || result.diagnostic || "未收到文字回复。").slice(0, 32e3)
				};
			} finally {
				signal.removeEventListener("abort", stop);
				if (signal.aborted) await activation.dispose().catch(() => {});
			}
		} catch {
			signal.throwIfAborted();
			return {
				provider,
				model,
				status: "error",
				text: "子代理执行失败，请检查模型、权限和并发上限。"
			};
		}
	};
	if (mode === "relay") {
		const rows = [];
		let previous = "";
		for (const route of routes) {
			const row = await run(route, previous ? prompt + "\n请复核上一个模型的结果并给出修订。\n" + previous : prompt);
			rows.push(row);
			if (row.status !== "completed") break;
			previous = row.text;
		}
		return rows;
	}
	const tasks = mode === "assign" ? prompt.split(/\r?\n/u).map((value) => value.trim()).filter(Boolean) : routes.map(() => prompt);
	if (tasks.length > 16) throw new Error("invalid");
	const assignments = routes.map(() => []);
	if (mode === "assign") {
		const durations = routes.map((route) => {
			const recent = metrics.filter((m) => m.provider === route.provider && m.model === route.model).slice(-6);
			return recent.length ? recent.reduce((total, m) => total + (m.status === "completed" ? m.durationMs : 12e4), 0) / recent.length : 6e4;
		});
		for (const [index, task] of tasks.entries()) {
			const kind = taskType(task);
			const matches = routes.flatMap((route, i) => route.prefer === kind ? [i] : []);
			const flexible = routes.flatMap((route, i) => !route.prefer ? [i] : []);
			const eligible = matches.length ? matches : flexible.length ? flexible : routes.map((_, i) => i);
			eligible.sort((a, b) => (assignments[a].length + 1) * durations[a] - (assignments[b].length + 1) * durations[b]);
			assignments[eligible[0]].push(index);
		}
	} else for (const [i, queue] of assignments.entries()) queue.push(i);
	const results = new Array(tasks.length);
	await Promise.all(routes.map(async (route, index) => {
		for (const i of assignments[index]) {
			signal.throwIfAborted();
			const task = tasks[i];
			results[i] = {
				...await run(route, task),
				task
			};
		}
	}));
	return results;
}
//#endregion
//#region lib/types/metrics.js
var NativeMetrics = class {
	turns = /* @__PURE__ */ new WeakMap();
	record(agent, event, binding) {
		if (event.type === "turn/start") {
			if (!binding || binding.engine === "deepseek-harness") this.turns.set(agent, {
				turn: event.data.turn,
				started: event.time,
				latest: /* @__PURE__ */ new Map()
			});
			return;
		}
		const active = this.turns.get(agent);
		if (!active) return;
		if (event.type === "assistant/message" || event.type === "assistant/attempt") {
			if (event.data.turn !== active.turn) return;
			const { stream, step } = event.data;
			const usage = (event.type === "assistant/message" ? event.data.usage : void 0) ?? lastAssistantStreamChunk(stream, "usage")?.usage;
			if (usage) active.latest.set(step, usage);
			const first = assistantStreamFirstTokenTime(stream);
			if (first !== void 0) active.firstMs ??= Math.max(0, first - active.started);
			return;
		}
		if (event.type !== "turn/end" || event.data.turn !== active.turn) return;
		this.turns.delete(agent);
		if (binding?.engine !== "deepseek-harness") return;
		let input = 0;
		let output = 0;
		for (const usage of active.latest.values()) {
			input += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
			output += usage.outputTokens;
		}
		return {
			engine: binding.engine,
			provider: binding.provider,
			model: binding.model,
			sessionId: agent.id,
			started: active.started,
			durationMs: Math.max(0, event.time - active.started),
			status: event.data.reason.kind,
			...active.firstMs === void 0 ? {} : { firstMs: active.firstMs },
			...active.latest.size ? {
				input,
				output
			} : {}
		};
	}
};
//#endregion
//#region lib/types/native-tools.js
const steps = /* @__PURE__ */ new WeakMap();
const snapshot = {
	name: "harness_workspace_snapshot",
	description: "等待 DSH 完成本轮工作区快照，不读写文件。",
	parameters: {
		type: "object",
		properties: {}
	},
	output: {
		schema: { type: "boolean" },
		render: () => [{
			type: "text",
			text: "ready"
		}]
	},
	async execute() {
		return true;
	}
};
async function waitForSnapshot(ctx, agent, signal) {
	const { cwd, origin, delegationDepth } = agent.session.header;
	if (!cwd || origin === "subagent" || (delegationDepth ?? 0) > 0 || !ctx.get("workspaceChanges") || !ctx.get("tools")) return;
	const pipeline = new ToolExecutionPipeline(ctx, { get: (name) => name === snapshot.name ? snapshot : void 0 });
	const batch = await executeToolBatch({
		agent,
		signal,
		calls: [toolCall(snapshot.name, {})]
	}, pipeline);
	signal.throwIfAborted();
	const result = batch.results[0]?.result;
	if (!result || result.isError) throw new Error("未能准备 DSH 工作区快照。" + (result?.error?.message ?? "请检查工具权限。"));
}
function trackStep(session, event) {
	if (event.type === "step/start") steps.set(session, event.data);
	if (event.type === "step/end" || event.type === "turn/end") steps.delete(session);
}
/** The step currently open for a Session, when one has started and has not ended. */
function currentStep(session) {
	return steps.get(session);
}
function toolCall(name, args) {
	return {
		type: "tool-call",
		id: brandString("dsh-" + randomUUID()),
		name,
		arguments: JSON.stringify(args)
	};
}
function recordCalls(session, calls) {
	const log = steps.get(session);
	const route = session.requestContext();
	if (!log || !route || !calls.length) return;
	const source = {
		provider: route.provider,
		model: route.model
	};
	session.append("assistant/message", {
		...log,
		message: createAssistantMessage({
			content: calls,
			source
		}),
		stream: []
	}, { surfaceOp: "append" });
	return log;
}
/** 先显示活动，完成时把调用和结果一起写入对话。 */
function beginTool(session, call) {
	const step = steps.get(session);
	if (!step || !session.requestContext()) return;
	if (!recordCalls(session, [call])) return;
	const { seq } = session.append("tool/call", {
		...step,
		callId: call.id,
		name: call.name,
		arguments: call.arguments
	});
	return (result) => {
		if (steps.get(session) !== step) return;
		const message = createToolResultMessage({
			callId: call.id,
			content: result?.content ?? [{
				type: "text",
				text: "工具未返回结果，请先核对执行状态。"
			}],
			isError: result?.isError ?? true
		});
		session.append("tool/result", {
			...step,
			message,
			...result?.error?.info && { error: result.error.info },
			...result?.meta !== void 0 && { meta: result.meta }
		}, {
			surfaceOp: "append",
			sourceEventSeqs: [seq]
		});
	};
}
/** Keep live status and the tool result consistent when a backend omits the terminal update. */
function unfinishedToolFailed(completed, detail) {
	return !completed || !!detail?.error || detail?.exitCode !== void 0 && detail.exitCode !== 0;
}
const INPUT_CLIP = 24e3;
const OUTPUT_CLIP = 32e3;
const STRING_CLIP = 8e3;
const DEPTH_CLIP = 8;
const ITEMS_CLIP = 100;
function clipText(text, max) {
	if (text.length <= max) return text;
	return text.slice(0, max) + `\n…[已截断 ${text.length - max} 字符]`;
}
/** Copy an engine payload into JSON-safe, bounded data so a synthetic card never carries cycles or megabytes. */
function jsonSafe(value, depth, budget, ancestors = /* @__PURE__ */ new WeakSet()) {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "string") {
		const remaining = Math.max(0, INPUT_CLIP - budget.chars);
		const text = clipText(value, Math.min(STRING_CLIP, remaining));
		budget.chars += text.length;
		return text;
	}
	if (typeof value !== "object" || value === void 0) return void 0;
	if (depth >= DEPTH_CLIP) return "[嵌套过深]";
	if (ancestors.has(value)) return "[循环引用]";
	ancestors.add(value);
	try {
		if (Array.isArray(value)) {
			const out = [];
			for (const item of value.slice(0, ITEMS_CLIP)) {
				if (budget.chars >= INPUT_CLIP) {
					out.push("[内容已截断]");
					break;
				}
				const clean = jsonSafe(item, depth + 1, budget, ancestors);
				if (clean !== void 0) out.push(clean);
			}
			if (value.length > ITEMS_CLIP) out.push(`…[其余 ${value.length - ITEMS_CLIP} 项已省略]`);
			return out;
		}
		const source = value;
		const out = {};
		const keys = Object.keys(source);
		for (const key of keys.slice(0, ITEMS_CLIP)) {
			if (budget.chars >= INPUT_CLIP) {
				out["…"] = "[内容已截断]";
				break;
			}
			let item;
			try {
				item = source[key];
			} catch {
				continue;
			}
			if (item === void 0 || typeof item === "function" || typeof item === "symbol") continue;
			const clean = jsonSafe(item, depth + 1, budget, ancestors);
			if (clean !== void 0) out[clipText(key, 200)] = clean;
		}
		if (keys.length > ITEMS_CLIP) out["…"] = `[其余 ${keys.length - ITEMS_CLIP} 项已省略]`;
		return out;
	} catch {
		return "[无法序列化]";
	} finally {
		ancestors.delete(value);
	}
}
function mergeDetail$1(previous, next) {
	const defined = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== void 0));
	return {
		...previous,
		...defined
	};
}
/** Bound and copy the latest engine tool snapshot; undefined when the engine supplied nothing structured. */
function sanitizeToolDetail(detail) {
	if (!detail) return void 0;
	const out = {};
	if (typeof detail.name === "string" && detail.name) out.name = clipText(detail.name, 200);
	if (detail.input !== void 0) out.input = jsonSafe(detail.input, 0, { chars: 0 });
	if (typeof detail.output === "string") out.output = clipText(detail.output, OUTPUT_CLIP);
	if (detail.rawOutput !== void 0) out.rawOutput = jsonSafe(detail.rawOutput, 0, { chars: 0 });
	if (typeof detail.exitCode === "number" && Number.isFinite(detail.exitCode)) out.exitCode = detail.exitCode;
	if (typeof detail.signal === "string" && detail.signal) out.signal = clipText(detail.signal, 80);
	if (Array.isArray(detail.diffs)) out.diffs = detail.diffs.slice(0, 40).map((diff) => ({
		path: clipText(String(diff?.path ?? ""), 500),
		oldText: typeof diff?.oldText === "string" ? clipText(diff.oldText, 12e3) : null,
		newText: clipText(String(diff?.newText ?? ""), 12e3)
	}));
	if (Array.isArray(detail.locations)) out.locations = detail.locations.slice(0, 40).map((location) => ({
		path: clipText(String(location?.path ?? ""), 500),
		...typeof location?.line === "number" && Number.isFinite(location.line) ? { line: location.line } : {}
	}));
	if (typeof detail.description === "string" && detail.description) out.description = clipText(detail.description, 500);
	if (typeof detail.error === "string" && detail.error) out.error = clipText(detail.error, 2e3);
	return Object.keys(out).length ? out : void 0;
}
/** A one-line, bounded summary for status rows; falls back to the engine title. */
function summarizeToolDetail(detail, fallback) {
	const first = (value) => value.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "";
	const text = (value) => typeof value === "string" && value.trim() ? first(value) : void 0;
	let summary;
	if (detail?.description) summary = first(detail.description);
	const input = detail?.input && typeof detail.input === "object" && !Array.isArray(detail.input) ? detail.input : void 0;
	if (!summary && input) {
		const command = input.command ?? input.cmd ?? input.commandLine ?? input.script;
		if (typeof command === "string") summary = first(command);
		else if (Array.isArray(command)) summary = command.map((part) => String(part)).join(" ").trim();
		else for (const key of [
			"file_path",
			"filePath",
			"path",
			"target_file",
			"pattern",
			"query",
			"url",
			"uri",
			"q"
		]) {
			const picked = text(input[key]);
			if (picked) {
				summary = picked;
				break;
			}
		}
	}
	if (!summary && detail?.diffs?.length) summary = detail.diffs.map((diff) => diff.path).filter(Boolean).join(", ");
	if (!summary && detail?.locations?.length) summary = detail.locations.map((location) => location.path).filter(Boolean).join(", ");
	if (!summary && detail?.name) summary = detail.name;
	if (!summary) summary = fallback;
	return clipText(first(summary), 160);
}
/**
* Mirror one engine-run tool as native observation events. It never enters the model tool list,
* so the host only renders the card and cannot execute the operation a second time.
* The arguments carry only tool facts (action/kind/tool/input/description); engine identity
* stays in the engine center and is never embedded in the durable call record.
* @param session - active Session with a recorded request step.
* @param tool - engine-reported state; later states reuse the returned record.
* @returns the result writer, or undefined outside a model step.
*/
function beginExternalTool(session, tool) {
	const step = steps.get(session);
	const route = session.requestContext();
	if (!step || !route) return void 0;
	let pending = sanitizeToolDetail(tool.detail);
	const args = {
		action: tool.title || tool.toolKind || "工具",
		...tool.toolKind === void 0 ? {} : { kind: tool.toolKind }
	};
	if (pending) {
		if (pending.name !== void 0) args.tool = pending.name;
		if (pending.input !== void 0) args.input = pending.input;
		if (pending.description !== void 0) args.description = pending.description;
	}
	const call = toolCall("harness_external", args);
	if (!recordCalls(session, [call])) return void 0;
	const { seq } = session.append("tool/call", {
		...step,
		callId: call.id,
		name: call.name,
		arguments: call.arguments
	});
	let closed = false;
	return {
		update(detail) {
			if (closed) return;
			const clean = sanitizeToolDetail(detail);
			if (clean) pending = mergeDetail$1(pending, clean);
		},
		finish(status, detail) {
			if (closed) return;
			closed = true;
			if (detail) {
				const clean = sanitizeToolDetail(detail);
				if (clean) pending = mergeDetail$1(pending, clean);
			}
			const failed = status === "failed" || status === "unreported" && unfinishedToolFailed(true, pending);
			const fallback = failed ? pending?.exitCode ? `命令退出码为 ${pending.exitCode}` : "执行失败" : status === "unreported" ? "本轮已结束，引擎未报告该工具的最终结果。" : "已完成";
			const output = pending?.output || pending?.error || fallback;
			const message = createToolResultMessage({
				callId: call.id,
				content: [{
					type: "text",
					text: output
				}],
				isError: failed
			});
			session.append("tool/result", {
				...step,
				message,
				...pending === void 0 ? {} : { meta: { harnessExternal: { detail: pending } } }
			}, {
				surfaceOp: "append",
				sourceEventSeqs: [seq]
			});
		}
	};
}
//#endregion
//#region lib/types/error.js
/** Machine-routable harness binding and engine failures. @module */
/** `LlmError` of the Host that owns the agent loop, so `instanceof` keeps the harness code. */
let stepError = LlmError;
/**
* Use the Host's `LlmError` for step failures when it is a different copy from this package's import.
* @param errorClass - `LlmError` exported by the Host's `@deepseek-ai/dsh-llm`.
*/
function useHostLlmError(errorClass) {
	stepError = errorClass;
}
/** Harness failure carrying a stable {@link HarnessErrorCode}. */
var HarnessEngineError = class extends HarnessError {
	code;
	/**
	* @param message - names the failed operation and the safe next step.
	* @param code - failure class.
	* @param options - standard `cause` chaining.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "HarnessEngineError";
		this.code = code;
	}
};
/**
* Build the failure a model step reports, so the turn ending keeps the harness code.
* @param code - failure class.
* @param message - safe, actionable account.
* @param cause - original failure retained on the cause chain.
* @returns an LLM failure carrying `code` and `message`.
*/
function stepFailure(code, message, cause) {
	return stepError.fromFailure({
		message,
		code
	}, cause === void 0 ? void 0 : { cause });
}
//#endregion
//#region lib/types/host.js
/**
* Host APIs whose package and export moved after DeepSeek Harness 0.2.2.
* Plugin records append through the Session class that created the instance: a newer workspace
* exports them from `@deepseek-ai/dsh-session-store`, and 0.2.2 exports them from `@deepseek-ai/dsh-session`.
* Credential values are read from `ctx.credentials` when that service is mounted.
* @module
*/
var __rewriteRelativeImportExtension = function(path, preserveJsx) {
	if (typeof path === "string" && /^\.\.?\//.test(path)) return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function(m, tsx, d, ext, cm) {
		return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : d + ext + "." + cm.toLowerCase() + "js";
	});
	return path;
};
const RECORD_SPECIFIERS = ["@deepseek-ai/dsh-session-store", "@deepseek-ai/dsh-session"];
let workspaceRecords;
let installedRecords;
let recordFailure;
/**
* Load plugin-record writers and align `LlmError` with the Host that owns `ctx.llm`.
* @param ctx - harness service context.
*/
async function prepareHostRuntime(ctx) {
	for (const specifier of RECORD_SPECIFIERS) {
		const loaded = await loadRecords(specifier);
		if (loaded !== void 0) {
			workspaceRecords = loaded;
			break;
		}
	}
	const installed = packageEntry("dsh-session");
	if (installed !== void 0) {
		const loaded = await loadRecords(pathToFileURL(installed).href);
		if (loaded !== void 0) installedRecords = loaded;
	}
	if (workspaceRecords === void 0 && installedRecords === void 0) throw new Error("harness: this host does not export plugin records", recordFailure === void 0 ? void 0 : { cause: recordFailure });
	await alignLlmError(ctx);
}
/**
* Append one plugin record with the writer that owns `session`.
* @param session - Session whose log receives the record.
* @param type - `plugin:` record name.
* @param data - JSON payload.
* @returns the committed sequence number.
*/
function appendHostRecord(session, type, data) {
	const seq = recordsFor(session).append(session, type, data);
	if (typeof seq !== "number") throw new Error(`harness: plugin record "${type}" append did not return a sequence`);
	return seq;
}
/**
* Read one event as a plugin record.
* @param event - a committed Session event.
* @returns the record, or undefined when the event is not a plugin record.
*/
function readHostRecord(event) {
	const api = workspaceRecords ?? installedRecords;
	if (api === void 0) return void 0;
	const value = api.read(event);
	if (typeof value !== "object" || value === null) return void 0;
	const type = Reflect.get(value, "type");
	const seq = Reflect.get(value, "seq");
	if (typeof type !== "string" || typeof seq !== "number") return void 0;
	return {
		type,
		seq,
		data: Reflect.get(value, "data")
	};
}
/**
* Resolve one credential reference through the mounted credentials service, then the process environment.
* @param ctx - context that may provide `credentials`.
* @param reference - credential reference name, such as an environment variable.
* @returns the value, or undefined when it is unset or blank.
*/
async function resolveCredentialValue(ctx, reference) {
	const ref = credentialRef(reference);
	const credentials = ctx.get("credentials");
	if (credentials !== void 0) {
		const resolve = Reflect.get(credentials, "resolve");
		if (typeof resolve === "function") {
			const resolved = await resolve.call(credentials, ref);
			if (typeof resolved === "object" && resolved !== null) {
				const value = Reflect.get(resolved, "value");
				if (typeof value === "string" && value.length > 0) return value;
			}
			return;
		}
	}
	const ambient = process.env[reference];
	return ambient === void 0 || ambient.length === 0 ? void 0 : ambient;
}
function recordsFor(session) {
	if (workspaceRecords?.Session !== void 0 && session instanceof workspaceRecords.Session) return workspaceRecords;
	const api = installedRecords ?? workspaceRecords;
	if (api === void 0) throw new Error("harness: plugin records are not loaded");
	return api;
}
async function loadRecords(specifier) {
	try {
		const api = recordApi(await import(__rewriteRelativeImportExtension(specifier)));
		if (api === void 0) return void 0;
		return api;
	} catch (error) {
		recordFailure = error;
		return;
	}
}
function recordApi(loaded) {
	if (typeof loaded !== "object" || loaded === null) return void 0;
	const append = Reflect.get(loaded, "appendPluginRecord");
	const read = Reflect.get(loaded, "pluginRecordOf");
	if (typeof append !== "function" || typeof read !== "function") return void 0;
	const Session = Reflect.get(loaded, "Session");
	return {
		append,
		read,
		Session: typeof Session === "function" ? Session : void 0
	};
}
async function alignLlmError(ctx) {
	const entry = packageEntry("dsh-llm");
	if (entry === void 0) return;
	const loaded = await import(__rewriteRelativeImportExtension(pathToFileURL(entry).href));
	if (typeof loaded !== "object" || loaded === null) return;
	const service = Reflect.get(loaded, "default");
	const errorClass = Reflect.get(loaded, "LlmError");
	const llm = ctx.get("llm");
	if (typeof service !== "function" || typeof errorClass !== "function") return;
	if (typeof Reflect.get(errorClass, "fromFailure") !== "function") return;
	if (llm instanceof service) useHostLlmError(errorClass);
}
/**
* Find a package entry that ships beside the running Host, including a packaged desktop runtime.
* @param name - package directory under `@deepseek-ai`, such as `dsh-session`.
* @returns the `lib/index.js` path, or undefined when this process is not that Host.
*/
function packageEntry(name) {
	const needle = join("node_modules", "@deepseek-ai", name, "lib", "index.js");
	const starts = [process.execPath];
	const resources = Reflect.get(process, "resourcesPath");
	if (typeof resources === "string") starts.push(resources);
	starts.push(...process.argv);
	const seen = /* @__PURE__ */ new Set();
	for (const start of starts) {
		if (start.length === 0 || seen.has(start)) continue;
		seen.add(start);
		const found = entryNear(start, needle);
		if (found !== void 0) return found;
	}
}
function entryNear(start, needle) {
	let dir = start;
	for (let depth = 0; depth < 8; depth += 1) {
		const candidates = [
			join(dir, needle),
			join(dir, "resources", "app", "dsh", needle),
			join(dir, "dsh", needle)
		];
		for (const candidate of candidates) if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) return void 0;
		dir = parent;
	}
}
//#endregion
//#region lib/types/engine-stream.js
/**
* Host-driven multi-step stream for one external engine turn.
*
* Every engine-internal model round is surfaced as its own native adapter stream, so the host agent loop
* writes the step boundaries and settles each round's assistant message exactly once. Between rounds the
* stream queues a public next-step runtime-context continuation through `Agent.inject`; the host loop then
* opens the next native step and asks this same route for its next round. Tool observations stay native
* synthetic calls recorded in the round's currently open step.
* @module
*/
/** Chunks produced by engine callbacks, drained by the adapter stream in order. */
var ChunkQueue = class {
	items = [];
	wake;
	ended = false;
	failure;
	push(chunk) {
		if (this.ended) return;
		this.items.push(chunk);
		this.notify();
	}
	close() {
		this.ended = true;
		this.notify();
	}
	fail(error) {
		if (this.ended) return;
		this.failure = { error };
		this.ended = true;
		this.notify();
	}
	async *drain() {
		while (true) {
			const next = this.items.shift();
			if (next !== void 0) {
				yield next;
				continue;
			}
			if (this.ended) {
				if (this.failure !== void 0) throw this.failure.error;
				return;
			}
			this.wake = Promise.withResolvers();
			await this.wake.promise;
		}
	}
	notify() {
		const wake = this.wake;
		this.wake = void 0;
		wake?.resolve();
	}
};
/** Ordered assistant blocks of one engine round; block indices restart at zero for every native step. */
var RoundWriter = class {
	push;
	index = -1;
	open;
	blocks = [];
	constructor(push) {
		this.push = push;
	}
	/** Append one non-empty fragment, opening a block when the previous block has another type. */
	append(type, text) {
		if (text.length === 0) return;
		if (this.open?.type !== type) {
			this.closeBlock();
			this.index += 1;
			this.open = {
				type,
				text: ""
			};
			this.push({
				type: "block-start",
				index: this.index,
				blockType: type
			});
		}
		this.open.text += text;
		this.push(type === "text" ? {
			type: "text-delta",
			index: this.index,
			text
		} : {
			type: "reasoning-delta",
			index: this.index,
			text
		});
	}
	/** Close the open block, if any. Idempotent. */
	close() {
		this.closeBlock();
	}
	/** Settled blocks, available after {@link close}. */
	content() {
		return this.blocks;
	}
	/** All text received so far, including the still-open block. Used to recover an aborted tail. */
	snapshot() {
		const open = this.open;
		return open === void 0 ? this.blocks : [...this.blocks, {
			type: open.type,
			text: open.text
		}];
	}
	closeBlock() {
		const open = this.open;
		if (open === void 0) return;
		this.open = void 0;
		this.blocks.push(open);
		this.push({
			type: "block-end",
			index: this.index,
			block: {
				type: open.type,
				text: open.text
			}
		});
	}
};
/** Keep only visible text/reasoning blocks, matching the host's interruptedBlocks() filtering. */
function visibleBlocks(blocks) {
	const visible = [];
	for (const raw of blocks) {
		if (typeof raw !== "object" || raw === null) continue;
		const block = raw;
		if ((block.type === "text" || block.type === "reasoning") && typeof block.text === "string" && block.text.trim() !== "") visible.push({
			type: block.type,
			text: block.text
		});
	}
	return visible;
}
/**
* Return the portion of the complete engine content that the host did not persist in its interrupted
* prefix, or undefined when the observed prefix is not a faithful prefix of this round.
*/
function abortedSuffix(full, persisted) {
	if (persisted.length > full.length) return void 0;
	for (let index = 0; index < persisted.length - 1; index += 1) if (full[index]?.type !== persisted[index]?.type || full[index]?.text !== persisted[index]?.text) return void 0;
	if (persisted.length === 0) return [...full];
	const last = persisted[persisted.length - 1];
	const base = full[persisted.length - 1];
	if (last === void 0 || base === void 0 || base.type !== last.type || !base.text.startsWith(last.text)) return void 0;
	const remaining = base.text.slice(last.text.length);
	return [...remaining.length > 0 ? [{
		type: base.type,
		text: remaining
	}] : [], ...full.slice(persisted.length)];
}
/** One native step's engine round: its chunks, buffered observations, and delivery state. */
var Round = class {
	queue = new ChunkQueue();
	writer = new RoundWriter((chunk) => this.queue.push(chunk));
	pendingTools = [];
	toolRecords = /* @__PURE__ */ new Map();
	seenToolIds = /* @__PURE__ */ new Set();
	activeTools = /* @__PURE__ */ new Set();
	attached = false;
	sealed = false;
	delivered = false;
	hasBlocks = false;
	hasTool = false;
	/** A weak (plain step record) or strong (closed:true) round boundary waiting for the next real event. */
	pendingBoundary = false;
	/** closed:true proved the boundary; even a first tool after it belongs to the next round. */
	strongBoundary = false;
	usage;
	failure;
	finalOutcome;
	hasContent() {
		return this.hasBlocks || this.hasTool;
	}
};
/**
* Drives native step boundaries for one engine turn. The host loop owns step/start, step/end, the settled
* assistant message, and turn/end; this object only decides which events belong to which round and asks
* for the next step through the public Agent.inject hook.
*/
var EngineTurnStream = class {
	rounds = [];
	current;
	cursor = 0;
	terminal = false;
	awaiting = false;
	forceAnotherStep = false;
	options;
	/** Native turn id whose host cancellation settlement this stream observes. */
	hostTurn;
	detachSession;
	/** The host has already settled the cancellation prefix (or recorded an empty attempt) for this turn. */
	hostAbortedHandled = false;
	constructor(options) {
		this.options = options;
		this.current = this.newRound();
		this.hostTurn = currentStep(options.session)?.turn;
		if (options.mode === "steps" && options.subscribeSessionEvent !== void 0 && this.hostTurn !== void 0) this.detachSession = options.subscribeSessionEvent((event) => this.onSessionEvent(event));
	}
	/** Whether the stream has received its final outcome or failure. */
	get done() {
		return this.terminal;
	}
	/** Whether the current round already has a native step attached. */
	get currentAttached() {
		return this.current.attached;
	}
	/** Whether the host loop is expected to open another native step for this engine turn. */
	get awaitingStep() {
		return this.awaiting;
	}
	/** Ask the host loop for one more step after a steered request was claimed into a continuation step. */
	requestAnotherStep() {
		this.forceAnotherStep = true;
	}
	/** Route one engine event into its native step round. */
	emit(event) {
		if (this.terminal) return;
		if (this.options.mode === "aggregate") switch (event.kind) {
			case "text":
			case "reasoning":
				if (event.text.length > 0) {
					this.current.hasBlocks = true;
					this.current.writer.append(event.kind, event.text);
				}
				return;
			case "tool":
				this.applyTool(this.current, event);
				return;
			case "usage":
				if (event.usage !== void 0) this.current.usage = event.usage;
				return;
			case "step":
				if (this.current.usage === void 0 && event.usage !== void 0) this.current.usage = event.usage;
				return;
			default: throw new Error(`harness: unknown engine event ${JSON.stringify(event)}`);
		}
		switch (event.kind) {
			case "text":
			case "reasoning": {
				if (event.text.length === 0) return;
				const round = this.current;
				if (round.activeTools.size > 0 || this.aborting) {
					round.pendingBoundary = false;
					round.strongBoundary = false;
				} else if (round.hasTool || round.pendingBoundary) if (this.waitForUserInput()) {
					round.pendingBoundary = false;
					round.strongBoundary = false;
				} else this.advance();
				this.current.hasBlocks = true;
				this.current.writer.append(event.kind, event.text);
				return;
			}
			case "tool": {
				const round = this.current;
				if (round.pendingBoundary) if (this.aborting) {
					round.pendingBoundary = false;
					round.strongBoundary = false;
				} else if (round.activeTools.size > 0) {} else if (round.seenToolIds.has(event.callId)) {} else if (round.hasTool || round.strongBoundary) if (this.waitForUserInput()) {
					round.pendingBoundary = false;
					round.strongBoundary = false;
				} else this.advance();
				else round.pendingBoundary = false;
				this.applyTool(this.current, event);
				return;
			}
			case "usage":
				if (event.usage !== void 0) this.current.usage = event.usage;
				return;
			case "step": {
				const round = this.current;
				if (round.usage === void 0 && event.usage !== void 0) round.usage = event.usage;
				if (event.closed === true) {
					if (round.hasContent()) {
						round.pendingBoundary = true;
						round.strongBoundary = true;
					}
					return;
				}
				if (round.hasContent() && round.activeTools.size === 0) round.pendingBoundary = true;
				return;
			}
			default: throw new Error(`harness: unknown engine event ${JSON.stringify(event)}`);
		}
	}
	/** Finish the current round as the final native step of the turn. */
	finish(outcome) {
		if (this.terminal) return;
		this.terminal = true;
		const round = this.current;
		round.finalOutcome = outcome;
		round.sealed = true;
		if (round.attached) this.deliverFinal(round);
	}
	/** Fail the current round (or the pending next step) with a transport or engine error. */
	fail(error) {
		if (this.terminal) return;
		this.terminal = true;
		const round = this.current;
		round.failure = { error };
		round.sealed = true;
		if (round.attached) this.deliverFailure(round);
	}
	/**
	* Attach the next native step to the next round and return its chunk stream.
	* Called by the route for every host `adapter.stream()` invocation of this engine turn.
	*/
	take() {
		const round = this.rounds[this.cursor];
		if (round === void 0) return void 0;
		this.cursor += 1;
		this.awaiting = false;
		round.attached = true;
		for (const tool of round.pendingTools.splice(0)) this.recordTool(round, tool);
		if (round.sealed) if (round.failure !== void 0) this.deliverFailure(round);
		else if (round.finalOutcome !== void 0) this.deliverFinal(round);
		else this.deliverIntermediate(round);
		return round.queue.drain();
	}
	/** A real user input waiting in the next-step inbox stays a separate engine turn; do not split ahead of it. */
	waitForUserInput() {
		return this.options.mode === "steps" && this.options.hasPendingUserInput();
	}
	newRound() {
		const round = new Round();
		this.rounds.push(round);
		return round;
	}
	/** Seal the current round and prepare an empty next round for the event that triggered the boundary. */
	advance() {
		if (this.aborting) return;
		const previous = this.current;
		if (!previous.hasContent()) return;
		previous.sealed = true;
		this.current = this.newRound();
		if (previous.attached) this.deliverIntermediate(previous);
	}
	applyTool(round, event) {
		round.hasTool = true;
		round.seenToolIds.add(event.callId);
		if (event.status === "pending" || event.status === "in_progress") round.activeTools.add(event.callId);
		else round.activeTools.delete(event.callId);
		if (round.attached) this.recordTool(round, event);
		else round.pendingTools.push(event);
	}
	recordTool(round, event) {
		if (this.options.isNative(event.callId)) return;
		let record = round.toolRecords.get(event.callId);
		if (record === void 0) {
			record = beginExternalTool(this.options.session, {
				callId: event.callId,
				title: event.title,
				status: event.status,
				...event.toolKind === void 0 ? {} : { toolKind: event.toolKind },
				...event.detail === void 0 ? {} : { detail: event.detail }
			});
			if (record !== void 0) round.toolRecords.set(event.callId, record);
		}
		if (event.status === "completed" || event.status === "failed") record?.finish(event.status, event.detail);
		else if (event.detail !== void 0) record?.update(event.detail);
	}
	finishOpenTools(round, completed = false) {
		for (const record of round.toolRecords.values()) record.finish(completed ? "unreported" : "failed");
	}
	pushUsage(round) {
		if (round.usage !== void 0) round.queue.push({
			type: "usage",
			usage: round.usage
		});
	}
	injectContinuation() {
		this.options.agent.inject(createUserMessage({
			content: [{
				type: "text",
				text: ""
			}],
			source: {
				kind: "runtime-context",
				form: "snapshot",
				sections: []
			}
		}));
	}
	deliverIntermediate(round) {
		if (round.delivered) return;
		round.delivered = true;
		this.finishOpenTools(round);
		round.writer.close();
		this.pushUsage(round);
		this.injectContinuation();
		this.awaiting = true;
		round.queue.push({
			type: "finish",
			reason: { kind: "stop" }
		});
		round.queue.close();
	}
	deliverFinal(round) {
		if (round.delivered) return;
		round.delivered = true;
		const outcome = round.finalOutcome;
		if (outcome === void 0) return;
		this.finishOpenTools(round, outcome.kind === "completed" && !this.aborting);
		round.writer.close();
		if (outcome.kind === "completed" || outcome.kind === "max-tokens") {
			this.pushUsage(round);
			const empty = round.writer.content().length === 0 && !round.hasTool;
			if (outcome.kind === "completed" && this.forceAnotherStep && this.options.mode === "steps" && !this.options.signal.aborted) {
				this.injectContinuation();
				this.awaiting = true;
			}
			round.queue.push({
				type: "finish",
				reason: outcome.kind === "max-tokens" ? { kind: "max-tokens" } : empty ? {
					kind: "error",
					failure: {
						message: `${this.options.engineName} ended the turn without output`,
						code: "EMPTY_RESPONSE"
					}
				} : { kind: "stop" }
			});
			round.queue.close();
			return;
		}
		if (outcome.kind === "failed") {
			if (!this.hostAborted && this.options.mode === "steps") this.settlePrefix(round, false);
			this.pushUsage(round);
			round.queue.push({
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: outcome.message,
						code: outcome.code
					}
				}
			});
			round.queue.close();
			return;
		}
		if (!this.hostAborted && this.options.mode === "steps") this.settlePrefix(round, true);
		this.pushUsage(round);
		round.queue.push({
			type: "finish",
			reason: {
				kind: "aborted",
				failure: {
					message: `${this.options.engineName} turn cancelled`,
					code: "ABORTED"
				}
			}
		});
		round.queue.close();
	}
	deliverFailure(round) {
		if (round.delivered) return;
		round.delivered = true;
		this.finishOpenTools(round);
		round.writer.close();
		if (!this.hostAborted && this.options.mode === "steps") this.settlePrefix(round, false);
		round.queue.fail(round.failure?.error);
	}
	get hostAborted() {
		return this.options.hostSignal?.aborted ?? this.options.signal.aborted;
	}
	/** Whether this turn can no longer receive another native step: never advance into a round nobody will take. */
	get aborting() {
		return this.options.signal.aborted || this.hostAborted;
	}
	/**
	* Complete the interrupted assistant content when the host loop aborts our chunk stream. The host has
	* already persisted the chunks it consumed; this observer appends only the unpersisted suffix before the
	* host appends step/end and turn/end, or fills the whole message when the host had no visible prefix.
	* Prose already routed to a later unattached round was never consumed by the host and is rescued whole.
	*/
	onSessionEvent(event) {
		const data = typeof event.data === "object" && event.data !== null ? event.data : void 0;
		if (event.type === "turn/end" && data?.turn === this.hostTurn) {
			this.detachObservedSession();
			return;
		}
		if (data === void 0 || this.options.mode !== "steps" || !this.hostAborted || this.hostAbortedHandled) return;
		const turn = data.turn;
		const step = data.step;
		if (typeof turn !== "number" || typeof step !== "number" || turn !== this.hostTurn) return;
		if (event.type === "assistant/message") {
			if (data.interrupted !== true) return;
			this.hostAbortedHandled = true;
			const content = data.message?.content;
			this.appendAbortedRescue({
				turn,
				step
			}, Array.isArray(content) ? content : []);
			return;
		}
		if (event.type === "assistant/attempt") {
			this.hostAbortedHandled = true;
			this.appendAbortedRescue({
				turn,
				step
			}, []);
			return;
		}
		if (event.type === "step/end") {
			this.hostAbortedHandled = true;
			this.appendAbortedRescue({
				turn,
				step
			}, []);
		}
	}
	/** Visible blocks stranded in rounds after the cursor: the host never attached or consumed them. */
	strandedBlocks() {
		const blocks = [];
		let usage;
		for (let index = this.cursor; index < this.rounds.length; index += 1) {
			const round = this.rounds[index];
			if (round === void 0 || round.attached || round.delivered) continue;
			const visible = visibleBlocks(round.writer.snapshot());
			if (visible.length === 0) continue;
			blocks.push(...visible);
			usage ??= round.usage;
		}
		return {
			blocks,
			usage
		};
	}
	/**
	* Persist assistant prose the aborted host did not consume. The attached round is compared with the
	* prefix the host settled; every later unattached round is invisible to the host because no native step
	* was opened for it, so its visible blocks are appended whole in emission order.
	*/
	appendAbortedRescue(position, persistedRaw) {
		const rescue = [];
		let usage;
		const current = this.current;
		if (current.attached) {
			const suffix = abortedSuffix(visibleBlocks(current.writer.snapshot()), visibleBlocks(persistedRaw));
			if (suffix !== void 0 && suffix.length > 0) {
				rescue.push(...suffix);
				usage = current.usage;
			}
		}
		const stranded = this.strandedBlocks();
		if (stranded.blocks.length > 0) {
			rescue.push(...stranded.blocks);
			usage ??= stranded.usage;
		}
		if (rescue.length === 0) return;
		queueMicrotask(() => {
			this.persistInterrupted(position, rescue, usage);
		});
	}
	persistInterrupted(position, blocks, usage) {
		const route = this.options.session.requestContext();
		if (route === null || route === void 0) return;
		try {
			this.options.session.append("assistant/message", {
				...position,
				message: createAssistantMessage({
					content: blocks.map((block) => ({ ...block })),
					source: {
						provider: route.provider,
						model: route.model
					}
				}),
				interrupted: true,
				...usage === void 0 ? {} : { usage },
				stream: []
			}, { surfaceOp: "append" });
		} catch {}
	}
	detachObservedSession() {
		const detach = this.detachSession;
		this.detachSession = void 0;
		try {
			detach?.();
		} catch {}
	}
	/** Persist the blocks already received for a failed or self-cancelled final step. */
	settlePrefix(round, interrupted) {
		const blocks = round.writer.content();
		if (blocks.length === 0) return;
		const step = currentStep(this.options.session);
		const route = this.options.session.requestContext();
		if (step === void 0 || route === null || route === void 0) return;
		this.options.session.append("assistant/message", {
			...step,
			message: createAssistantMessage({
				content: blocks.map((block) => ({ ...block })),
				source: {
					provider: route.provider,
					model: route.model
				}
			}),
			...interrupted ? { interrupted: true } : {},
			...round.usage === void 0 ? {} : { usage: round.usage },
			stream: []
		}, { surfaceOp: "append" });
	}
};
//#endregion
//#region lib/types/subagent-sessions.js
/**
* Read-only child Sessions for external-engine subagents, plus their parent catalog metadata.
*
* The parent log receives only identity and coarse metadata. Private prompts, reasoning, replies,
* and tool activity travel over the optional adapter event channel and are written exclusively to
* the child Session's own native durable log as `turn/step/assistant/message/tool` events.
* Children are `one-shot`: the host never resumes them or sends model input to them.
* @module
*/
const CATALOG_EVENT = "subagent/catalog";
const DESCRIPTOR_EVENT = "subagent/descriptor";
const LABEL_LIMIT = 96;
/** Combined prompt, reasoning, reply, and tool-text budget persisted per read-only child. */
const SUBAGENT_TRANSCRIPT_TEXT_LIMIT = 256 * 1024;
/** Stable UUID-shaped child identity: same parent, engine, and engine subagent id always resolve alike. */
function subagentChildId(parentId, engineId, subagentId) {
	const hex = createHash("sha256").update(`dsh-harness/subagent/v1\0${parentId}\0${engineId}\0${subagentId}`).digest("hex").slice(0, 32).split("");
	hex[12] = "5";
	hex[16] = (Number.parseInt(hex[16] ?? "0", 16) & 3 | 8).toString(16);
	const joined = hex.join("");
	return brandString(`${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20, 32)}`);
}
/** Coarse display label: a short single line, never a control character or unbounded prompt. */
function subagentCatalogLabel(subagent) {
	for (const candidate of [subagent.name, subagent.role]) {
		if (typeof candidate !== "string") continue;
		const clean = candidate.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
		if (clean !== "") return clean.length <= LABEL_LIMIT ? clean : clean.slice(0, LABEL_LIMIT - 1) + "…";
	}
}
function errorName(error) {
	return error instanceof Error ? error.name : void 0;
}
/** Later sanitized tool observations refine earlier ones without erasing already known fields. */
function mergeDetail(base, extra) {
	const merged = { ...base };
	for (const [key, value] of Object.entries(extra)) if (value !== void 0) merged[key] = value;
	return merged;
}
/** Text and tool-output characters already persisted by a child, for budget restore on reopen. */
function persistedTextSize(data) {
	const record = data;
	let size = 0;
	if (typeof record?.arguments === "string") size += record.arguments.length;
	for (const raw of record?.message?.content ?? record?.content ?? []) {
		const block = raw;
		if (typeof block?.text === "string") size += block.text.length;
		if (typeof block?.arguments === "string") size += block.arguments.length;
	}
	return size;
}
/**
* Writes one subagent's transcript into its own read-only child Session using native durable events.
* Consecutive text/reasoning deltas are buffered into one assistant message per step; a tool card is
* advertised by a synthetic assistant message before its call and settled once by its result.
*/
var ChildTranscriptWriter = class {
	session;
	engineId;
	subagentId;
	turn = 0;
	step = 0;
	turnOpen = false;
	stepOpen = false;
	buffer = [];
	tools = /* @__PURE__ */ new Map();
	closedCalls = /* @__PURE__ */ new Set();
	stepHasTool = false;
	stepHasAssistant = false;
	chars = 0;
	eventCount = 0;
	toolCount = 0;
	finished = false;
	constructor(session, engineId, subagentId, existing = []) {
		this.session = session;
		this.engineId = engineId;
		this.subagentId = subagentId;
		let lastTurn = 0;
		let lastStep = 0;
		let lastType = "";
		for (const event of existing) {
			if (event.type === DESCRIPTOR_EVENT) continue;
			this.eventCount += 1;
			lastType = event.type;
			if (event.type === "tool/call") this.toolCount += 1;
			const data = event.data;
			if (typeof data?.turn === "number") lastTurn = Math.max(lastTurn, data.turn);
			if (typeof data?.step === "number") lastStep = Math.max(lastStep, data.step);
			this.chars = Math.min(SUBAGENT_TRANSCRIPT_TEXT_LIMIT, this.chars + persistedTextSize(event.data));
		}
		this.turn = lastTurn;
		this.step = lastStep;
		if (this.eventCount === 0) return;
		if (lastType !== "turn/end" && lastTurn > 0) this.push("turn/end", {
			turn: lastTurn,
			reason: { kind: "interrupted" }
		});
		this.finished = true;
	}
	/** Whether this writer already ended its child turn. */
	get done() {
		return this.finished;
	}
	clip(text) {
		const remaining = SUBAGENT_TRANSCRIPT_TEXT_LIMIT - this.chars;
		if (remaining <= 0) return "";
		if (text.length <= remaining) {
			this.chars += text.length;
			return text;
		}
		this.chars += remaining;
		return text.slice(0, remaining);
	}
	canAppend() {
		if (this.finished) return false;
		if (this.eventCount >= 4096) return false;
		return true;
	}
	push(type, data, options) {
		if (!this.canAppend()) return void 0;
		const seq = this.session.append(type, data, options).seq;
		this.eventCount += 1;
		return seq;
	}
	openTurn() {
		if (this.turnOpen) return;
		if (!this.canAppend()) return;
		this.turn += 1;
		this.step = 0;
		this.closedCalls.clear();
		this.push("turn/start", { turn: this.turn });
		this.turnOpen = true;
	}
	/** Begin a new flight after end: keep durable history, reset only transient per-flight state. */
	reopen() {
		this.finished = false;
		this.turnOpen = false;
		this.stepOpen = false;
		this.buffer = [];
		this.tools.clear();
		this.closedCalls.clear();
		this.stepHasTool = false;
		this.stepHasAssistant = false;
	}
	openStep() {
		this.openTurn();
		if (this.stepOpen) return;
		if (!this.canAppend()) return;
		this.step += 1;
		this.push("step/start", {
			turn: this.turn,
			step: this.step
		});
		this.stepOpen = true;
		this.stepHasTool = false;
		this.stepHasAssistant = false;
	}
	source() {
		return {
			provider: "harness-engine",
			model: this.engineId
		};
	}
	flushBuffer() {
		if (this.buffer.length === 0) return;
		this.openStep();
		if (!this.stepOpen) {
			this.buffer = [];
			return;
		}
		const content = this.buffer.map((entry) => entry.kind === "reasoning" ? {
			type: "reasoning",
			text: entry.text
		} : {
			type: "text",
			text: entry.text
		});
		this.buffer = [];
		const message = createAssistantMessage({
			content,
			source: this.source()
		});
		if (this.push("assistant/message", {
			turn: this.turn,
			step: this.step,
			message,
			stream: []
		}, { surfaceOp: "append" }) !== void 0) this.stepHasAssistant = true;
	}
	closeStep() {
		if (!this.stepOpen) return;
		this.push("step/end", {
			turn: this.turn,
			step: this.step
		});
		this.stepOpen = false;
		this.stepHasTool = false;
		this.stepHasAssistant = false;
	}
	closeTurn(status) {
		if (!this.turnOpen) return;
		const reason = status === "completed" ? { kind: "completed" } : status === "failed" ? {
			kind: "error",
			error: {
				message: `subagent ${this.engineId} failed`,
				code: "HARNESS_SUBAGENT_FAILED"
			}
		} : {
			kind: "aborted",
			reason: { kind: "user" }
		};
		this.push("turn/end", {
			turn: this.turn,
			reason
		});
		this.turnOpen = false;
	}
	appendText(kind, raw) {
		if (this.finished || raw.length === 0) return;
		this.openStep();
		if (this.stepOpen && this.stepHasTool && this.tools.size === 0 && this.stepHasAssistant) {
			this.flushBuffer();
			this.closeStep();
			this.openStep();
		}
		const text = this.clip(raw);
		if (text.length === 0) return;
		const last = this.buffer.at(-1);
		if (last !== void 0 && last.kind === kind) this.buffer[this.buffer.length - 1] = {
			kind,
			text: last.text + text
		};
		else this.buffer.push({
			kind,
			text
		});
	}
	appendTool(event) {
		if (this.finished) return;
		const terminal = event.status === "completed" || event.status === "failed";
		const existing = this.tools.get(event.callId);
		if (existing === void 0) {
			if (terminal && this.closedCalls.has(event.callId)) return;
			if (this.toolCount >= 128) return;
			this.flushBuffer();
			this.openStep();
			if (!this.stepOpen) return;
			if (this.stepHasTool && this.tools.size === 0 && this.stepHasAssistant) {
				this.closeStep();
				this.openStep();
			}
			const detail = sanitizeToolDetail(event.detail);
			const actionArgs = { action: (event.title ?? detail?.name ?? event.toolKind ?? "工具").slice(0, 256) };
			if (event.toolKind !== void 0) actionArgs.kind = event.toolKind;
			if (detail !== void 0) {
				if (detail.name !== void 0) actionArgs.tool = detail.name;
				if (detail.input !== void 0) actionArgs.input = detail.input;
				if (detail.description !== void 0) actionArgs.description = detail.description;
			}
			const args = JSON.stringify(actionArgs);
			this.chars += args.length;
			const blockId = brandString("sub-" + randomUUID());
			const advertisement = createAssistantMessage({
				content: [{
					type: "tool-call",
					id: blockId,
					name: "harness_external",
					arguments: args
				}],
				source: this.source()
			});
			this.push("assistant/message", {
				turn: this.turn,
				step: this.step,
				message: advertisement,
				stream: []
			}, { surfaceOp: "append" });
			const callSeq = this.push("tool/call", {
				turn: this.turn,
				step: this.step,
				callId: blockId,
				name: "harness_external",
				arguments: args
			});
			if (callSeq === void 0) return;
			this.toolCount += 1;
			const state = {
				blockId,
				step: this.step,
				callSeq,
				pending: detail,
				closed: false
			};
			this.tools.set(event.callId, state);
			this.stepHasTool = true;
			if (terminal) this.finishTool(event.callId, state, event.status === "failed", event.detail);
			return;
		}
		if (existing.closed) return;
		if (existing.step !== this.step) return;
		const extra = sanitizeToolDetail(event.detail);
		if (extra !== void 0) existing.pending = mergeDetail(existing.pending, extra);
		if (terminal) this.finishTool(event.callId, existing, event.status === "failed", void 0);
	}
	finishTool(callKey, state, failed, detail) {
		if (state.closed) return;
		state.closed = true;
		this.tools.delete(callKey);
		this.closedCalls.add(callKey);
		const extra = sanitizeToolDetail(detail);
		if (extra !== void 0) state.pending = mergeDetail(state.pending, extra);
		const pending = state.pending;
		const rawOutput = pending?.output || pending?.error || (failed ? "执行失败" : "已完成");
		const output = this.clip(rawOutput);
		const message = createToolResultMessage({
			callId: state.blockId,
			content: [{
				type: "text",
				text: output || (failed ? "执行失败" : "已完成")
			}],
			isError: failed
		});
		this.push("tool/result", {
			turn: this.turn,
			step: state.step,
			message,
			...pending === void 0 ? {} : { meta: { harnessExternal: { detail: pending } } }
		}, {
			surfaceOp: "append",
			sourceEventSeqs: [state.callSeq]
		});
	}
	settleOpenTools(status) {
		const failed = status !== "completed";
		for (const [key, state] of [...this.tools]) this.finishTool(key, state, failed, void 0);
	}
	/** Apply one adapter event to the child log, preserving order and idempotence at settlement. */
	apply(event) {
		if (this.finished) {
			if (event.kind !== "start" && event.kind !== "prompt") return;
			this.reopen();
		}
		switch (event.kind) {
			case "start": return;
			case "prompt": {
				if (event.text.length === 0) return;
				if (this.turnOpen) {
					this.flushBuffer();
					this.settleOpenTools("stopped");
					this.closeStep();
					this.closeTurn("completed");
				}
				this.openTurn();
				const text = this.clip(event.text);
				if (text.length === 0) return;
				const message = createUserMessage({
					content: [{
						type: "text",
						text
					}],
					source: { kind: "user" }
				});
				this.push("user/message", message, { surfaceOp: "append" });
				return;
			}
			case "text":
				this.appendText("text", event.text);
				return;
			case "reasoning":
				this.appendText("reasoning", event.text);
				return;
			case "tool":
				this.appendTool(event);
				return;
			case "end": {
				const status = event.status;
				this.flushBuffer();
				this.settleOpenTools(status);
				this.closeStep();
				this.closeTurn(status);
				this.finished = true;
				return;
			}
			default: throw new Error(`harness: unknown subagent session event ${JSON.stringify(event)}`);
		}
	}
	/** Close an unfinished child turn when its host conversation is released. */
	dispose() {
		if (!this.finished && this.turnOpen) this.apply({
			kind: "end",
			subagentId: this.subagentId,
			status: "stopped"
		});
	}
};
/**
* Bridges engine subagent snapshots and transcript events into durable one-shot child Sessions.
* Parent logs receive only `{childId, childCreatedAt, mode, label}`; all transcript content lands in
* the child's own log. Work is serialized per parent, deduplicated by deterministic child id, and
* failure-contained so an unavailable or broken persistence layer never breaks the status poll.
*/
var SubagentSessionBridge = class {
	ctx;
	engineId;
	chains = /* @__PURE__ */ new Map();
	catalogs = /* @__PURE__ */ new Map();
	live = /* @__PURE__ */ new Map();
	metas = /* @__PURE__ */ new Map();
	writers = /* @__PURE__ */ new Map();
	disposed = false;
	constructor(ctx, engineId) {
		this.ctx = ctx;
		this.engineId = engineId;
	}
	/** Deterministic child Session id reported on the engine snapshot row. */
	childIdOf(parentId, subagentId) {
		return subagentChildId(parentId, this.engineId, subagentId);
	}
	metaKey(parentId, subagentId) {
		return `${parentId}\0${subagentId}`;
	}
	/** Observe a status snapshot: remember coarse metadata and ensure its read-only child exists. */
	observe(parent, subagents) {
		if (this.disposed || subagents === void 0 || subagents.length === 0) return;
		for (const subagent of subagents) {
			if (typeof subagent?.id !== "string" || subagent.id === "") continue;
			const key = this.metaKey(parent.id, subagent.id);
			const previous = this.metas.get(key);
			this.metas.set(key, {
				...previous === void 0 ? {} : previous,
				id: subagent.id,
				status: subagent.status,
				...typeof subagent.name === "string" ? { name: subagent.name } : {},
				...typeof subagent.role === "string" ? { role: subagent.role } : {},
				...typeof subagent.model === "string" ? { model: subagent.model } : {},
				...typeof subagent.startedAt === "number" ? { startedAt: subagent.startedAt } : {},
				...typeof subagent.finishedAt === "number" ? { finishedAt: subagent.finishedAt } : {},
				...typeof subagent.durationMs === "number" ? { durationMs: subagent.durationMs } : {},
				...typeof subagent.tokens === "number" ? { tokens: subagent.tokens } : {},
				...typeof subagent.parentId === "string" ? { parentId: subagent.parentId } : {},
				...typeof subagent.background === "boolean" ? { background: subagent.background } : {}
			});
			const meta = this.metas.get(key);
			this.enqueue(parent, () => this.ensure(parent, meta));
		}
	}
	/** Receive one incremental transcript event over the adapter's read-only child-session channel. */
	ingest(parent, event) {
		if (this.disposed || typeof event !== "object" || event === null) return;
		const subagentId = event.subagentId;
		if (typeof subagentId !== "string" || subagentId === "") return;
		const key = this.metaKey(parent.id, subagentId);
		const previous = this.metas.get(key) ?? {
			id: subagentId,
			status: "running"
		};
		let meta = previous;
		if (event.kind === "start") meta = {
			...previous,
			id: subagentId,
			status: "running",
			...typeof event.name === "string" ? { name: event.name } : {},
			...typeof event.role === "string" ? { role: event.role } : {},
			...typeof event.model === "string" ? { model: event.model } : {},
			...typeof event.startedAt === "number" ? { startedAt: event.startedAt } : {}
		};
		else if (event.kind === "end") meta = {
			...previous,
			id: subagentId,
			status: event.status,
			...typeof event.finishedAt === "number" ? { finishedAt: event.finishedAt } : {},
			...typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {},
			...typeof event.tokens === "number" ? { tokens: event.tokens } : {}
		};
		this.metas.set(key, meta);
		this.enqueue(parent, async () => {
			const live = await this.ensure(parent, meta);
			if (live === void 0) return;
			let writer = this.writers.get(live.session.id)?.writer;
			if (writer === void 0) {
				const existing = await live.session.readEvents().catch(() => []);
				writer = new ChildTranscriptWriter(live.session, this.engineId, subagentId, existing);
				this.writers.set(live.session.id, {
					parentId: parent.id,
					writer
				});
			}
			writer.apply(event);
			try {
				await this.sessionsFace()?.flush?.(live.session);
			} catch {}
		});
	}
	sessionsFace() {
		return this.ctx.get("sessions");
	}
	enqueue(parent, task) {
		const parentId = parent.id;
		const next = (this.chains.get(parentId) ?? Promise.resolve()).then(task).then(() => void 0).catch((error) => {
			this.loggerWarn(`subagent session bridge skipped an update: ${error instanceof Error ? error.message : String(error)}`);
		});
		this.chains.set(parentId, next);
		next.finally(() => {
			if (this.chains.get(parentId) === next) this.chains.delete(parentId);
		});
	}
	loggerWarn(message) {
		try {
			this.ctx.logger.warn(message);
		} catch {}
	}
	services() {
		const data = this.ctx.get("sessionData");
		const sessions = this.sessionsFace();
		if (data === void 0 || sessions === void 0) return void 0;
		if (typeof data.create !== "function" || typeof data.open !== "function") return void 0;
		if (typeof sessions.prepare !== "function" || typeof sessions.enter !== "function" || typeof sessions.announce !== "function") return void 0;
		return {
			data,
			sessions
		};
	}
	async knownCatalog(parent) {
		const cached = this.catalogs.get(parent.id);
		if (cached !== void 0) return cached;
		const known = /* @__PURE__ */ new Set();
		try {
			const events = await parent.session.readEvents();
			for (const event of events) {
				if (event.type !== CATALOG_EVENT || typeof event.data !== "object" || event.data === null) continue;
				const childId = event.data.childId;
				if (typeof childId === "string") known.add(childId);
			}
		} catch (error) {
			this.loggerWarn(`subagent catalog read failed for "${parent.id}": ${error instanceof Error ? error.message : String(error)}`);
			this.catalogs.set(parent.id, known);
			known.add("\0unreadable");
			return known;
		}
		this.catalogs.set(parent.id, known);
		return known;
	}
	async ensure(parent, subagent) {
		if (this.disposed) return void 0;
		const services = this.services();
		if (services === void 0) return void 0;
		const childId = this.childIdOf(parent.id, subagent.id);
		const known = await this.knownCatalog(parent);
		const live = await this.ensureChild(parent, subagent, childId, services);
		if (live === void 0 || known.has(childId) || known.has("\0unreadable")) return live;
		const label = subagentCatalogLabel(subagent);
		try {
			parent.session.append(CATALOG_EVENT, {
				version: 1,
				childId,
				childCreatedAt: live.session.header.createdAt,
				mode: "one-shot",
				...label === void 0 ? {} : { label }
			});
			known.add(childId);
			if (typeof services.sessions.flush === "function") await services.sessions.flush(parent.session).catch(() => false);
		} catch (error) {
			this.loggerWarn(`subagent catalog append failed for "${childId}": ${error instanceof Error ? error.message : String(error)}`);
		}
		return live;
	}
	async ensureChild(parent, subagent, childId, services) {
		const live = this.live.get(childId);
		if (live !== void 0) return live;
		const { data: service, sessions } = services;
		let data;
		let mode = "restore";
		try {
			data = await service.open(childId, { mode: "write" });
		} catch (error) {
			if (errorName(error) !== "SessionPersistenceNotFoundError") throw error;
			const parentHeader = parent.session.header;
			data = await service.create(childId, {
				...parentHeader.cwd === void 0 ? {} : { cwd: parentHeader.cwd },
				parentSession: parent.id,
				origin: "subagent",
				delegationDepth: 1
			});
			mode = "create";
		}
		let detach;
		try {
			const session = sessions.prepare(data, { mode });
			detach = sessions.enter(session);
			sessions.announce(session);
			if (mode === "create") {
				const label = subagentCatalogLabel(subagent);
				session.append(DESCRIPTOR_EVENT, {
					version: 3,
					mode: "one-shot",
					provider: `harness-engine:${this.engineId}`,
					...label === void 0 ? {} : { label }
				});
			}
			if (typeof sessions.flush === "function") await sessions.flush(session).catch(() => false);
			const child = {
				session,
				data,
				detach
			};
			this.live.set(childId, child);
			return child;
		} catch (error) {
			detach?.();
			await data.close().catch(() => {});
			throw error;
		}
	}
	/**
	* Close child flights still open for one released parent conversation, after its queued events have
	* been applied. Completed writers are untouched; a later start/prompt on the same child may reopen it.
	*/
	async finalizeParent(parent) {
		if (this.disposed) return;
		this.enqueue(parent, async () => {
			const sessions = this.sessionsFace();
			for (const [childId, record] of [...this.writers]) {
				if (record.parentId !== parent.id) continue;
				try {
					record.writer.dispose();
				} catch (error) {
					this.loggerWarn(`subagent transcript finalization failed for "${childId}": ${error instanceof Error ? error.message : String(error)}`);
				}
				const live = this.live.get(childId);
				if (live !== void 0) try {
					await sessions?.flush?.(live.session);
				} catch {}
			}
		});
		const queued = this.chains.get(parent.id);
		if (queued !== void 0) await queued;
	}
	/** Release bridge-owned child handles when the harness unloads. Sessions stay durable on disk. */
	async dispose() {
		this.disposed = true;
		await Promise.allSettled([...this.chains.values()]);
		for (const record of this.writers.values()) record.writer.dispose();
		this.writers.clear();
		const children = [...this.live.values()];
		this.live.clear();
		for (const child of children) try {
			child.detach();
		} catch {}
		await Promise.allSettled(children.map((child) => child.data.close()));
	}
};
//#endregion
//#region lib/types/stats.js
/**
* External-engine statistics: harness-owned records for each internal model
* request, folded into a Session projection. One host DSH step wraps a whole
* engine turn, so the host's own sessionStats/tokenUsage cannot see these calls.
* @module
*/
/** One settled internal model request. */
const HARNESS_STEP_RECORD = "plugin:harness/step";
/** One external-engine turn. Already written before this projection existed; new rows carry the extra fields. */
const HARNESS_TURN_RECORD = "plugin:harness/turn";
const nonNegative = z.number().int().nonnegative();
const time = z.number().finite().nonnegative();
const harnessUsageSchema = z.object({
	uncachedInputTokens: nonNegative,
	outputTokens: nonNegative,
	cacheReadTokens: nonNegative,
	cacheWriteTokens: nonNegative
}).strict();
const harnessStepRecordSchema = z.object({
	turn: nonNegative,
	hostStep: nonNegative,
	step: nonNegative,
	startedAt: time.exactOptional(),
	firstTokenAt: time.exactOptional(),
	completedAt: time,
	usage: harnessUsageSchema.exactOptional()
}).strict();
const harnessTurnStatsSchema = harnessUsageSchema.extend({
	steps: nonNegative,
	llmMs: time,
	ttftMs: time,
	ttftSteps: nonNegative,
	decodeMs: time,
	decodeTokens: nonNegative,
	usageComplete: z.boolean()
}).strict();
const turnEntrySchema = harnessTurnStatsSchema.extend({
	turn: nonNegative,
	hostStep: nonNegative,
	finalized: z.boolean()
}).strict();
const stateSchema = z.object({ turns: z.record(z.string(), turnEntrySchema) }).strict();
const viewSchema = harnessTurnStatsSchema.extend({ turns: nonNegative }).strict().nullable();
const turnRecordSchema = z.object({
	turn: nonNegative,
	hostStep: nonNegative.exactOptional(),
	stats: harnessTurnStatsSchema.exactOptional()
});
/** True for a non-negative safe integer. */
function count(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Convert the host TokenUsage shape into the disjoint buckets the stats view consumes. */
function harnessTokenUsage(usage) {
	if (usage === void 0) return void 0;
	const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
	if (!count(inputTokens) || !count(outputTokens) || !count(cacheReadTokens) || !count(cacheWriteTokens)) return void 0;
	return {
		uncachedInputTokens: inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens
	};
}
/** Zeroed per-turn accumulator. `usageComplete` stays true until a step lacks usage. */
function emptyTurnStats() {
	return {
		steps: 0,
		llmMs: 0,
		ttftMs: 0,
		ttftSteps: 0,
		decodeMs: 0,
		decodeTokens: 0,
		uncachedInputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		usageComplete: true
	};
}
/** Build a valid record from an engine-reported step, or undefined when no completion time is usable. */
function harnessStepRecord(turn, hostStep, step, event) {
	if (!count(turn) || !count(hostStep) || !count(step) || !count(event.completedAt)) return void 0;
	const startedAt = count(event.startedAt) ? event.startedAt : void 0;
	const firstTokenAt = count(event.firstTokenAt) ? event.firstTokenAt : void 0;
	const usage = harnessTokenUsage(event.usage);
	return {
		turn,
		hostStep,
		step,
		completedAt: event.completedAt,
		...startedAt === void 0 ? {} : { startedAt },
		...firstTokenAt === void 0 ? {} : { firstTokenAt },
		...usage === void 0 ? {} : { usage }
	};
}
/** Fold one settled request into a turn accumulator. */
function applyStepRecord(stats, record) {
	const { startedAt, firstTokenAt, completedAt, usage } = record;
	const llmMs = startedAt !== void 0 && completedAt >= startedAt ? completedAt - startedAt : 0;
	const timedFirst = startedAt !== void 0 && firstTokenAt !== void 0 && firstTokenAt >= startedAt && firstTokenAt <= completedAt;
	const decodeMs = timedFirst && usage !== void 0 ? completedAt - firstTokenAt : 0;
	return {
		...stats,
		steps: stats.steps + 1,
		llmMs: stats.llmMs + llmMs,
		ttftMs: stats.ttftMs + (timedFirst ? firstTokenAt - startedAt : 0),
		ttftSteps: stats.ttftSteps + (timedFirst ? 1 : 0),
		decodeMs: stats.decodeMs + decodeMs,
		decodeTokens: stats.decodeTokens + (timedFirst && usage !== void 0 ? usage.outputTokens : 0),
		uncachedInputTokens: stats.uncachedInputTokens + (usage?.uncachedInputTokens ?? 0),
		outputTokens: stats.outputTokens + (usage?.outputTokens ?? 0),
		cacheReadTokens: stats.cacheReadTokens + (usage?.cacheReadTokens ?? 0),
		cacheWriteTokens: stats.cacheWriteTokens + (usage?.cacheWriteTokens ?? 0),
		usageComplete: stats.usageComplete && usage !== void 0
	};
}
/** Apply an authoritative whole-turn usage reading over the request-by-request sum. */
function applyTurnUsage(stats, usage) {
	const buckets = harnessTokenUsage(usage);
	return buckets === void 0 ? stats : {
		...stats,
		...buckets,
		usageComplete: true
	};
}
function aggregate(state) {
	const entries = Object.values(state.turns);
	if (entries.length === 0) return null;
	return {
		...entries.reduce((sum, entry) => ({
			steps: sum.steps + entry.steps,
			llmMs: sum.llmMs + entry.llmMs,
			ttftMs: sum.ttftMs + entry.ttftMs,
			ttftSteps: sum.ttftSteps + entry.ttftSteps,
			decodeMs: sum.decodeMs + entry.decodeMs,
			decodeTokens: sum.decodeTokens + entry.decodeTokens,
			uncachedInputTokens: sum.uncachedInputTokens + entry.uncachedInputTokens,
			outputTokens: sum.outputTokens + entry.outputTokens,
			cacheReadTokens: sum.cacheReadTokens + entry.cacheReadTokens,
			cacheWriteTokens: sum.cacheWriteTokens + entry.cacheWriteTokens,
			usageComplete: sum.usageComplete && entry.usageComplete
		}), emptyTurnStats()),
		turns: new Set(entries.map((entry) => entry.turn)).size
	};
}
/** Whole-session projection folded from plugin records; `null` until the first external turn is recorded. */
const turnStatsProjection = {
	key: "harnessStats",
	stateVersion: 1,
	stateSchema,
	init: () => ({ turns: {} }),
	apply: (state, event) => {
		const record = readHostRecord(event);
		if (record?.type === "plugin:harness/step") {
			const parsed = harnessStepRecordSchema.safeParse(record.data);
			if (!parsed.success) return state;
			const step = parsed.data;
			const key = `turn:${step.turn}:host:${step.hostStep}`;
			const previous = state.turns[key];
			if (previous?.finalized === true) return state;
			const next = {
				...applyStepRecord(previous ?? {
					...emptyTurnStats(),
					turn: step.turn,
					hostStep: step.hostStep,
					finalized: false
				}, step),
				turn: step.turn,
				hostStep: step.hostStep,
				finalized: false
			};
			return { turns: {
				...state.turns,
				[key]: next
			} };
		}
		if (record?.type !== "plugin:harness/turn") return state;
		const parsed = turnRecordSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const hostStep = parsed.data.hostStep ?? 0;
		const key = `turn:${parsed.data.turn}:host:${hostStep}`;
		const previous = state.turns[key];
		const stats = parsed.data.stats ?? (previous !== void 0 ? {
			...previous,
			finalized: true
		} : {
			...emptyTurnStats(),
			steps: 0,
			usageComplete: false,
			finalized: true
		});
		return { turns: {
			...state.turns,
			[key]: {
				...stats,
				turn: parsed.data.turn,
				hostStep,
				finalized: true
			}
		} };
	},
	wire: {
		viewSchema,
		view: aggregate,
		summary: false
	}
};
//#endregion
//#region lib/types/capability-policy.js
/**
* Read-only view of the Skills Console capability catalog (`catalog.json`) for one engine.
*
* The catalog is a secret-free snapshot: flat `skills` and `mcp` variant lists, each variant carrying
* resolved cells per engine id. A missing, unreadable, or malformed snapshot resolves to no
* capabilities so the harness falls back to its legacy behavior instead of failing a turn or a tool
* call. The file is read on every lookup: the snapshot is small and a stale cache would keep a
* disabled skill or MCP server alive after the console toggled it.
* @module dsh-harness/capability-policy
*/
/** Engine ids the capability catalog covers, including the native `dsh` loop. */
const HARNESS_CAPABILITY_ENGINE_IDS = [
	"dsh",
	"claude-code",
	"codex",
	"pi",
	"antigravity",
	"grok-build",
	"opencode",
	"kimi-code",
	"zcode",
	"oh-my-pi",
	"minimax-code"
];
/** Engine id a Session binding records for the native loop; the catalog names it `dsh`. */
const NATIVE_BINDING_ENGINE_ID = "deepseek-harness";
/** Catalog id of the native loop and of DSH-owned skills and MCP servers. */
const DSH_ENGINE_ID = "dsh";
const CATALOG_SCHEMA_VERSION = 1;
const KNOWN_ENGINES = new Set(HARNESS_CAPABILITY_ENGINE_IDS);
/** Default catalog location: `<DSH_HOME>/storages/dsh-skills-console/catalog.json`. */
function defaultCapabilityCatalogFile() {
	return join(process.env.DSH_HOME || join(homedir(), ".dsh"), "storages", "dsh-skills-console", "catalog.json");
}
/**
* Normalize a binding or engine id to a catalog engine id.
* @param engineId - engine identity, including `deepseek-harness` for the native loop.
* @returns the catalog id, or undefined when the catalog does not cover the engine.
*/
function normalizeCapabilityEngineId(engineId) {
	if (typeof engineId !== "string") return void 0;
	const id = engineId === NATIVE_BINDING_ENGINE_ID ? DSH_ENGINE_ID : engineId;
	return KNOWN_ENGINES.has(id) ? id : void 0;
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseEngineIds(value) {
	if (value === void 0) return new Set(KNOWN_ENGINES);
	if (!Array.isArray(value)) return void 0;
	const ids = /* @__PURE__ */ new Set();
	for (const entry of value) if (typeof entry === "string") ids.add(entry);
	else if (isRecord(entry) && typeof entry.id === "string") ids.add(entry.id);
	return ids;
}
function parseCells(value) {
	const cells = /* @__PURE__ */ new Map();
	if (!isRecord(value)) return cells;
	for (const [engine, raw] of Object.entries(value)) {
		if (!isRecord(raw)) continue;
		cells.set(engine, {
			enabled: raw.enabled === true,
			supported: raw.supported === true
		});
	}
	return cells;
}
function parseSkill(raw) {
	if (!isRecord(raw)) return void 0;
	if (typeof raw.name !== "string" || raw.name.trim().length === 0) return void 0;
	const path = typeof raw.path === "string" && raw.path.length > 0 ? raw.path : void 0;
	return {
		id: typeof raw.id === "string" ? raw.id : raw.name,
		name: raw.name,
		description: typeof raw.description === "string" ? raw.description : "",
		...path === void 0 ? {} : { path },
		virtual: raw.virtual === true,
		origin: typeof raw.origin === "string" ? raw.origin : "",
		valid: raw.valid !== false,
		engines: parseCells(raw.engines)
	};
}
function parseMcp(raw) {
	if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.trim().length === 0) return void 0;
	const bindings = Array.isArray(raw.bindings) ? raw.bindings.flatMap((binding) => isRecord(binding) && typeof binding.engine === "string" ? [binding.engine] : []) : [];
	return {
		name: raw.name,
		origin: typeof raw.origin === "string" ? raw.origin : "",
		bindings,
		engines: parseCells(raw.engines)
	};
}
/**
* Validate a decoded catalog snapshot. Anything that is not schema version 1 with the variant shape
* the console writes is rejected as a whole, so a half-written file never narrows what engines see.
* @param raw - parsed JSON value.
* @returns the validated snapshot, or undefined when the shape does not match.
*/
function parseCapabilityCatalog(raw) {
	if (!isRecord(raw) || raw.schemaVersion !== CATALOG_SCHEMA_VERSION) return void 0;
	const engines = parseEngineIds(raw.engines);
	if (engines === void 0) return void 0;
	if (raw.skills !== void 0 && !Array.isArray(raw.skills)) return void 0;
	if (raw.mcp !== void 0 && !Array.isArray(raw.mcp)) return void 0;
	const skills = [];
	for (const entry of raw.skills ?? []) {
		const parsed = parseSkill(entry);
		if (parsed !== void 0) skills.push(parsed);
	}
	const mcp = [];
	for (const entry of raw.mcp ?? []) {
		const parsed = parseMcp(entry);
		if (parsed !== void 0) mcp.push(parsed);
	}
	return {
		engines,
		skills,
		mcp
	};
}
/**
* Read and validate one catalog file. Never throws: a missing or unreadable file, invalid JSON, or
* an unsupported schema all resolve to undefined.
* @param catalogFile - absolute path of `catalog.json`.
*/
function readCapabilityCatalog(catalogFile) {
	try {
		const text = readFileSync(catalogFile, "utf8");
		return parseCapabilityCatalog(JSON.parse(text.charCodeAt(0) === 65279 ? text.slice(1) : text));
	} catch {
		return;
	}
}
/**
* Resolve the capability policy for one engine from a validated snapshot.
* @param catalog - validated snapshot.
* @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
* @returns the resolved policy, or undefined when the engine is unknown or absent from the snapshot.
*/
function resolveEngineCapabilities(catalog, engineId) {
	const engine = normalizeCapabilityEngineId(engineId);
	if (engine === void 0 || !catalog.engines.has(engine)) return void 0;
	const skills = [];
	const taken = /* @__PURE__ */ new Set();
	for (const variant of catalog.skills) {
		if (taken.has(variant.name) || !variant.valid) continue;
		const cell = variant.engines.get(engine);
		if (cell === void 0 || !cell.enabled || !cell.supported) continue;
		taken.add(variant.name);
		skills.push({
			id: variant.id,
			name: variant.name,
			description: variant.description,
			...variant.path === void 0 ? {} : { path: variant.path },
			...variant.virtual ? { virtual: true } : {},
			origin: variant.origin
		});
	}
	const dshMcp = /* @__PURE__ */ new Map();
	for (const variant of catalog.mcp) {
		if (variant.origin !== DSH_ENGINE_ID) continue;
		const cell = variant.engines.get(engine);
		if (cell === void 0) continue;
		dshMcp.set(variant.name, (dshMcp.get(variant.name) ?? false) || cell.enabled);
	}
	const nativeMcp = /* @__PURE__ */ new Map();
	for (const variant of catalog.mcp) {
		if (variant.origin === DSH_ENGINE_ID || !variant.bindings.includes(engine)) continue;
		const enabled = variant.engines.get(engine)?.enabled === true;
		nativeMcp.set(variant.name, (nativeMcp.get(variant.name) ?? false) || enabled);
	}
	return {
		engine,
		skills,
		nativeMcp: Object.fromEntries(nativeMcp),
		dshMcp: Object.fromEntries(dshMcp)
	};
}
/**
* Whether a Host tool name is visible to an engine under resolved capabilities. Absent capabilities
* keep every tool visible. The `skill` loader stays only while a DSH registry (or virtual/pathless
* DSH) skill is enabled. A `mcp__<server>__<tool>` name is hidden only when the catalog lists its
* DSH MCP server as disabled; servers the snapshot does not know yet stay visible.
* @param capabilities - resolved capabilities of the Agent's engine, or undefined for legacy behavior.
* @param name - Host tool name.
*/
function capabilityToolVisible(capabilities, name) {
	if (capabilities === void 0) return true;
	if (name === "skill") return capabilities.skills.some((skill) => skill.origin === DSH_ENGINE_ID || skill.virtual === true || skill.path === void 0 || skill.path.length === 0);
	const match = /^mcp__(.+?)__/.exec(name);
	if (match !== null && capabilities.dshMcp[match[1]] === false) return false;
	return true;
}
/**
* Render the unified skills section appended to an engine conversation's instructions.
* @param displayName - engine display name used in the heading.
* @param capabilities - resolved capabilities of that engine.
*/
function renderCapabilitySkills(displayName, capabilities) {
	const lines = [`## Unified skills enabled for ${displayName}`, ""];
	if (capabilities.skills.length === 0) {
		lines.push("No skills are enabled for this engine. Do not use skills from any other source.");
		return lines.join("\n");
	}
	for (const skill of capabilities.skills) {
		const description = skill.description.replace(/\s+/gu, " ").trim();
		const label = description.length === 0 ? skill.name : `${skill.name}: ${description}`;
		const fileBacked = skill.virtual !== true && skill.path !== void 0 && skill.path.length > 0;
		lines.push(fileBacked ? `- ${label} — read ${skill.path} before applying` : `- ${label} — load with the DSH skill tool when the dsh MCP server is mounted`);
	}
	return lines.join("\n");
}
/** Resolves the Skills Console catalog for one engine, reading the current snapshot on every call. */
var HarnessCapabilityPolicy = class {
	/** Absolute path of the catalog snapshot this policy reads. */
	catalogFile;
	/**
	* @param catalogFile - catalog snapshot path; defaults to the DSH_HOME location.
	*/
	constructor(catalogFile = defaultCapabilityCatalogFile()) {
		this.catalogFile = catalogFile;
	}
	/**
	* Resolve the current capabilities for one engine.
	* @param engineId - binding engine id; `deepseek-harness` is normalized to `dsh`.
	* @returns the resolved policy, or undefined when the catalog is missing/invalid or names no such engine.
	*/
	forEngine(engineId) {
		const catalog = readCapabilityCatalog(this.catalogFile);
		return catalog === void 0 ? void 0 : resolveEngineCapabilities(catalog, engineId);
	}
};
//#endregion
//#region lib/types/context-window.js
/** Compact context badge: whole K or M units, no decimal places. */
function formatContextWindow(tokens) {
	if (!Number.isFinite(tokens) || tokens < 0) return "0";
	if (tokens >= 1e6) return `${Math.round(tokens / 1e6)}M`;
	if (tokens >= 1e3) {
		const kilo = Math.round(tokens / 1e3);
		return kilo >= 1e3 ? "1M" : `${kilo}K`;
	}
	return `${Math.round(tokens)} tokens`;
}
//#endregion
//#region lib/types/engine.js
/**
* The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
* Session's external engine conversation, plus the per-Session conversation pool behind it.
* @module
*/
function pickSubagent(agent) {
	const { id, status, name, role, model, startedAt, finishedAt, durationMs, tokens, parentId, lastActivity, background } = agent;
	return {
		id,
		status,
		...name === void 0 ? {} : { name },
		...role === void 0 ? {} : { role },
		...model === void 0 ? {} : { model },
		...startedAt === void 0 ? {} : { startedAt },
		...finishedAt === void 0 ? {} : { finishedAt },
		...durationMs === void 0 ? {} : { durationMs },
		...tokens === void 0 ? {} : { tokens },
		...parentId === void 0 ? {} : { parentId },
		...lastActivity === void 0 ? {} : { lastActivity },
		...background === void 0 ? {} : { background }
	};
}
function outputPreview(detail) {
	if (!detail) return void 0;
	let text = detail.output;
	if (text === void 0 && detail.rawOutput !== void 0) try {
		text = JSON.stringify(detail.rawOutput);
	} catch {
		text = void 0;
	}
	if (text === void 0 || text === "") return detail.error;
	if (text.length <= 4e3) return text;
	return text.slice(0, 2e3) + "\n…[中间已省略 " + (text.length - 4e3) + " 字符]…\n" + text.slice(-2e3);
}
function liveDiffs(detail) {
	if (!detail?.diffs?.length) return void 0;
	const clip = (text) => text.length > 3e3 ? text.slice(0, 3e3) + "\n…[已截断 " + (text.length - 3e3) + " 字符]" : text;
	return detail.diffs.slice(0, 8).map((diff) => ({
		path: String(diff.path ?? "").slice(0, 500),
		oldText: typeof diff.oldText === "string" ? clip(diff.oldText) : null,
		newText: clip(String(diff.newText ?? ""))
	}));
}
/** A repeated engine request would resend input the engine may already have acted on, so engine routes never retry. */
const NO_RETRY = resolveRetryPolicy({
	mode: "normal",
	maxRetries: 0
}, "harness engine route retryPolicy");
/** Read-only Cordis service published by session-control for Host consumers. */
const ANSWER_MODE_SERVICE = "answerMode";
/** Resolve the Session's effective answer mode without writing anything. */
function answerModePolicy(ctx, agent) {
	let service;
	try {
		service = ctx.get(ANSWER_MODE_SERVICE);
	} catch {
		return {
			restricted: true,
			mode: null
		};
	}
	if (service === void 0 || service === null) return {
		restricted: false,
		mode: "agent"
	};
	const read = typeof service === "object" || typeof service === "function" ? Reflect.get(service, "effectiveMode") : void 0;
	if (typeof read !== "function") return {
		restricted: true,
		mode: null
	};
	let mode;
	try {
		mode = read.call(service, agent);
	} catch {
		return {
			restricted: true,
			mode: null
		};
	}
	if (mode === "chat" || mode === "plan") return {
		restricted: true,
		mode
	};
	if (mode === "agent" || mode === "debug") return {
		restricted: false,
		mode
	};
	return {
		restricted: true,
		mode: null
	};
}
function restrictedMessage(displayName, mode) {
	return mode === null ? `当前回答模式状态不可用，外部引擎 ${displayName} 已暂停；请重新选择回答模式后再继续。` : `当前回答模式为 ${mode}，外部引擎 ${displayName} 在只读限制下不可用；请切换到 Agent 或 Debug 后再继续。`;
}
/**
* Trailing note of the rendered Session prompt: an engine runs its own toolset, so the note names
* either the mounted plugin tools or the ones this engine cannot reach.
* @param displayName - engine name shown in the Session header.
* @param mcpMounted - whether the Host mounted its plugin tools as an MCP server for this conversation.
* @returns the adapter note.
*/
function engineNotice(displayName, mcpMounted) {
	const tools = mcpMounted ? "Use the exact MCP tool names and argument schemas exposed by this engine for the current DeepSeek Harness session. Call SDK bindings inside the program tool that declares them. Session permissions and approvals apply." : "DeepSeek Harness plugin tools are not mounted in this engine.";
	return [
		"## Execution environment",
		"",
		`This Session runs on the ${displayName} engine. The rules, stages, and acceptance standards above still govern your work and take precedence over your harness defaults.`,
		tools,
		...process.platform === "win32" ? ["When using PowerShell, quote literal paths and read UTF-8 files with Get-Content -Encoding utf8. With rg, pass directories and -g patterns separately. An rg exit code of 1 means no matches. Check diagnostics before retrying."] : []
	].join("\n");
}
/** Latest real user input id, ignoring the empty runtime-context continuation that only opens a native step. */
function lastUserId(messages) {
	return messages.findLast((message) => message.role === "user" && message.source?.kind !== "runtime-context")?.id;
}
function safeTitle(value) {
	return value.replace(/(bearer\s+|(?:api[_-]?key|token|secret|password)[\s"']*[:=][\s"']*)[^\s&"',}]+/giu, "$1***").replace(/\bsk-[a-z0-9_-]{12,}/giu, "***").slice(0, 256);
}
function modalitiesOf(model) {
	return model.inputModalities ?? ["text"];
}
/** Text an engine receives in place of an image it cannot take. */
function imagePlaceholder(ref) {
	return `[image omitted because this engine accepts text only; attachment sha256:${String(ref.attachmentId).slice(7, 15)}]`;
}
/** Text an engine receives in place of an image the Session already offloaded. */
function offloadedPlaceholder(ref, path) {
	const identity = `image omitted to fit request image limits; ${ref.name === void 0 ? String(ref.attachmentId) : `${JSON.stringify(ref.name)} (${ref.attachmentId})`}.`;
	return path === void 0 ? `[${identity} No local image path is available; ask the user to attach it again if needed.]` : `[${identity} Read-only copy at ${JSON.stringify(path)}.]`;
}
/** One registered engine's provider routes, conversation pool, and turn execution. */
var EngineRoute = class {
	ctx;
	engine;
	records;
	bridge;
	auxiliaryFallback;
	policy;
	/** The adapter registered on `ctx.llm` for every route of the engine. */
	adapter;
	entries = /* @__PURE__ */ new Map();
	pending = /* @__PURE__ */ new Map();
	/** Engine turns waiting for or consuming their host-driven native steps. */
	runs = /* @__PURE__ */ new Map();
	active = /* @__PURE__ */ new Map();
	turnInfo = /* @__PURE__ */ new Map();
	closing = false;
	untrackedCalls = 0;
	subagentSessions;
	/**
	* @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
	* @param engine - validated engine registration.
	* @param records - binding and conversation records owned by the harness service.
	* @param bridge - loopback MCP endpoint handed to each conversation, when the Host offers one.
	* @param auxiliaryFallback - resolves the host's native route for auxiliary requests without an explicit route.
	* @param policy - Skills Console capability policy; absent keeps legacy skill and MCP behavior.
	*/
	constructor(ctx, engine, records, bridge = void 0, auxiliaryFallback = void 0, policy = void 0) {
		this.ctx = ctx;
		this.engine = engine;
		this.records = records;
		this.bridge = bridge;
		this.auxiliaryFallback = auxiliaryFallback;
		this.policy = policy;
		this.adapter = new EngineRouteAdapter(this);
		this.subagentSessions = new SubagentSessionBridge(ctx, engine.id);
		ctx.effect(() => () => this.subagentSessions.dispose(), `harness.subagents(${engine.id})`);
	}
	answerMode(agent) {
		return answerModePolicy(this.ctx, agent);
	}
	/** Observe only the live engine for this Session. This never opens or wakes a conversation. */
	processStatus(sessionId) {
		const entry = this.entries.get(brandString(sessionId));
		if (entry === void 0) return null;
		const { childCount, subagents, contextWindow: reportedWindow, contextUsed, mode, modes, plan } = entry.conversation;
		this.subagentSessions.observe(entry.agent, subagents);
		const binding = this.records.bindingOf(entry.agent.session);
		const routeWindow = this.engine.routes[binding?.provider ?? ""]?.models.find((model) => model.id === binding?.model)?.contextWindow;
		const contextWindow = reportedWindow !== void 0 && routeWindow !== void 0 && contextUsed !== void 0 && contextUsed > reportedWindow && routeWindow > reportedWindow ? routeWindow : reportedWindow ?? routeWindow;
		const boundedContextUsed = contextUsed !== void 0 && contextWindow !== void 0 && contextUsed > contextWindow ? void 0 : contextUsed;
		const capabilities = [
			"steer",
			"compact",
			"setMode"
		].filter((key) => typeof entry.conversation[key] === "function");
		const busy = this.active.has(entry.agent);
		const info = this.turnInfo.get(entry.agent.id);
		return {
			engine: this.engine.displayName,
			engineName: this.engine.displayName,
			...binding?.provider === void 0 ? {} : { provider: binding.provider },
			...binding?.model === void 0 ? {} : { model: binding.model },
			...binding?.reasoningEffort === void 0 ? {} : { reasoningEffort: binding.reasoningEffort },
			busy,
			children: childCount ?? 0,
			...info === void 0 ? {} : {
				startedAt: info.startedAt,
				lastActiveAt: info.lastActiveAt,
				...info.tokens === void 0 ? {} : { turnTokens: info.tokens },
				...!busy && info.durationMs !== void 0 ? { turnDurationMs: info.durationMs } : {}
			},
			...capabilities.length ? { capabilities } : {},
			...entry.tools.size ? { tools: [...entry.tools.values()] } : {},
			...plan?.length ? { plan } : {},
			...mode ? { mode } : {},
			...modes?.length ? { modes } : {},
			...subagents === void 0 ? {} : { subagents: subagents.map((agent) => ({
				...pickSubagent(agent),
				sessionId: this.subagentSessions.childIdOf(entry.agent.id, agent.id)
			})) },
			...boundedContextUsed === void 0 ? {} : { contextUsed: boundedContextUsed },
			...contextWindow === void 0 ? {} : { contextWindow }
		};
	}
	async control(agent, action, value) {
		const entry = this.entries.get(agent.id);
		if (action === "stop") {
			if (this.active.has(agent)) agent.cancel({ kind: "user" });
			await this.release(agent);
			return;
		}
		if (!entry || entry.agent !== agent) throw new Error("no-process");
		const policy = this.answerMode(agent);
		if (policy.restricted) throw new HarnessEngineError(restrictedMessage(this.engine.displayName, policy.mode), "HARNESS_ANSWER_MODE_RESTRICTED");
		const api = entry.conversation;
		if (action === "steer" && api.steer && this.active.has(agent) && value.trim()) return api.steer(value);
		if (action === "compact" && api.compact && !this.active.has(agent)) {
			await api.compact();
			const route = this.records.bindingOf(agent.session);
			if (route) this.reflectContext(agent.session, route, api.contextWindow);
			return;
		}
		if (action === "mode" && api.setMode && !this.active.has(agent) && api.modes?.includes(value)) return api.setMode(value);
		throw new Error("unsupported");
	}
	/**
	* Resolve one route of this engine.
	* @param provider - route name.
	* @returns the route.
	* @throws LlmError `NO_ADAPTER` when the engine does not serve the route.
	*/
	route(provider) {
		const route = Object.hasOwn(this.engine.routes, provider) ? this.engine.routes[provider] : void 0;
		if (route === void 0) throw new LlmError(`${this.engine.displayName} serves no route "${provider}"`, "NO_ADAPTER");
		return route;
	}
	/**
	* Run one model call: a conversation step becomes one engine turn; an auxiliary request goes to the auxiliary route.
	* @param options - the request the Agent loop or an auxiliary caller assembled.
	* @returns the turn's chunks.
	*/
	async *stream(options) {
		const name = this.engine.displayName;
		const agent = options.sessionId === void 0 ? void 0 : this.ctx.agents.get(options.sessionId);
		if (options.purpose !== void 0 || agent === void 0) {
			yield* this.auxiliary(options);
			return;
		}
		const loopRequest = isAgentLoopRequest(options);
		const existing = loopRequest ? this.runs.get(agent.id) : void 0;
		if (existing !== void 0 && existing.agent === agent && existing.stream.awaitingStep) {
			if (options.signal !== void 0) if (options.signal.aborted) existing.controller.abort(options.signal.reason);
			else options.signal.addEventListener("abort", () => existing.controller.abort(options.signal?.reason), { once: true });
			const entry = this.entries.get(agent.id);
			if (entry !== void 0 && entry.agent === agent) this.reflectContext(agent.session, options, entry.conversation.contextWindow);
			if (lastUserId(options.messages) !== existing.lastUserId) existing.stream.requestAnotherStep();
			yield* this.drainRun(agent, existing);
			return;
		}
		const controller = new AbortController();
		const signal = options.signal === void 0 ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
		const native = /* @__PURE__ */ new Set();
		const hostStep = currentStep(agent.session);
		const steered = loopRequest && hostStep !== void 0 && hostStep.step > 1;
		const stream = new EngineTurnStream({
			agent,
			session: agent.session,
			engineId: this.engine.id,
			engineName: name,
			signal,
			...options.signal === void 0 ? {} : { hostSignal: options.signal },
			subscribeSessionEvent: (listener) => this.ctx.on("session/event", (session, event) => {
				if (session === agent.session) listener(event);
			}),
			isNative: (callId) => native.has(callId),
			mode: loopRequest && !steered ? "steps" : "aggregate",
			hasPendingUserInput: () => agent.inbox.nextStep.some((message) => message.source.kind !== "runtime-context")
		});
		const active = {
			agent,
			stream,
			controller,
			native,
			signal,
			lastUserId: lastUserId(options.messages)
		};
		if (loopRequest && !steered) this.runs.set(agent.id, active);
		const work = (this.pending.get(agent.id) ?? Promise.resolve()).then(async () => {
			if (signal.aborted) {
				stream.finish({ kind: "cancelled" });
				return;
			}
			if (this.closing || this.ctx.agents.get(agent.id) !== agent) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${name} is no longer available for this session.`);
			this.active.set(agent, controller);
			try {
				await this.runTurn(agent, options, signal, active);
			} finally {
				this.active.delete(agent);
			}
		}).then(() => void 0, (error) => {
			stream.fail(error);
		});
		this.pending.set(agent.id, work);
		const onAbort = () => {
			if (this.active.get(agent) !== controller) stream.finish({ kind: "cancelled" });
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		work.then(() => {
			signal.removeEventListener("abort", onAbort);
			if (this.pending.get(agent.id) === work) this.pending.delete(agent.id);
			if (stream.done && (stream.currentAttached || signal.aborted)) this.releaseRun(agent, active);
		});
		yield* this.drainRun(agent, active);
	}
	/** Attach the next native step of one engine turn and relay its chunks to the host loop. */
	async *drainRun(agent, active) {
		const chunks = active.stream.take();
		if (chunks === void 0) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${this.engine.displayName} produced no further model step for this session.`);
		let completed = false;
		try {
			yield* chunks;
			completed = true;
		} finally {
			if (!completed) active.controller.abort();
			const stream = active.stream;
			if (stream.done && (stream.currentAttached || active.signal.aborted)) this.releaseRun(agent, active);
		}
	}
	releaseRun(agent, active) {
		if (this.runs.get(agent.id) === active) this.runs.delete(agent.id);
	}
	async runTurn(agent, options, signal, active) {
		const name = this.engine.displayName;
		const policy = this.answerMode(agent);
		if (policy.restricted) {
			const entry = this.entries.get(agent.id);
			if (entry !== void 0 && entry.agent === agent) try {
				await this.drop(entry);
			} catch (error) {
				this.ctx.logger.warn(`harness ${this.engine.id}: restricted-mode release failed: %o`, error);
			}
			throw stepFailure("HARNESS_ANSWER_MODE_RESTRICTED", restrictedMessage(name, policy.mode));
		}
		const binding = this.records.bindingOf(agent.session);
		const clearedEffort = binding !== null && binding.reasoningEffort !== void 0 && options.reasoningEffort === void 0 && !(this.engine.routes[options.provider]?.models.find((model) => model.id === options.model)?.efforts ?? []).includes(binding.reasoningEffort);
		if (binding !== null && (binding.engine !== this.engine.id || binding.provider !== options.provider || binding.model !== options.model || binding.reasoningEffort !== void 0 && binding.reasoningEffort !== options.reasoningEffort && !clearedEffort)) throw stepFailure("HARNESS_MODEL_LOCKED", `This session is bound to ${binding.provider}/${binding.model}; start a new session to use ${name}.`);
		const capabilities = this.policy?.forEngine(this.engine.id);
		const recorded = this.records.conversationOf(agent.session, this.engine.id);
		const previous = recorded?.inherited || recorded && recorded.cwd !== this.directoryOf(agent) ? void 0 : recorded;
		const fresh = await this.newInput(agent.session, options.messages, previous?.deliveredThrough ?? null, options, signal, capabilities);
		if (fresh === void 0) throw stepFailure("HARNESS_ENGINE_NO_INPUT", `${name} already received every message of this session; send a new message to continue.`);
		signal.throwIfAborted();
		const started = Date.now();
		this.turnInfo.set(agent.id, {
			startedAt: started,
			lastActiveAt: started,
			tokens: 0
		});
		let firstMs;
		let totals;
		let costUsd;
		let status = "failed";
		const native = active.native;
		const settledTools = /* @__PURE__ */ new Set();
		let opened;
		const host = currentStep(agent.session) ?? {
			turn: 0,
			step: ++this.untrackedCalls
		};
		const turnNumber = host.turn;
		let stepNumber = 0;
		let stepStats = emptyTurnStats();
		let finalTurnUsage;
		try {
			await waitForSnapshot(this.ctx, agent, signal);
			signal.throwIfAborted();
			let input = fresh;
			let entry;
			try {
				entry = await this.conversationFor(agent, options, previous, signal, capabilities);
			} catch (error) {
				if (!previous || !(error instanceof Error) || Reflect.get(error, "code") !== "HARNESS_ENGINE_SESSION_LOST") throw error;
				signal.throwIfAborted();
				const restored = await this.newInput(agent.session, options.messages, null, options, signal, capabilities);
				if (!restored) throw error;
				input = restored;
				entry = await this.conversationFor(agent, options, void 0, signal, capabilities);
			}
			opened = entry;
			entry.tools.clear();
			signal.throwIfAborted();
			const conversation = entry.conversation;
			this.reflectContext(agent.session, options, conversation.contextWindow);
			const run = active.stream;
			const outcome = await conversation.turn({
				content: input.content,
				text: input.content.filter((part) => typeof part === "string"),
				images: input.content.filter((part) => typeof part !== "string"),
				...options.reasoningEffort === void 0 ? {} : { reasoningEffort: options.reasoningEffort },
				signal,
				delivered: () => {
					const externalSessionId = conversation.externalSessionId;
					this.rememberConversation(agent, externalSessionId, entry.cwd);
					if (externalSessionId.length === 0) return;
					this.records.recordDelivered(agent.session, {
						engine: this.engine.id,
						externalSessionId,
						throughMessageId: input.throughMessageId
					});
				},
				emit: (event) => {
					const info = this.turnInfo.get(agent.id);
					if (info) info.lastActiveAt = Date.now();
					if (event.kind === "step") {
						const record = harnessStepRecord(turnNumber, host.step, stepNumber + 1, event);
						if (record !== void 0) {
							stepNumber += 1;
							stepStats = applyStepRecord(stepStats, record);
							try {
								appendHostRecord(agent.session, HARNESS_STEP_RECORD, record);
							} catch (error) {
								this.ctx.logger.warn("harness: 记录步骤统计失败 %o", error);
							}
						}
					}
					if ((event.kind === "text" || event.kind === "reasoning") && event.text) firstMs ??= Date.now() - started;
					if (event.kind === "usage") {
						const usage = event.usage;
						const turnTotals = event.turnTotals ?? (usage === void 0 ? void 0 : {
							input: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
							output: usage.outputTokens
						});
						if (turnTotals !== void 0) {
							totals = turnTotals;
							if (info) info.tokens = turnTotals.input + turnTotals.output;
						}
						costUsd = event.costUsd;
						if (event.turnUsage !== void 0) finalTurnUsage = event.turnUsage;
					}
					let emittedTitle;
					if (event.kind === "tool") {
						const id = event.callId;
						if (settledTools.has(id)) return;
						const previous = entry.tools.get(id);
						const terminal = event.status === "completed" || event.status === "failed";
						if (terminal) settledTools.add(id);
						const title = safeTitle(event.title || previous?.title || event.toolKind || "工具");
						emittedTitle = title;
						if (/^(?:mcp__)?dsh(?:_[a-f0-9]{12})?(?:__|\.)/iu.test(title)) native.add(id);
						const detail = event.detail;
						const now = Date.now();
						const summary = detail !== void 0 && (detail.description !== void 0 || detail.input !== void 0 || (detail.diffs?.length ?? 0) > 0 || (detail.locations?.length ?? 0) > 0 || detail.name !== void 0) ? summarizeToolDetail(detail, title) : previous?.summary ?? title;
						const kind = event.toolKind ?? previous?.kind;
						const name = detail?.name ?? previous?.name;
						const error = detail?.error === void 0 ? previous?.error : detail.error.length > 300 ? detail.error.slice(0, 300) + "…" : detail.error;
						const preview = outputPreview(detail) ?? previous?.outputPreview;
						const diffs = liveDiffs(detail) ?? previous?.diffs;
						entry.tools.set(id, {
							id,
							title,
							status: event.status,
							summary,
							startedAt: previous?.startedAt ?? now,
							...kind === void 0 ? {} : { kind },
							...name === void 0 ? {} : { name },
							...terminal ? { finishedAt: previous?.finishedAt ?? now } : previous?.finishedAt === void 0 ? {} : { finishedAt: previous.finishedAt },
							...detail?.exitCode === void 0 ? previous?.exitCode === void 0 ? {} : { exitCode: previous.exitCode } : { exitCode: detail.exitCode },
							...error === void 0 ? {} : { error },
							...preview === void 0 ? {} : { outputPreview: preview },
							...diffs === void 0 ? {} : { diffs }
						});
						if (entry.tools.size > 64) entry.tools.delete(entry.tools.keys().next().value);
					}
					run.emit(event.kind === "tool" ? {
						...event,
						title: emittedTitle ?? event.title
					} : event);
				},
				ask: (questions) => this.ask(agent, questions, signal),
				decide: (request) => this.decide(agent, request, signal)
			});
			const effective = signal.aborted && outcome.kind !== "completed" ? { kind: "cancelled" } : outcome;
			status = effective.kind;
			this.reflectContext(agent.session, options, conversation.contextWindow);
			run.finish(effective);
		} catch (error) {
			active.stream.fail(error);
			throw error;
		} finally {
			const finalStats = stepNumber === 0 ? applyTurnUsage({
				...emptyTurnStats(),
				steps: finalTurnUsage === void 0 ? 0 : 1,
				usageComplete: finalTurnUsage !== void 0
			}, finalTurnUsage) : applyTurnUsage(stepStats, finalTurnUsage);
			const row = {
				engine: this.engine.id,
				model: options.model,
				provider: options.provider,
				sessionId: agent.id,
				started,
				durationMs: Date.now() - started,
				status: signal.aborted ? "cancelled" : status,
				...firstMs === void 0 ? {} : { firstMs },
				...totals,
				...costUsd !== void 0 && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {}
			};
			this.records.report?.(row);
			if (opened) {
				for (const [id, tool] of opened.tools) if (tool.status === "pending" || tool.status === "in_progress") {
					const failed = unfinishedToolFailed(row.status === "completed", tool);
					opened.tools.set(id, {
						...tool,
						status: failed ? "failed" : "completed",
						finishedAt: Date.now()
					});
				}
				const info = this.turnInfo.get(agent.id);
				if (info) {
					info.lastActiveAt = Date.now();
					info.durationMs = row.durationMs;
				}
				try {
					const tools = [...opened.tools.values()].filter((tool) => !native.has(tool.id)).map(({ id, title, status }) => ({
						id,
						title,
						status
					}));
					appendHostRecord(agent.session, HARNESS_TURN_RECORD, {
						...row,
						turn: turnNumber,
						hostStep: host.step,
						stats: finalStats,
						tools
					});
				} catch (error) {
					this.ctx.logger.warn("harness: 记录统计失败 %o", error);
				}
			}
			this.scheduleIdle(agent);
		}
	}
	/**
	* Close the conversation of one Session, when this engine holds one.
	* @param agent - Agent whose conversation is released; a later replacement under the same id is untouched.
	* @returns after the conversation process is released.
	*/
	async release(agent) {
		this.active.get(agent)?.abort();
		const entry = this.entries.get(agent.id);
		if (entry === void 0 || entry.agent !== agent) return;
		await this.drop(entry);
	}
	/**
	* Close every conversation; later steps of this engine fail until it registers again.
	* @returns after every conversation process is released.
	*/
	async close() {
		this.closing = true;
		for (const controller of this.active.values()) controller.abort();
		await Promise.all([...this.pending.values(), ...[...this.entries.values()].map((entry) => this.drop(entry))]);
	}
	async drop(entry) {
		if (this.entries.get(entry.agent.id) === entry) this.entries.delete(entry.agent.id);
		if (entry.idle !== void 0) clearTimeout(entry.idle);
		let failure;
		let failed = false;
		try {
			await entry.conversation.close();
		} catch (error) {
			failed = true;
			failure = error;
		}
		try {
			await this.waitForConversationClosed(entry.conversation.closed);
		} catch {}
		try {
			entry.unsubscribe?.();
		} catch {}
		entry.unsubscribe = void 0;
		try {
			await this.subagentSessions.finalizeParent(entry.agent);
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: finalizing child transcripts failed: %o`, error);
		}
		if (failed) throw failure;
	}
	/** Give an adapter's own closed callbacks one bounded turn to emit terminal child events. */
	waitForConversationClosed(closed) {
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(finish, 500);
			timer.unref();
			Promise.resolve(closed).then(finish, finish);
		});
	}
	scheduleIdle(agent) {
		const entry = this.entries.get(agent.id);
		if (entry === void 0 || entry.agent !== agent) return;
		if (entry.idle !== void 0) clearTimeout(entry.idle);
		entry.idle = setTimeout(() => {
			entry.idle = void 0;
			this.drop(entry).catch((error) => {
				this.ctx.logger.warn(`harness ${this.engine.id}: idle release failed: %o`, error);
			});
		}, this.engine.idleTimeoutMs);
		entry.idle.unref();
	}
	/**
	* Render the prompt the Session's preset assembled, so an engine model runs the same mode as the
	* native loop. Several engines keep their own system prompt: the rendered text is appended there.
	* @param agent - Agent whose Session and preset the prompt describes.
	* @param endpoint - the Host tool endpoint exposed to this conversation, if enabled.
	* @param capabilities - resolved Skills Console capabilities; when present the unified skills section is appended.
	* @returns the rendered prompt with the adapter note, or undefined when the host assembles none.
	*/
	async instructionsOf(agent, endpoint, capabilities) {
		const systemPrompt = this.ctx.get("systemPrompt");
		if (systemPrompt === void 0) return void 0;
		try {
			const assembly = await systemPrompt.assemble({
				agent,
				session: agent.session,
				...endpoint && { toolStep: endpoint.captureTools() }
			});
			const text = renderPrompt({
				...assembly,
				sections: assembly.sections.filter((section) => section.name !== "tools:ptc-only")
			}).trim();
			if (text.length === 0) return void 0;
			const notice = `${text}\n\n${engineNotice(this.engine.displayName, endpoint !== void 0)}`;
			return capabilities === void 0 ? notice : `${notice}\n\n${renderCapabilitySkills(this.engine.displayName, capabilities)}`;
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: system prompt assembly failed: %o`, error);
			return;
		}
	}
	async conversationFor(agent, options, previous, signal, capabilities) {
		if (this.closing) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${this.engine.displayName} is unloading.`);
		const cwd = this.directoryOf(agent);
		const existing = this.entries.get(agent.id);
		if (existing !== void 0 && existing.agent === agent && existing.cwd === cwd) {
			if (existing.idle !== void 0) clearTimeout(existing.idle);
			existing.idle = void 0;
			return existing;
		}
		if (existing !== void 0) await this.drop(existing);
		const route = this.route(options.provider);
		const env = await this.environment(route);
		const endpoint = await this.bridge?.endpointFor(agent);
		let conversation;
		try {
			const instructions = await this.instructionsOf(agent, endpoint, capabilities);
			signal.throwIfAborted();
			conversation = await this.engine.open({
				agent,
				provider: options.provider,
				model: options.model,
				...options.reasoningEffort === void 0 ? {} : { reasoningEffort: options.reasoningEffort },
				cwd,
				env,
				...instructions === void 0 ? {} : { instructions },
				...endpoint === void 0 ? {} : { mcpServers: [{
					name: "dsh",
					url: endpoint.url,
					headers: endpoint.headers
				}] },
				...capabilities === void 0 ? {} : { capabilities },
				...previous === void 0 ? {} : { resume: { externalSessionId: previous.externalSessionId } },
				signal
			});
		} catch (error) {
			await endpoint?.close();
			throw error;
		}
		if (endpoint !== void 0) conversation.closed.then(() => {
			endpoint.close();
		});
		try {
			signal.throwIfAborted();
			if (this.closing || this.ctx.agents.get(agent.id) !== agent) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `The session left before ${this.engine.displayName} finished starting.`);
			this.rememberConversation(agent, conversation.externalSessionId, cwd);
		} catch (error) {
			await conversation.close();
			await endpoint?.close();
			throw error;
		}
		let unsubscribe;
		if (typeof conversation.observeSubagentSessions === "function") try {
			unsubscribe = conversation.observeSubagentSessions((event) => {
				this.subagentSessions.ingest(agent, event);
			});
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: read-only subagent transcript channel unavailable: ${error instanceof Error ? error.message : String(error)}`);
		}
		const entry = {
			agent,
			conversation,
			cwd,
			idle: void 0,
			tools: /* @__PURE__ */ new Map(),
			unsubscribe
		};
		this.entries.set(agent.id, entry);
		conversation.closed.then(() => {
			if (this.entries.get(agent.id) !== entry) return;
			this.entries.delete(agent.id);
			if (entry.idle !== void 0) clearTimeout(entry.idle);
			queueMicrotask(() => {
				if (entry.unsubscribe === void 0) return;
				try {
					entry.unsubscribe();
				} catch {}
				entry.unsubscribe = void 0;
				this.subagentSessions.finalizeParent(agent).catch((error) => {
					this.ctx.logger.warn(`harness ${this.engine.id}: finalizing child transcripts failed: %o`, error);
				});
			});
		});
		return entry;
	}
	/** Record an engine conversation id once the process has reported one. */
	rememberConversation(agent, externalSessionId, cwd) {
		if (externalSessionId.length === 0) return;
		const current = this.records.conversationOf(agent.session, this.engine.id);
		if (current?.externalSessionId === externalSessionId && !current.inherited && current.cwd === cwd) return;
		this.records.recordConversation(agent.session, {
			engine: this.engine.id,
			externalSessionId,
			cwd
		});
	}
	reflectContext(session, route, contextWindow) {
		if (contextWindow === void 0 || !Number.isSafeInteger(contextWindow) || contextWindow < 1) return;
		const current = session.requestContext();
		if (current?.provider !== route.provider || current.model !== route.model || current.contextWindow === contextWindow) return;
		session.append("request/context", {
			...current,
			contextWindow
		});
	}
	directoryOf(agent) {
		const working = this.ctx.get("workingDirectory");
		if (working?.host?.(agent.session)) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", "本地引擎无法直接使用远程工作目录。");
		const directory = working?.get(agent.session) ?? agent.session.header.cwd;
		if (directory === void 0) throw stepFailure("HARNESS_ENGINE_START_FAILED", `${this.engine.displayName} needs a session directory; this session records none.`);
		return directory;
	}
	async environment(route) {
		const env = { ...route.env };
		for (const [name, reference] of Object.entries(route.credentialEnv)) {
			const value = await resolveCredentialValue(this.ctx, reference);
			if (value === void 0) throw stepFailure("HARNESS_ENGINE_START_FAILED", `Credential ${reference} for ${this.engine.displayName} (${name}) is not configured.`);
			env[name] = value;
		}
		return {
			...env,
			...await this.records.providerEnv?.()
		};
	}
	async newInput(session, messages, deliveredThrough, options, signal, capabilities) {
		let start = deliveredThrough === null ? -1 : messages.findIndex((message) => message.id === deliveredThrough);
		if (start === -1) start = messages.findLastIndex((message) => message.role === "assistant");
		if (deliveredThrough === null && session.inheritedEventCount > 0) {
			const local = await session.readEvents(session.inheritedEventCount);
			const ids = new Set(local.flatMap((event) => event.type === "user/message" ? [event.data.id] : []));
			const first = messages.findIndex((message, index) => index > start && message.role === "user" && message.id !== void 0 && ids.has(message.id));
			if (first > 0) start = first - 1;
		}
		const content = [];
		let through;
		let continuation;
		const enabledSkills = capabilities === void 0 ? void 0 : new Set(capabilities.skills.map((skill) => skill.name));
		for (const message of messages.slice(start + 1)) {
			if (message.role !== "user" || message.source === void 0) continue;
			const source = message.source;
			if (source === null) continue;
			const kind = typeof source.kind === "string" ? source.kind : void 0;
			if (kind === "model-selection") continue;
			if (enabledSkills !== void 0) {
				if (kind === "skill-catalog") continue;
				if (kind === "skill-invocation" && (typeof source.name !== "string" || !enabledSkills.has(source.name))) continue;
			}
			if (kind === "user" && message.content.length === 0) {
				continuation = message.id;
				continue;
			}
			const before = content.length;
			await this.collect(message.content, options, signal, content);
			if (content.length === before) continue;
			through = message.id;
			continuation = void 0;
		}
		if (continuation !== void 0) {
			if (content.length === 0) content.push("请从上一次中断的位置继续。已完成的操作无需重复。");
			through = continuation;
		}
		if (deliveredThrough === null && start >= 0 && through !== void 0) {
			const history = messages.slice(0, start + 1).flatMap((message) => {
				if (message.role !== "assistant" && message.role !== "user") return [];
				if (message.role === "user" && (!message.source || "form" in message.source && message.source.form !== "relay" && String(message.source.kind) !== "subagent-settled")) return [];
				const text = message.content.flatMap((block) => block.type === "text" && block.text ? [block.text] : []).join("\n");
				return text ? [JSON.stringify({
					role: message.role,
					text
				})] : [];
			}).join("\n");
			if (history) content.unshift("以下是历史对话，仅作背景。请只执行后面的新请求。\n" + history.slice(-48e3) + "\n历史结束。");
		}
		return through === void 0 ? void 0 : {
			content,
			throughMessageId: through
		};
	}
	/**
	* Append one Session message's content to the turn input. An image the route's model does not
	* accept, and an image the Session already offloaded, become text the engine can still read.
	* @param content - blocks of one user message.
	* @param options - the request, naming the route and model the turn runs on.
	* @param signal - cancellation of the image reads.
	* @param parts - text and images in message order.
	*/
	async collect(content, options, signal, parts) {
		const acceptsImages = this.acceptsImages(options);
		for (const block of content) switch (block.type) {
			case "text":
				if (block.text.trim().length > 0) parts.push(block.text);
				break;
			case "file":
				parts.push(this.ctx.llm.fileRequestText(block.attachment));
				break;
			case "image":
				if (block.offloaded === true) {
					parts.push(offloadedPlaceholder(block.attachment, this.imageHostPath(block.attachment)));
					break;
				}
				if (!acceptsImages) {
					parts.push(imagePlaceholder(block.attachment));
					break;
				}
				parts.push(await this.imageOf(block.attachment, options, signal));
				break;
			default: throw stepFailure("HARNESS_ENGINE_UNSUPPORTED_CONTENT", `${this.engine.displayName} accepts text, file references, and images only; remove the ${block.type} content and send again.`);
		}
	}
	/** Whether the route's model declares image input. */
	acceptsImages(options) {
		const entry = this.route(options.provider).models.find((model) => model.id === options.model);
		return entry !== void 0 && modalitiesOf(entry).includes("image");
	}
	/** Absolute host path of one stored image, when the attachment backend is host-file-backed. */
	imageHostPath(ref) {
		const attachments = this.ctx.get("attachments");
		if (attachments === void 0 || typeof attachments.imageHostPath !== "function") return void 0;
		try {
			const path = attachments.imageHostPath(ref);
			return typeof path === "string" && path.length > 0 ? path : void 0;
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: image path lookup failed: %o`, error);
			return;
		}
	}
	/**
	* Read one image from the host's attachment store in the request version the route asks for.
	* @param ref - durable normalized attachment reference.
	* @param options - the request, naming the route and model the turn runs on.
	* @param signal - cancellation of the read.
	* @returns the bytes and metadata the engine turn carries.
	*/
	async imageOf(ref, options, signal) {
		const attachments = this.ctx.get("attachments");
		if (attachments === void 0 || typeof attachments.readImageRequest !== "function") throw stepFailure("HARNESS_ENGINE_UNSUPPORTED_CONTENT", `${this.engine.displayName} cannot read image attachments: this host mounts no attachment service.`);
		const target = this.ctx.llm.imageRequestTarget(options.provider, options.model, ref);
		const request = await attachments.readImageRequest(ref, target, signal);
		const stored = this.imageHostPath(ref);
		const path = stored !== void 0 && `sha256:${createHash("sha256").update(request.data).digest("hex")}` === ref.attachmentId ? stored : void 0;
		return {
			mediaType: request.mediaType,
			data: request.data,
			width: request.width,
			height: request.height,
			...ref.name === void 0 ? {} : { name: ref.name },
			...path === void 0 ? {} : { path }
		};
	}
	async ask(agent, questions, signal) {
		const service = this.ctx.get("userQuestions");
		if (!service || signal.aborted || !questions.length) return {};
		const { answers } = await service.ask({
			agent,
			signal,
			questions: questions.map(({ id, question, options }) => ({
				id,
				question,
				...options?.length ? { options: options.map((label) => ({ label })) } : {}
			}))
		});
		return Object.fromEntries(answers.map((a) => [a.id, a.custom ? [...a.selected, a.custom] : a.selected]));
	}
	async decide(agent, request, signal) {
		if (this.answerMode(agent).restricted) return "deny";
		const preset = this.ctx.get("permissionPresets")?.current(agent.session);
		const mode = (preset === void 0 ? void 0 : this.engine.permission.presets[preset]) ?? this.engine.permission.fallback;
		if (mode === "allow") return "allow";
		if (mode === "reject") return "deny";
		const approval = this.ctx.get("approval");
		if (approval === void 0) return "deny";
		const timeout = this.engine.approvalTimeoutMs;
		const bounded = timeout === void 0 ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
		try {
			return await approval.request({
				agent,
				toolName: `${this.engine.displayName}: ${request.toolName}`,
				reason: request.title,
				signal: bounded
			}) === "allowed-once" ? "allow" : "deny";
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: permission request failed closed: %o`, error);
			return "deny";
		}
	}
	async *auxiliary(options) {
		const route = this.engine.auxiliaryRoute ?? await this.auxiliaryFallback?.();
		if (route === void 0) throw stepFailure("HARNESS_AUXILIARY_UNAVAILABLE", `${this.engine.displayName} has no native route for ${options.purpose === void 0 ? "one-shot" : `"${String(options.purpose)}"`} requests; configure its auxiliaryRoute or a native default model.`);
		const request = {
			...options,
			provider: route.provider,
			model: route.model
		};
		delete request.reasoningEffort;
		yield* this.ctx.llm.stream(request);
	}
};
/** The `ctx.llm` adapter of one engine: catalog facts from configuration, requests answered by the engine route. */
var EngineRouteAdapter = class extends LlmAdapter {
	owner;
	constructor(owner) {
		super();
		this.owner = owner;
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: this.owner.route(provider).displayName
		};
	}
	providerRetryPolicy() {
		return NO_RETRY;
	}
	listModels(provider) {
		return Promise.resolve(this.owner.route(provider).models.map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			inputModalities: [...modalitiesOf(model)],
			...model.contextWindow === void 0 || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0 ? {} : { badge: {
				text: formatContextWindow(model.contextWindow),
				tone: "neutral"
			} }
		})));
	}
	resolveModel(provider, model) {
		const entry = this.owner.route(provider).models.find((candidate) => candidate.id === model);
		if (entry === void 0) return Promise.reject(new LlmError(`${this.owner.engine.displayName} route "${provider}" lists no model "${model}"`, "UNKNOWN_MODEL"));
		const efforts = entry.efforts ?? [];
		return Promise.resolve({
			provider,
			id: entry.id,
			name: entry.name,
			inputModalities: [...modalitiesOf(entry)],
			...entry.contextWindow === void 0 ? {} : { context: { contextWindow: entry.contextWindow } },
			...efforts.length === 0 ? {} : { reasoning: {
				efforts: efforts.map((effort) => ({
					id: brandString(effort),
					name: effort
				})),
				...entry.defaultEffort === void 0 ? {} : { defaultEffort: brandString(entry.defaultEffort) }
			} }
		});
	}
	stream(options) {
		return this.owner.stream(options);
	}
};
//#endregion
//#region lib/types/preferences.js
/** Public model settings shared by the owner UI and the engine registry. */
const SETTINGS_CHANNEL = "/harness-settings";
//#endregion
//#region lib/types/engine-settings.js
const label = z$1.string().min(1).max(256).required();
const customEngineSchema = z$1.array(z$1.object({
	id: label,
	name: label,
	command: z$1.string().min(1).max(2048).required(),
	args: z$1.array(z$1.string()).default([]),
	model: label
})).default([]).volatile();
const preferenceSchema = z$1.array(z$1.object({
	id: label,
	switchName: z$1.string().min(1).max(256),
	fallback: z$1.union([z$1.object({
		provider: label,
		model: label,
		automatic: z$1.boolean()
	}), z$1.const(void 0)]),
	preferred: z$1.union([z$1.object({
		provider: label,
		model: label
	}), z$1.const(void 0)]),
	idleTimeoutMs: z$1.natural().min(1).max(MAX_TIMER_DELAY_MS),
	models: z$1.array(z$1.object({
		provider: label,
		id: label,
		name: label,
		contextWindow: z$1.natural().min(1).max(Number.MAX_SAFE_INTEGER),
		efforts: z$1.array(label).default([]),
		defaultEffort: z$1.string().min(1),
		inputModalities: z$1.array(z$1.union(["text", "image"])).default(["text"])
	})).default([])
})).default([]).volatile();
const sessionDefaultsSchema = z$1.object({
	selection: z$1.union([z$1.object({
		provider: label,
		model: label,
		reasoningEffort: z$1.string().min(1).max(256)
	}), z$1.const(void 0)]),
	collaboration: z$1.boolean()
}).default(void 0).volatile();
const name = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f]+$/u);
const fallback = z.object({
	provider: name,
	model: name,
	automatic: z.boolean().exactOptional()
}).strict();
const selection = z.object({
	provider: name,
	model: name,
	reasoningEffort: name.exactOptional()
}).strict();
const sessionDefaults = z.object({
	selection: selection.exactOptional(),
	collaboration: z.boolean().exactOptional()
}).strict();
const request = z.object({
	revision: z.number().int().nonnegative(),
	preferences: z.object({
		id: name,
		switchName: name.exactOptional(),
		fallback: fallback.exactOptional(),
		preferred: z.object({
			provider: name,
			model: name
		}).strict().exactOptional(),
		idleTimeoutMs: z.number().int().positive().max(MAX_TIMER_DELAY_MS).exactOptional(),
		models: z.array(z.object({
			provider: name,
			id: name,
			name,
			contextWindow: z.number().int().positive().exactOptional(),
			efforts: z.array(name).max(32).exactOptional(),
			defaultEffort: name.exactOptional(),
			inputModalities: z.array(z.enum(["text", "image"])).max(2).exactOptional()
		}).strict()).max(512)
	}).strict()
}).strict();
const defaultsRequest = z.object({
	revision: z.number().int().nonnegative(),
	sessionDefaults
}).strict();
function validPreferences(value, source) {
	if (!source) return value.id === "deepseek-harness" && !value.models.length && value.idleTimeoutMs === void 0;
	const seen = /* @__PURE__ */ new Set();
	for (const row of value.models) {
		const key = JSON.stringify([row.provider, row.id]);
		const efforts = row.efforts ?? [];
		if (!Object.hasOwn(source.routes, row.provider) || seen.has(key) || new Set(efforts).size !== efforts.length || row.defaultEffort && !efforts.includes(row.defaultEffort) || row.inputModalities && !row.inputModalities.includes("text")) return false;
		seen.add(key);
	}
	const choice = value.preferred;
	return !choice || seen.has(JSON.stringify([choice.provider, choice.model])) || Object.hasOwn(source.routes, choice.provider) && source.routes[choice.provider]?.models.some((m) => m.id === choice.model) === true;
}
/** Only model facts go over the wire, including for third-party engines. */
function modelRows(engine) {
	return Object.entries(engine.routes).flatMap(([provider, route]) => route.models.map(({ id, name, contextWindow, efforts, defaultEffort, inputModalities }) => ({
		provider,
		id,
		name,
		...contextWindow === void 0 ? {} : { contextWindow },
		...efforts === void 0 ? {} : { efforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		...inputModalities === void 0 ? {} : { inputModalities }
	})));
}
/** Keep source getters live so CC Switch writes and user edits both reach the next lookup. */
function configuredEngine(source, read) {
	const routes = Object.fromEntries(Object.entries(source.routes).map(([provider, route]) => [provider, {
		get displayName() {
			return route.displayName;
		},
		get env() {
			return route.env;
		},
		get credentialEnv() {
			return route.credentialEnv;
		},
		get models() {
			const overrides = read()?.models.filter((row) => row.provider === provider);
			const original = route.models;
			if (!overrides?.length) return original;
			const models = new Map(original.map((model) => [model.id, model]));
			for (const model of overrides) models.set(model.id, model);
			return [...models.values()];
		}
	}]));
	return {
		...source,
		routes,
		get defaultModel() {
			const choice = read()?.preferred;
			return choice && Object.hasOwn(routes, choice.provider) && routes[choice.provider]?.models.some((row) => row.id === choice.model) ? choice : source.defaultModel;
		},
		get idleTimeoutMs() {
			return read()?.idleTimeoutMs ?? source.idleTimeoutMs;
		},
		open: (input) => source.open(input)
	};
}
function mountEngineSettings(ctx, source) {
	const ns = ctx.fiber.entry?.options.id ?? "harness";
	let forms;
	ctx.inject(["settings"], (child) => {
		forms = child.settings;
		child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
		child.effect(() => () => {
			forms = void 0;
		});
	});
	const revision = () => forms?.writable ? forms.describe({ redactSecrets: true }).find((row) => row.ns === ns)?.revision ?? null : null;
	ctx.inject(["connection", "webServer"], (child) => {
		child.connection.rpc.handle(SETTINGS_CHANNEL, async (method, payload, signal, peer) => {
			const fail = (code) => ({
				ok: false,
				error: {
					code,
					message: code,
					details: {}
				}
			});
			if (peer.principal.kind !== "owner") return fail("forbidden");
			signal.throwIfAborted();
			try {
				if (method === "roster") return {
					ok: true,
					value: source.roster()
				};
				if (method === "processes") {
					if (typeof payload !== "string" || !payload || payload.length > 512) return fail("invalid");
					return {
						ok: true,
						value: source.processStatus(payload)
					};
				}
				if (method === "open-switch") {
					await openSwitch();
					return {
						ok: true,
						value: null
					};
				}
				if (method === "add-engine" || method === "remove-engine") {
					if (!forms?.writable) return fail("readonly");
					const expected = revision();
					if (expected === null) return fail("readonly");
					const parsed = z.object({
						id: z.string().regex(/^acp-[a-z][a-z0-9-]{0,42}$/u),
						name,
						command: z.string().trim().min(1).max(2048).regex(/^[^\x00-\x1f]+$/u),
						model: name,
						args: z.array(z.string().max(2048).regex(/^[^\x00-\x1f]*$/u)).max(32)
					}).strict();
					let custom = [...source.custom()];
					if (method === "add-engine") {
						const config = parsed.safeParse(payload);
						if (!config.success || !source.canAdd(config.data.id) || custom.some((row) => row.id === config.data.id)) return fail("invalid-engine");
						custom.push(config.data);
					} else {
						if (typeof payload !== "string" || !custom.some((row) => row.id === payload)) return fail("invalid-engine");
						custom = custom.filter((row) => row.id !== payload);
					}
					signal.throwIfAborted();
					await forms.update(ns, { customEngines: custom }, expected);
					return {
						ok: true,
						value: null
					};
				}
				if (method === "provider" || method === "fallback") {
					if (!forms?.writable) return fail("readonly");
					const expected = revision();
					const choice = z.object({
						id: name,
						value: z.union([
							name,
							fallback,
							z.null()
						])
					}).strict().parse(payload);
					const base = source.read().engines.find((row) => row.id === choice.id);
					if (expected === null || !base) return fail("invalid");
					const preferences = { ...base.preferences };
					if (method === "provider") if (choice.value === null) delete preferences.switchName;
					else if (typeof choice.value === "string") {
						await switchEnvironment(choice.id, choice.value);
						preferences.switchName = choice.value;
					} else return fail("invalid");
					else if (choice.value === null) delete preferences.fallback;
					else if (typeof choice.value === "object") {
						const { provider, model } = choice.value;
						if (!(await ctx.llm.listModels(provider)).some((row) => row.id === model)) return fail("invalid");
						preferences.fallback = choice.value;
					} else return fail("invalid");
					signal.throwIfAborted();
					await forms.update(ns, { enginePreferences: [...source.preferences().filter((r) => r.id !== choice.id), preferences] }, expected);
					return {
						ok: true,
						value: null
					};
				}
				if (method === "save") {
					const parsed = request.safeParse(payload);
					if (!parsed.success) return fail("invalid");
					const { preferences, revision: expected } = parsed.data;
					if (!forms?.writable) return fail("readonly");
					if (revision() !== expected) return fail("conflict");
					if (!await source.validate(preferences)) return fail("invalid");
					const rows = source.preferences().filter((row) => row.id !== preferences.id);
					const old = source.preferences().find((row) => row.id === preferences.id);
					if (old?.switchName) preferences.switchName = old.switchName;
					else delete preferences.switchName;
					if (old?.fallback) preferences.fallback = { ...old.fallback };
					else delete preferences.fallback;
					if (preferences.models.length || preferences.preferred || preferences.idleTimeoutMs || preferences.switchName || preferences.fallback) rows.push(preferences);
					signal.throwIfAborted();
					await forms.update(ns, { enginePreferences: rows }, expected);
				} else if (method === "save-session-defaults") {
					const parsed = defaultsRequest.safeParse(payload);
					if (!parsed.success) return fail("invalid");
					if (!forms?.writable) return fail("readonly");
					if (revision() !== parsed.data.revision) return fail("conflict");
					if (!await source.validateSessionDefaults(parsed.data.sessionDefaults)) return fail("invalid");
					signal.throwIfAborted();
					await forms.update(ns, { sessionDefaults: parsed.data.sessionDefaults }, parsed.data.revision);
				} else if (method !== "load") return {
					ok: true,
					value: await source.operate(method, payload, signal)
				};
				return {
					ok: true,
					value: {
						...source.read(),
						sessionDefaults: source.sessionDefaults() ?? {},
						revision: revision(),
						providers: await readSwitch(),
						canOpenSwitch: !!switchLauncher()
					}
				};
			} catch (error) {
				if (signal.aborted) throw error;
				if (error instanceof z.ZodError) return fail("invalid");
				if (error instanceof HarnessEngineError) return {
					ok: false,
					error: {
						code: error.code,
						message: error.message,
						details: {}
					}
				};
				if (error instanceof Error && [
					"no-process",
					"unsupported",
					"invalid",
					"unsupported-provider",
					"subagents-unavailable",
					"invalid-engine"
				].includes(error.message)) return fail(error.message);
				return fail(error instanceof Error && Reflect.get(error, "code") === "SETTINGS_CONFLICT" ? "conflict" : "unavailable");
			}
		});
	});
}
//#endregion
//#region lib/types/records.js
/**
* The harness plugin records and the two projections that fold them: the Session's binding,
* published to clients as `modelSelectionLock`, and its external engine conversations.
* @module
*/
/** Record of the binding a Session's first model step wrote. */
const BOUND_RECORD = "plugin:harness/bound";
/** Record of an external engine conversation opened for a Session. */
const ENGINE_SESSION_RECORD = "plugin:harness/engine-session";
/** Record of the last Session message an external engine conversation accepted. */
const DELIVERED_RECORD = "plugin:harness/delivered";
const bindingSchema = z.object({
	engine: z.string().min(1),
	preset: z.string().min(1).exactOptional(),
	provider: z.string().min(1),
	model: z.string().min(1),
	reasoningEffort: z.string().min(1).exactOptional(),
	collaboration: z.boolean().exactOptional()
}).strict();
const engineSessionRecordSchema = z.object({
	engine: z.string().min(1),
	externalSessionId: z.string().min(1),
	cwd: z.string().min(1)
}).strict();
const deliveredRecordSchema = z.object({
	engine: z.string().min(1),
	externalSessionId: z.string().min(1),
	throughMessageId: z.string().min(1)
}).strict();
const lockSchema = z.object({ selection: z.object({
	provider: z.string().min(1),
	model: z.string().min(1),
	reasoningEffort: z.string().min(1).exactOptional()
}).strict() }).strict();
const bindingProjection = {
	key: "modelSelectionLock",
	stateVersion: 2,
	stateSchema: z.object({
		inheritedEventCount: z.number().int().nonnegative(),
		binding: bindingSchema.nullable(),
		lock: lockSchema.nullable()
	}).strict(),
	init: (_header, inheritedEventCount) => ({
		inheritedEventCount,
		binding: null,
		lock: null
	}),
	apply: (state, event) => {
		if (state.binding !== null) return state;
		const record = readHostRecord(event);
		if (record?.type !== "plugin:harness/bound" || record.seq < state.inheritedEventCount) return state;
		const parsed = bindingSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const { provider, model, reasoningEffort } = parsed.data;
		return {
			...state,
			binding: parsed.data,
			lock: { selection: {
				provider,
				model,
				...reasoningEffort === void 0 ? {} : { reasoningEffort }
			} }
		};
	},
	wire: {
		viewSchema: lockSchema.nullable(),
		view: (state) => state.lock,
		summary: false
	}
};
const engineSessionStateSchema = z.object({
	externalSessionId: z.string().min(1),
	cwd: z.string().min(1),
	deliveredThrough: z.string().min(1).nullable(),
	inherited: z.boolean()
}).strict();
/**
* Fold `plugin:harness/engine-session` and `plugin:harness/delivered` records into each engine's latest
* conversation. A delivery record applies only to the conversation it names. A conversation recorded
* inside the fork-inherited prefix is marked `inherited`. Invalid payloads are skipped, as a restored
* record carries whatever an earlier build wrote.
*/
const engineSessionsProjection = {
	key: "harnessEngineSessions",
	stateVersion: 1,
	stateSchema: z.object({
		inheritedEventCount: z.number().int().nonnegative(),
		engines: z.record(z.string(), engineSessionStateSchema)
	}).strict(),
	init: (_header, inheritedEventCount) => ({
		inheritedEventCount,
		engines: {}
	}),
	apply: (state, event) => {
		const record = readHostRecord(event);
		if (record?.type === "plugin:harness/engine-session") {
			const parsed = engineSessionRecordSchema.safeParse(record.data);
			if (!parsed.success) return state;
			const { engine, externalSessionId, cwd } = parsed.data;
			const next = {
				externalSessionId,
				cwd,
				deliveredThrough: null,
				inherited: record.seq < state.inheritedEventCount
			};
			return {
				...state,
				engines: {
					...state.engines,
					[engine]: next
				}
			};
		}
		if (record?.type !== "plugin:harness/delivered") return state;
		const parsed = deliveredRecordSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const current = state.engines[parsed.data.engine];
		if (current?.externalSessionId !== parsed.data.externalSessionId) return state;
		return {
			...state,
			engines: {
				...state.engines,
				[parsed.data.engine]: {
					...current,
					deliveredThrough: parsed.data.throughMessageId
				}
			}
		};
	}
};
const engineChoiceSchema = z.object({
	id: z.string().min(1),
	name: z.string().min(1),
	provider: z.string(),
	providers: z.array(z.string().min(1)).exactOptional(),
	model: z.string(),
	reasoningEffort: z.string().min(1).exactOptional()
}).strict();
const engineRosterSchema = z.object({ engines: z.array(engineChoiceSchema) }).strict();
/**
* Publish the composer engine button's roster. The folded state is the roster at initialization.
* The wire view reads the live registry, so a checkpoint from an earlier registration still lists
* engines that registered later.
* @param read - current engines, including the native row.
* @returns the projection definition.
*/
function enginesProjection(read) {
	return {
		key: "harnessEngines",
		stateVersion: 1,
		stateSchema: engineRosterSchema,
		init: () => read(),
		apply: (state) => state,
		wire: {
			viewSchema: engineRosterSchema,
			view: () => read(),
			summary: false
		}
	};
}
//#endregion
//#region lib/types/mcp.js
/**
* Loopback MCP endpoint that offers selected Host tools to one engine conversation.
*
* An engine runs its own toolset, so the Session's plugin tools are unreachable from it. Each
* conversation receives the address of this endpoint, whose bearer token names the Agent the
* calls run for: a tool call lands in the Session the engine is answering, not in a helper Agent.
* @module
*/
const MCP_PATH = "/mcp";
const SERVER_NAME = "dsh_harness";
const INSTRUCTIONS = "Use the exact MCP tool names and argument schemas supplied by your client. Session permissions and approvals apply.";
const mcpInputSchema = z.object({
	type: z.literal("object").default("object"),
	properties: z.record(z.string(), z.json()).optional(),
	required: z.array(z.string()).optional()
}).catchall(z.json());
/** The bearer token of a request, from the Authorization header or the `token` query parameter. */
function tokenOf(request, url) {
	const header = request.headers.authorization;
	if (header !== void 0) {
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		if (match?.[1] !== void 0) return match[1];
	}
	return url.searchParams.get("token") ?? "";
}
/** Present one canonical tool result as MCP content; blocks MCP cannot carry are sent as JSON text. */
async function callResult(ctx, agent, content, isError, signal) {
	const blocks = await Promise.all(content.map(async (block) => {
		if (block.type === "text") return {
			type: "text",
			text: block.text
		};
		if (block.type === "image" && !block.offloaded) {
			const attachments = ctx.get("attachments");
			const selection = agent.model.current();
			if (attachments?.readImageRequest && selection) try {
				const target = ctx.llm.imageRequestTarget(selection.provider, selection.model, block.attachment);
				const image = await attachments.readImageRequest(block.attachment, target, signal);
				return {
					type: "image",
					data: Buffer.from(image.data).toString("base64"),
					mimeType: image.mediaType
				};
			} catch {
				signal.throwIfAborted();
			}
		}
		return {
			type: "text",
			text: JSON.stringify(block)
		};
	}));
	return {
		content: blocks.length === 0 ? [{
			type: "text",
			text: isError ? "The tool failed without output." : "Done."
		}] : blocks,
		...isError ? { isError: true } : {}
	};
}
/**
* One loopback MCP endpoint per engine conversation. The listener starts on the first request for an
* endpoint, binds 127.0.0.1 on a free port, and every request is answered by a fresh stateless
* protocol connection scoped to that token's Agent.
*/
var HarnessMcpBridge = class {
	ctx;
	options;
	records = /* @__PURE__ */ new Map();
	byAgent = /* @__PURE__ */ new Map();
	listener;
	origin;
	starting;
	/**
	* @param ctx - Host context with the tool registry the calls run against.
	* @param options - Candidate tool names and the diagnostic sink.
	*/
	constructor(ctx, options) {
		this.ctx = ctx;
		this.options = options;
	}
	/**
	* The address of one Agent's endpoint, started on first use.
	* @param agent - Agent whose Session receives the calls.
	* @returns the endpoint, or undefined when the Host has no tool registry.
	*/
	async endpointFor(agent) {
		if (this.ctx.get("tools") === void 0) return void 0;
		const existing = this.byAgent.get(agent.id);
		if (existing !== void 0) return existing;
		const origin = await this.ensureListener();
		const token = randomBytes(32).toString("hex");
		const endpoint = {
			url: `${origin}${MCP_PATH}?token=${token}`,
			headers: { authorization: `Bearer ${token}` },
			captureTools: () => ToolStep.capture({ getAll: () => this.definitions(record).filter((tool) => this.asMcpTool(tool) !== void 0) }, agent),
			close: async () => {
				await this.closeRecord(record);
			}
		};
		const record = {
			token,
			agent,
			tools: this.options.tools,
			servers: /* @__PURE__ */ new Set(),
			endpoint,
			abort: new AbortController(),
			programs: /* @__PURE__ */ new Map(),
			lastListed: [],
			closed: false
		};
		this.records.set(token, record);
		this.byAgent.set(agent.id, endpoint);
		return endpoint;
	}
	/** Stop the listener and drop every token. */
	async stop() {
		for (const record of [...this.records.values()]) await this.closeRecord(record);
		const listener = this.listener;
		this.listener = void 0;
		this.origin = void 0;
		this.starting = void 0;
		if (listener === void 0) return;
		await new Promise((resolve) => {
			listener.close(() => {
				resolve();
			});
		});
	}
	async closeRecord(record) {
		if (record.closed) return;
		record.closed = true;
		record.abort.abort();
		this.records.delete(record.token);
		if (this.byAgent.get(record.agent.id) === record.endpoint) this.byAgent.delete(record.agent.id);
		for (const server of record.servers) await server.close().catch(() => void 0);
		record.servers.clear();
	}
	async ensureListener() {
		if (this.origin !== void 0) return this.origin;
		this.starting ??= new Promise((resolve, reject) => {
			const listener = createServer((request, response) => {
				this.handle(request, response).catch((error) => {
					this.options.warn("harness mcp request failed", error);
					if (!response.headersSent) response.writeHead(500);
					response.end("harness mcp request failed");
				});
			});
			listener.once("error", reject);
			listener.listen(0, "127.0.0.1", () => {
				const address = listener.address();
				if (address === null || typeof address === "string") {
					reject(/* @__PURE__ */ new Error("harness mcp listener has no TCP address"));
					return;
				}
				this.listener = listener;
				this.origin = `http://127.0.0.1:${address.port}`;
				resolve(this.origin);
			});
		}).catch((error) => {
			this.starting = void 0;
			throw error;
		});
		return this.starting;
	}
	async handle(request, response) {
		const url = new URL(request.url ?? "/", this.origin ?? "http://127.0.0.1");
		if (url.pathname !== MCP_PATH) {
			response.writeHead(404).end("not found");
			return;
		}
		const record = this.records.get(tokenOf(request, url));
		if (record === void 0) {
			response.writeHead(401).end("unknown token");
			return;
		}
		const disconnected = new AbortController();
		response.once("close", () => {
			if (!response.writableEnded) disconnected.abort();
		});
		const server = this.connection(record, disconnected.signal);
		const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: void 0 });
		try {
			await server.connect(transport);
			await transport.handleRequest(request, response);
		} finally {
			record.servers.delete(server);
			await transport.close().catch(() => void 0);
			await server.close().catch(() => void 0);
		}
	}
	/** The protocol connection of one request: tool listing and calls for the token's Agent. */
	connection(record, disconnected) {
		const server = new Server({
			name: SERVER_NAME,
			version: "1.0.0"
		}, {
			capabilities: { tools: {} },
			instructions: INSTRUCTIONS
		});
		record.servers.add(server);
		server.setRequestHandler("tools/list", () => ({ tools: this.definitions(record).flatMap((definition) => this.asMcpTool(definition) ?? []) }));
		server.setRequestHandler("tools/call", (request, extra) => this.call(record, request.params.name, request.params.arguments ?? {}, AbortSignal.any([
			extra.mcpReq.signal,
			disconnected,
			record.abort.signal
		])));
		return server;
	}
	/** A malformed or cyclic schema must not prevent the client from loading unrelated tools. */
	asMcpTool(definition) {
		try {
			const inputSchema = mcpInputSchema.parse(definition.parameters);
			JSON.stringify(inputSchema);
			return {
				name: definition.name,
				description: definition.description,
				inputSchema
			};
		} catch {
			this.options.warn("harness mcp: skipping invalid input schema", definition.name);
			return;
		}
	}
	/** Definitions of the configured names the Agent can call right now, as MCP tools. */
	definitions(record) {
		const tools = this.ctx.get("tools");
		if (tools === void 0 || record.closed) return [];
		try {
			const visible = tools.getAll(record.agent).filter(({ name }) => this.visible(record, name));
			record.lastListed = visible.map((tool) => tool.name);
			return visible;
		} catch (error) {
			this.options.warn("harness mcp: cannot enumerate tools, checking known names individually", error);
			return [...new Set(record.tools ?? record.lastListed)].flatMap((name) => {
				if (!this.visible(record, name)) return [];
				return this.definition(tools, name, record.agent) ?? [];
			});
		}
	}
	/** Whether the allowlist and the Agent's capability filter both admit one tool; a throwing filter hides it. */
	visible(record, name) {
		if (record.tools !== void 0 && !record.tools.includes(name)) return false;
		const visible = this.options.visible;
		if (visible === void 0) return true;
		try {
			return visible(record.agent, name) === true;
		} catch (error) {
			this.options.warn(`harness mcp: visibility check for tool ${name} failed`, error);
			return false;
		}
	}
	definition(tools, name, agent) {
		try {
			return tools.get(name, agent);
		} catch (error) {
			this.options.warn(`harness mcp: tool ${name} is ambiguous for this Session`, error);
			return;
		}
	}
	async call(record, name, args, signal) {
		let tools = this.ctx.get("tools");
		if (tools === void 0) return {
			content: [{
				type: "text",
				text: "The Host has no tool registry."
			}],
			isError: true
		};
		const unavailable = {
			content: [{
				type: "text",
				text: `unknown tool ${JSON.stringify(name)}`
			}],
			isError: true
		};
		if (record.closed || !this.visible(record, name)) return unavailable;
		const definition = this.definition(tools, name, record.agent);
		if (!definition || !this.asMcpTool(definition)) return unavailable;
		const program = name === "run_code" || name === "cua_run_code";
		const previous = program ? record.programs.get(name) : void 0;
		const slot = program ? Promise.withResolvers() : void 0;
		if (slot) record.programs.set(name, slot.promise);
		try {
			if (previous) {
				await previous;
				tools = this.ctx.get("tools");
				if (!tools || record.closed || !this.visible(record, name) || this.definition(tools, name, record.agent) !== definition) return unavailable;
			}
			signal.throwIfAborted();
			const call = toolCall(name, args);
			const finish = beginTool(record.agent.session, call);
			let batch;
			try {
				batch = await tools.execute({
					calls: [call],
					agent: record.agent,
					signal
				});
			} finally {
				finish?.(batch?.results[0]?.result);
			}
			const outcome = batch.results[0];
			if (outcome === void 0) return {
				content: [{
					type: "text",
					text: "The tool registry settled without a result."
				}],
				isError: true
			};
			const content = [...outcome.result.content, ...batch.additionalContexts.flatMap((message) => message.content)];
			return await callResult(this.ctx, record.agent, content, outcome.result.isError, signal);
		} catch (error) {
			return {
				content: [{
					type: "text",
					text: `The tool call failed: ${error instanceof Error ? error.message : String(error)}`
				}],
				isError: true
			};
		} finally {
			if (slot) {
				slot.resolve();
				if (record.programs.get(name) === slot.promise) record.programs.delete(name);
			}
		}
	}
};
//#endregion
//#region lib/types/index.js
/**
* Per-Session harness binding. The first model step of every Session records its engine, preset, and model route;
* later steps and Session model selections must keep that route. External agent engines register on
* `ctx.harness`, which answers their provider routes by running one turn of the Session's engine conversation per
* model step.
* @module dsh-harness
*/
/** Engine identity recorded for Sessions whose model steps run on the native Agent loop. */
const NATIVE_ENGINE_ID = "deepseek-harness";
/** Display name of the native Agent loop in lock and mismatch messages. */
const NATIVE_ENGINE_NAME = "DeepSeek Harness";
/** Whether two selections name the same route and effort; an absent effort is its own value. */
function sameSelection(binding, selection) {
	return binding.provider === selection.provider && binding.model === selection.model && binding.reasoningEffort === selection.reasoningEffort;
}
/** Render a binding route with its explicit effort. */
function routeText(route) {
	return route.reasoningEffort === void 0 ? `${route.provider}/${route.model}` : `${route.provider}/${route.model} (${route.reasoningEffort})`;
}
/** The lock view published for a recorded binding. */
function selectionLock(binding) {
	return { selection: {
		provider: binding.provider,
		model: binding.model,
		...binding.reasoningEffort === void 0 ? {} : { reasoningEffort: binding.reasoningEffort }
	} };
}
/**
* The `ctx.harness` service: engine registry, Session binding, and the model-route lock. Every Session binds at its
* first admitted model step; the binding then refuses Session model selections and fails model steps that name
* another route, so a Session keeps one harness and one model for its lifetime.
*/
var HarnessService = class extends Service {
	config;
	static inject = [
		"agents",
		"llm",
		"sessionProjections",
		"tools"
	];
	static Config = z$1.object({
		enginePreferences: preferenceSchema,
		customEngines: customEngineSchema,
		sessionDefaults: sessionDefaultsSchema,
		nativeDefault: z$1.union([z$1.object({
			provider: z$1.string().min(1).required(),
			model: z$1.string().min(1).required(),
			reasoningEffort: z$1.string().min(1)
		}), z$1.const(void 0)]).description("Model the engine button records when DeepSeek Harness is chosen."),
		mcp: z$1.object({
			enabled: z$1.boolean(),
			tools: z$1.array(z$1.string().min(1)).default(void 0)
		}).description("Offer Host tools to engine conversations over a loopback MCP endpoint."),
		capabilities: z$1.object({ catalogFile: z$1.string().min(1) }).description("Skills Console catalog snapshot that scopes skills and DSH MCP servers per engine.")
	});
	bindingHandle;
	conversationHandle;
	owner;
	engines = /* @__PURE__ */ new Map();
	bridge;
	policy;
	metrics = [];
	nativeMetrics = new NativeMetrics();
	recoveries = /* @__PURE__ */ new WeakMap();
	lastTurn = /* @__PURE__ */ new WeakMap();
	factories = /* @__PURE__ */ new Set();
	custom = /* @__PURE__ */ new Map();
	/**
	* @param ctx - Host context carrying Agents, LLM, and Session projections.
	* @param config - validated harness settings.
	*/
	constructor(ctx, config) {
		super(ctx, "harness");
		this.config = config;
		this.owner = ctx;
		this.policy = new HarnessCapabilityPolicy(config.capabilities?.catalogFile ?? join(process.env.DSH_HOME || join(homedir(), ".dsh"), "storages", "dsh-skills-console", "catalog.json"));
		this.bridge = config.mcp?.enabled ?? true ? new HarnessMcpBridge(ctx, {
			tools: config.mcp?.tools,
			visible: (agent, name) => this.mcpToolVisible(agent, name),
			warn: (message, error) => {
				ctx.logger.warn(`${message}: %o`, error);
			}
		}) : void 0;
	}
	async [Service.init]() {
		const ctx = this.owner;
		await prepareHostRuntime(ctx);
		ctx.effect(() => () => this.bridge?.stop(), "harness mcp bridge");
		this.bindingHandle = await ctx.sessionProjections.register(bindingProjection);
		this.conversationHandle = await ctx.sessionProjections.register(engineSessionsProjection);
		await ctx.sessionProjections.register(enginesProjection(() => this.roster()));
		await ctx.sessionProjections.register(turnStatsProjection);
		mountEngineSettings(ctx, {
			roster: () => this.roster(),
			custom: () => this.config.customEngines.get().map((row) => ({
				...row,
				args: [...row.args]
			})),
			canAdd: (id) => this.factories.size > 0 && !this.engines.has(id) && !ctx.llm.listProviders().some((p) => p.id === id),
			operate: (method, payload, signal) => this.operate(method, payload, signal),
			processStatus: (sessionId) => this.processStatus(sessionId),
			preferences: () => this.config.enginePreferences.get(),
			sessionDefaults: () => this.sessionDefaults(),
			validateSessionDefaults: (value) => this.validateSessionDefaults(value),
			read: () => ({ engines: this.roster().engines.map((choice) => {
				const source = this.engines.get(choice.id)?.source;
				return {
					...choice,
					...source ? { idleTimeoutMs: source.idleTimeoutMs } : {},
					models: source ? modelRows(source) : [],
					preferences: this.preference(choice.id) ?? {
						id: choice.id,
						models: []
					}
				};
			}) }),
			validate: async (value) => {
				if (!validPreferences(value, this.engines.get(value.id)?.source)) return false;
				const choice = value.preferred;
				if (value.id !== NATIVE_ENGINE_ID || !choice) return true;
				return !this.engineForProvider(choice.provider) && (await ctx.llm.listModels(choice.provider)).some((row) => row.id === choice.model);
			}
		});
		ctx.on("loader/volatile-update", () => {
			this.syncCustom();
			for (const { engine } of this.engines.values()) for (const provider of Object.keys(engine.routes)) ctx.emit("llm/models-updated", provider);
		});
		ctx.on("llm/models-updated", (provider) => {
			this.clearStaleEffortSelection(provider);
		});
		ctx.on("agent/pre-step", async (payload, next) => this.guardStep(payload, next), { prepend: true });
		ctx.on("api-session/model-selecting", (agent, selection) => this.refusal(agent, selection));
		const releases = /* @__PURE__ */ new Map();
		const guard = (agent) => {
			if (releases.has(agent)) return;
			const model = agent.model;
			const original = model.select;
			const descriptor = Object.getOwnPropertyDescriptor(model, "select");
			const guarded = (selection) => {
				const refusal = this.refusal(agent, selection);
				if (refusal) throw new HarnessEngineError(refusal.reason, "HARNESS_MODEL_LOCKED");
				original.call(model, selection);
			};
			model.select = guarded;
			releases.set(agent, () => {
				if (model.select !== guarded) return;
				if (descriptor) Object.defineProperty(model, "select", descriptor);
				else Reflect.deleteProperty(model, "select");
			});
			const binding = this.bindingOf(agent.session);
			const current = model.current();
			if (binding && (!current || !sameSelection(binding, current) && !this.isStaleEffortClear(binding, current))) original.call(model, {
				provider: binding.provider,
				model: binding.model,
				...binding.reasoningEffort ? { reasoningEffort: binding.reasoningEffort } : {}
			});
		};
		this.guardTeamChanges(ctx);
		ctx.on("agent/created", async ({ agent, source, signal }) => {
			guard(agent);
			await this.applySessionDefaults(agent, source, signal);
		});
		for (const agent of ctx.agents.list()) guard(agent);
		ctx.effect(() => () => {
			for (const release of releases.values()) release();
			releases.clear();
		});
		ctx.on("agent/disposed", ({ agent }) => {
			releases.get(agent)?.();
			releases.delete(agent);
			for (const { engine, route } of this.engines.values()) route.release(agent).catch((error) => {
				ctx.logger.warn(`harness ${engine.id}: releasing session "${agent.id}" failed: %o`, error);
			});
		});
		ctx.on("session/event", (session, event) => {
			trackStep(session, event);
			if (event.type !== "turn/start" && event.type !== "turn/end" && event.type !== "assistant/message" && event.type !== "assistant/attempt") return;
			const agent = ctx.agents.get(session.id);
			if (agent?.session !== session) return;
			const binding = this.bindingOf(session);
			const row = this.nativeMetrics.record(agent, event, binding);
			if (row) this.report(row);
			if (event.type === "turn/start") {
				this.lastTurn.set(agent, event.data.turn);
				this.recoveries.delete(agent);
			}
			if (event.type === "turn/end" && event.data.reason.kind === "error" && binding && ![
				"HARNESS_MODEL_LOCKED",
				"HARNESS_ENGINE_NO_INPUT",
				"ABORTED"
			].includes(event.data.reason.error.code)) this.prepareRecovery(agent, binding, event.data.turn, event.seq).catch((error) => {
				ctx.logger.warn("harness: 无法建立备用会话 %o", error);
			});
		});
	}
	/**
	* Read the binding a Session's first model step recorded.
	* @param session - Session whose committed records are read.
	* @returns the binding, or null before the first model step.
	*/
	bindingOf(session) {
		return this.bindingHandle.stateOf(session)?.binding ?? null;
	}
	/**
	* Whether a Host tool stays visible to the Agent's engine under the Skills Console catalog.
	* The bound engine selects the policy; unbound Sessions and the native loop read the `dsh` policy.
	* Absent capabilities or an engine the catalog does not cover keep the tool visible.
	* @param agent - Agent whose Session binding selects the engine policy.
	* @param name - Host tool name as the loopback MCP bridge lists it.
	*/
	mcpToolVisible(agent, name) {
		const bound = this.bindingOf(agent.session)?.engine;
		const engine = bound && bound !== NATIVE_ENGINE_ID ? bound : "dsh";
		return capabilityToolVisible(this.policy.forEngine(engine), name);
	}
	/** Read the live teamwork state when the Host exposes a readable team service. */
	collaborationSnapshot(agent) {
		const teams = this.owner.get("agentTeams");
		if (teams === void 0 || typeof teams.isEnabled !== "function") return void 0;
		try {
			const enabled = teams.isEnabled(agent);
			return typeof enabled === "boolean" ? enabled : void 0;
		} catch {
			return;
		}
	}
	/** Refuse an admitted step when the live teamwork state drifted from the binding snapshot. */
	assertCollaborationMatches(agent, binding) {
		if (binding.collaboration === void 0) return;
		if (this.collaborationSnapshot(agent) !== binding.collaboration) throw stepFailure("HARNESS_CONFIG_LOCKED", `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，协作模式与绑定时不一致，无法继续。请新建会话。`);
	}
	/**
	* Explicitly lock an unbound Session to its currently selected route before the first model step.
	* The durable binding is the same record the first step writes, so the step guard, the `model.select`
	* wrapper and the Agent teamwork guard keep applying without another lock path.
	* @param agent - live Agent whose Session should be bound.
	* @param requested - route shown by the caller; when given it must match the Agent's current selection.
	* @returns the recorded binding in the client `modelSelectionLock` shape.
	*/
	async lockSelection(agent, requested) {
		const current = agent.model.current();
		if (!current) throw new Error("invalid");
		const desired = requested === void 0 ? {
			provider: String(current.provider),
			model: String(current.model),
			...current.reasoningEffort === void 0 ? {} : { reasoningEffort: String(current.reasoningEffort) }
		} : {
			provider: requested.provider,
			model: requested.model,
			...requested.reasoningEffort === void 0 ? {} : { reasoningEffort: requested.reasoningEffort }
		};
		if (!sameSelection(current, desired)) throw new Error("invalid");
		const existing = this.bindingOf(agent.session);
		if (existing !== null) {
			if (!sameSelection(existing, desired)) throw new HarnessEngineError(this.refusal(agent, desired)?.reason ?? "当前会话已锁定。请带历史新建会话来切换。", "HARNESS_MODEL_LOCKED");
			return selectionLock(existing);
		}
		if (!await this.selectionAvailable(desired)) throw new Error("invalid");
		const settled = this.bindingOf(agent.session);
		if (settled !== null) {
			if (!sameSelection(settled, desired)) throw new HarnessEngineError(this.refusal(agent, desired)?.reason ?? "当前会话已锁定。请带历史新建会话来切换。", "HARNESS_MODEL_LOCKED");
			return selectionLock(settled);
		}
		const latest = agent.model.current();
		if (!latest || !sameSelection(latest, desired)) throw new Error("invalid");
		this.bind(agent, desired);
		return selectionLock(desired);
	}
	/**
	* Register one external engine for the calling plugin's lifetime: its provider routes join `ctx.llm`, and its
	* preset's Sessions run their model steps as engine turns. Disposal releases the routes and closes every
	* conversation of the engine.
	* @param engine - engine identity, preset, routes, policies, and conversation opener.
	* @returns the effect disposer.
	* @throws {@link HarnessEngineError} `HARNESS_ENGINE_INVALID` when the registration conflicts with another engine
	*   or names an unlisted model.
	*/
	registerEngine(source) {
		this.assertRegistrable(source);
		const engine = configuredEngine(source, () => this.preference(source.id));
		const records = {
			report: (row) => this.report(row),
			providerEnv: () => this.providerEnv(engine.id),
			bindingOf: (session) => this.bindingOf(session),
			conversationOf: (session, id) => {
				const entries = this.conversationHandle.stateOf(session).engines;
				return Object.hasOwn(entries, id) ? entries[id] : void 0;
			},
			recordConversation: (session, record) => {
				appendHostRecord(session, ENGINE_SESSION_RECORD, record);
			},
			recordDelivered: (session, record) => {
				appendHostRecord(session, DELIVERED_RECORD, record);
			}
		};
		return this.ctx.effect(() => {
			this.assertRegistrable(engine);
			const route = new EngineRoute(this.owner, engine, records, this.bridge, () => this.nativeAuxiliaryRoute(), this.policy);
			const routes = this.ctx.llm.registerAdapter(Object.keys(engine.routes), route.adapter);
			this.engines.set(engine.id, {
				engine,
				route,
				source
			});
			return async () => {
				if (this.engines.get(engine.id)?.route === route) this.engines.delete(engine.id);
				routes();
				await route.close();
			};
		}, "harness.registerEngine()");
	}
	registerAcpFactory(factory) {
		this.factories.add(factory);
		this.syncCustom();
		return () => {
			if (!this.factories.delete(factory)) return;
			for (const release of this.custom.values()) release();
			this.custom.clear();
			this.syncCustom();
		};
	}
	syncCustom() {
		const create = this.factories.values().next().value;
		if (!create) return;
		const configs = this.config.customEngines.get();
		for (const [id, release] of this.custom) {
			if (configs.some((row) => row.id === id)) continue;
			this.custom.delete(id);
			release();
		}
		for (const row of configs) {
			if (this.engines.has(row.id)) continue;
			try {
				this.custom.set(row.id, this.registerEngine(create({
					...row,
					args: [...row.args]
				})));
			} catch (error) {
				this.owner.logger.warn("harness: 自定义引擎注册失败 %o", error);
			}
		}
	}
	async providerEnv(id) {
		const selected = this.preference(id)?.switchName;
		if (!selected) return {};
		try {
			return await switchEnvironment(id, selected);
		} catch {
			throw stepFailure("HARNESS_ENGINE_AUTH_REQUIRED", "无法读取指定的 CC Switch 供应商，请重新选择或恢复跟随。");
		}
	}
	report(row) {
		this.metrics.push(row);
		if (this.metrics.length > 200) this.metrics.shift();
	}
	async prepareRecovery(agent, binding, turn, atSeq) {
		const target = this.preference(binding.engine)?.fallback;
		if (!target?.automatic || agent.session.header.origin === "subagent" || binding.provider === target.provider && binding.model === target.model) return;
		const ctx = this.owner;
		const sessions = ctx.get("sessionController");
		if (!sessions?.fork) return;
		const { provider, model } = target;
		await agent.whenIdle();
		if (!(await ctx.llm.listModels(provider)).some((entry) => entry.id === model)) return;
		await ctx.llm.resolveCallConfig({
			provider,
			model
		});
		if (this.lastTurn.get(agent) !== turn || ctx.agents.get(agent.id) !== agent) return;
		const { sessionId } = await sessions.fork({
			sessionId: agent.id,
			atSeq
		});
		const branch = ctx.agents.get(sessionId);
		if (!branch || this.bindingOf(branch.session)) return;
		branch.model.select({
			provider,
			model
		});
		if (this.lastTurn.get(agent) === turn) this.recoveries.set(agent, {
			sessionId,
			model
		});
	}
	async operate(method, payload, signal) {
		const ctx = this.owner;
		if (method === "check") {
			const rows = await Promise.all([...this.engines.values()].map(async ({ engine, route }) => {
				try {
					return await diagnose(engine, signal, await route.environment(route.route(engine.defaultModel.provider)));
				} catch {
					signal.throwIfAborted();
					return {
						name: engine.displayName,
						installed: "检测失败",
						auth: "请检查供应商设置",
						network: "未知",
						models: "未知"
					};
				}
			}));
			const native = ctx.llm.listProviders().filter((p) => !this.engineForProvider(p.id));
			const counts = await Promise.all(native.map(async (p) => (await ctx.llm.listModels(p.id).catch(() => [])).length));
			rows.unshift({
				name: NATIVE_ENGINE_NAME,
				installed: "已加载",
				auth: "由 DSH 管理",
				network: await network("https://api.deepseek.com", signal),
				models: "目录中有 " + counts.reduce((a, b) => a + b, 0) + " 个模型"
			});
			return rows;
		}
		const data = z.object({
			sessionId: z.string().min(1).max(512).optional(),
			id: z.string().min(1).max(256).optional(),
			value: z.string().trim().max(16e3).optional(),
			selection: z.object({
				provider: z.string().min(1).max(512),
				model: z.string().min(1).max(512),
				reasoningEffort: z.string().min(1).max(256).optional()
			}).optional()
		}).parse(typeof payload === "string" ? { sessionId: payload } : payload);
		if (method === "overview") {
			const tasks = ctx.agents.list().flatMap((agent) => {
				const state = this.processStatus(agent.id);
				const binding = this.bindingOf(agent.session);
				if (!binding || !state && agent.status !== "running") return [];
				return [{
					sessionId: agent.id,
					engine: state?.engine ?? this.engineName(binding.engine),
					busy: state?.busy ?? agent.status === "running",
					model: binding.model
				}];
			});
			const pref = this.preference(data.id ?? "");
			const active = data.sessionId && ctx.agents.get(brandString(data.sessionId));
			return {
				tasks,
				metrics: [...this.metrics].reverse(),
				isCustom: this.custom.has(data.id ?? ""),
				recovery: active ? this.recoveries.get(active) : void 0,
				selected: pref?.switchName ?? "",
				fallback: pref?.fallback,
				current: data.sessionId ? this.processStatus(data.sessionId) : null
			};
		}
		if (!data.sessionId) throw new Error("invalid");
		const agent = ctx.agents.get(brandString(data.sessionId));
		if (!agent) throw new Error("no-process");
		if (method === "lock") return await this.lockSelection(agent, data.selection);
		if (method === "probe" || method === "probe-receipt") {
			const label = z.string().trim().min(1).max(256);
			const target = z.object({
				provider: label,
				model: label
			}).parse(payload);
			if (!(await ctx.llm.listModels(target.provider)).some((row) => row.id === target.model)) throw new Error("invalid");
			const engine = this.engineForProvider(target.provider);
			const route = engine && this.engines.get(engine.id)?.route;
			const receipt = await probeModelReceipt(ctx, agent, target, signal, route && engine ? {
				engine,
				env: await route.environment(route.route(target.provider))
			} : void 0);
			return method === "probe" ? receipt.message : receipt;
		}
		if (method === "collaborate") return collaborate(ctx, agent, payload, signal, this.metrics);
		const binding = this.bindingOf(agent.session);
		const route = binding && this.engines.get(binding.engine)?.route;
		if (!route) {
			if (method === "stop" && agent.status === "running") {
				agent.cancel({ kind: "user" }, { keepInbox: true });
				return null;
			}
			throw new Error("no-process");
		}
		await route.control(agent, method, data.value ?? "");
		return null;
	}
	/** Query the live pool without loading a session or replaying its projections. */
	processStatus(sessionId) {
		for (const { route } of this.engines.values()) {
			const process = route.processStatus(sessionId);
			if (process !== null) return process;
		}
		return null;
	}
	preference(id) {
		return this.config.enginePreferences.get().find((row) => row.id === id);
	}
	engineForProvider(provider) {
		for (const { engine } of this.engines.values()) if (Object.hasOwn(engine.routes, provider)) return engine;
	}
	engineForPreset(preset) {
		for (const { engine } of this.engines.values()) if (engine.preset === preset) return engine;
	}
	/** Prefer the user's native selections, then the first non-engine provider as the last resort. */
	async nativeAuxiliaryRoute() {
		const candidates = [];
		const preferred = this.preference(NATIVE_ENGINE_ID)?.preferred;
		if (preferred !== void 0) candidates.push(preferred);
		if (this.config.nativeDefault !== void 0) candidates.push(this.config.nativeDefault);
		try {
			const defaults = this.ctx.get("agentDefaultModel");
			candidates.push(defaults?.currentSelection?.());
		} catch {}
		const native = this.ctx.llm.listProviders().filter((provider) => this.engineForProvider(provider.id) === void 0);
		for (const candidate of candidates) {
			if (typeof candidate?.provider !== "string" || typeof candidate?.model !== "string") continue;
			const provider = candidate.provider.trim();
			const model = candidate.model.trim();
			if (!native.some((row) => row.id === provider)) continue;
			try {
				if ((await this.ctx.llm.listModels(provider)).some((row) => row.id === model)) return {
					provider,
					model
				};
			} catch {}
		}
		for (const provider of native) try {
			const model = (await this.ctx.llm.listModels(provider.id))[0]?.id;
			if (typeof model === "string" && model !== "") return {
				provider: provider.id,
				model
			};
		} catch {}
	}
	engineName(id) {
		return this.engines.get(id)?.engine.displayName ?? (id === NATIVE_ENGINE_ID ? NATIVE_ENGINE_NAME : id);
	}
	assertRegistrable(engine) {
		const invalid = (reason) => {
			throw new HarnessEngineError(`harness engine "${engine.id}": ${reason}`, "HARNESS_ENGINE_INVALID");
		};
		if (engine.id.trim().length === 0 || engine.id === NATIVE_ENGINE_ID) invalid("the engine id must be non-empty and not \"deepseek-harness\"");
		if (this.engines.has(engine.id)) invalid("an engine with this id is already registered");
		if (this.engineForPreset(engine.preset) !== void 0) invalid(`preset "${engine.preset}" already belongs to another engine`);
		const routes = Object.entries(engine.routes);
		if (routes.length === 0) invalid("at least one route is required");
		for (const [provider, route] of routes) {
			if (this.engineForProvider(provider) !== void 0) invalid(`route "${provider}" already belongs to another engine`);
			if (route.models.length === 0) invalid(`route "${provider}" lists no model`);
			for (const model of route.models) {
				if (model.defaultEffort !== void 0 && !(model.efforts ?? []).includes(model.defaultEffort)) invalid(`model "${model.id}" names default effort "${model.defaultEffort}" outside its efforts`);
				for (const modality of model.inputModalities ?? []) if (modality !== "text" && modality !== "image") invalid(`model "${model.id}" declares unknown input modality "${modality}"`);
			}
		}
		const { provider, model } = engine.defaultModel;
		if (!Object.hasOwn(engine.routes, provider) || !engine.routes[provider]?.models.some((entry) => entry.id === model)) invalid(`default model ${provider}/${model} is not listed by the engine`);
		let current = engine;
		const visited = new Set([engine.id]);
		while (current?.auxiliaryRoute !== void 0) {
			const provider = current.auxiliaryRoute.provider;
			if (Object.hasOwn(engine.routes, provider)) invalid("the auxiliary route must not lead back to this engine");
			current = this.engineForProvider(provider);
			if (current !== void 0 && visited.has(current.id)) invalid("the auxiliary routes must not form a cycle");
			if (current !== void 0) visited.add(current.id);
		}
		for (const [label, value] of [["idleTimeoutMs", engine.idleTimeoutMs], ["approvalTimeoutMs", engine.approvalTimeoutMs]]) if (value !== void 0 && (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS)) invalid(`${label} must be a positive number no greater than ${MAX_TIMER_DELAY_MS}`);
	}
	/**
	* Engines the composer button offers. The native row has an empty provider when no native default is configured;
	* the button then picks a catalog model that belongs to no engine.
	*/
	roster() {
		const native = this.preference(NATIVE_ENGINE_ID)?.preferred ?? this.config.nativeDefault;
		const engines = [{
			id: NATIVE_ENGINE_ID,
			name: NATIVE_ENGINE_NAME,
			provider: native?.provider ?? "",
			model: native?.model ?? "",
			...native?.reasoningEffort === void 0 ? {} : { reasoningEffort: native.reasoningEffort }
		}];
		for (const { engine } of this.engines.values()) {
			const { provider, model } = engine.defaultModel;
			const listed = engine.routes[provider]?.models.find((entry) => entry.id === model);
			engines.push({
				id: engine.id,
				name: engine.displayName,
				provider,
				providers: Object.keys(engine.routes),
				model,
				...listed?.defaultEffort === void 0 ? {} : { reasoningEffort: listed.defaultEffort }
			});
		}
		return { engines };
	}
	/**
	* Bind at the first admitted model step and refuse a different route afterwards. A step that sends no
	* request needs no check. Throwing before `step/start` returns the claimed input to the inbox.
	*/
	async guardStep(payload, next) {
		const decision = await next();
		if (decision.kind === "reject" || payload.signal.aborted) return decision;
		if (decision.messages.length === 0 && (payload.step === 1 || payload.messages.length > 0)) return decision;
		const { agent, modelSelection } = payload;
		const binding = this.bindingOf(agent.session);
		if (binding !== null) this.assertCollaborationMatches(agent, binding);
		if (binding === null) {
			this.bind(agent, modelSelection);
			const current = agent.model.current();
			if (!current || !sameSelection(modelSelection, current)) agent.model.select(modelSelection);
			return decision;
		}
		if (!sameSelection(binding, modelSelection) && !this.isStaleEffortClear(binding, modelSelection)) throw stepFailure("HARNESS_MODEL_LOCKED", `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，无法改为 ${routeText(modelSelection)}。请带历史新建会话。`);
		return decision;
	}
	bind(agent, selection) {
		const preset = this.owner.get("agentPresets")?.presetForSession(agent.session) ?? null;
		const modelEngine = this.engineForProvider(selection.provider);
		const collaboration = this.collaborationSnapshot(agent);
		const binding = {
			engine: modelEngine?.id ?? NATIVE_ENGINE_ID,
			...preset === null ? {} : { preset },
			provider: selection.provider,
			model: selection.model,
			...selection.reasoningEffort === void 0 ? {} : { reasoningEffort: selection.reasoningEffort },
			...collaboration === void 0 ? {} : { collaboration }
		};
		appendHostRecord(agent.session, BOUND_RECORD, binding);
	}
	refusal(agent, selection) {
		const binding = this.bindingOf(agent.session);
		if (binding === null || sameSelection(binding, selection) || this.isStaleEffortClear(binding, selection)) return void 0;
		return { reason: `当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}。请带历史新建会话来切换。` };
	}
	/** A bound effort may be dropped once the live catalog no longer advertises it. */
	isStaleEffortClear(binding, selection) {
		if (binding.provider !== selection.provider || binding.model !== selection.model) return false;
		if (binding.reasoningEffort === void 0 || selection.reasoningEffort !== void 0) return false;
		const listed = this.engineForProvider(binding.provider)?.routes[binding.provider]?.models.find((model) => model.id === binding.model);
		return listed !== void 0 && !(listed.efforts ?? []).includes(binding.reasoningEffort);
	}
	/** Clear an Agent's effort after the live catalog stops advertising it. */
	async clearStaleEffortSelection(provider) {
		for (const agent of this.owner.agents.list()) {
			let current;
			try {
				current = agent.model.current();
			} catch {
				continue;
			}
			if (current === void 0 || current.provider !== provider || current.reasoningEffort === void 0) continue;
			try {
				if (await this.selectionAvailable(current)) continue;
				const latest = agent.model.current();
				if (latest === void 0 || latest.provider !== current.provider || latest.model !== current.model || latest.reasoningEffort !== current.reasoningEffort) continue;
				agent.model.select({
					provider: current.provider,
					model: current.model
				});
			} catch (error) {
				this.owner.logger.warn("harness: could not clear stale reasoning effort for %s/%s: %o", current.provider, current.model, error);
			}
		}
	}
	sessionDefaults() {
		const value = this.config.sessionDefaults?.get();
		return value?.selection === void 0 && value?.collaboration === void 0 ? void 0 : value;
	}
	async selectionAvailable(selection) {
		try {
			const info = await this.owner.llm.resolveModelInfo(selection.provider, selection.model);
			return selection.reasoningEffort === void 0 || info.reasoning?.efforts.some((effort) => String(effort.id) === selection.reasoningEffort) === true;
		} catch {
			return false;
		}
	}
	/** Validate a defaults document saved from the engine console. */
	async validateSessionDefaults(value) {
		return value.selection === void 0 || await this.selectionAvailable(value.selection);
	}
	isBlankRoot(agent) {
		const header = agent.session.header;
		if (header.origin !== void 0 || header.isSeeded === true || header.parentSession !== void 0) return false;
		const boundary = this.owner.agents.turnBoundaryOf(agent.session);
		return boundary.openTurnStartSeq === null && boundary.lastTurn === 0;
	}
	/** Apply configured defaults once to a newly created blank ordinary Session. */
	async applySessionDefaults(agent, source, signal) {
		const defaults = this.sessionDefaults();
		if (defaults === void 0 || source !== "startup") return;
		if (this.bindingOf(agent.session) !== null || !this.isBlankRoot(agent)) return;
		await this.applyDefaults(agent, defaults, signal);
	}
	async applyDefaults(agent, defaults, signal) {
		const teams = this.owner.get("agentTeams");
		if (defaults.selection !== void 0 && !await this.selectionAvailable(defaults.selection)) {
			this.owner.logger.warn("harness: new-session default %s/%s is unavailable; leaving this Session unchanged", defaults.selection.provider, defaults.selection.model);
			return;
		}
		if (teams !== void 0 && defaults.collaboration !== void 0) try {
			if ((typeof teams.isEnabled === "function" ? teams.isEnabled(agent) : false) !== defaults.collaboration) await teams.setEnabled(agent, defaults.collaboration, signal);
		} catch (error) {
			this.owner.logger.warn("harness: applying the new-session teamwork default failed: %o", error);
		}
		if (defaults.selection === void 0) return;
		const selection = {
			provider: defaults.selection.provider,
			model: defaults.selection.model,
			...defaults.selection.reasoningEffort === void 0 ? {} : { reasoningEffort: defaults.selection.reasoningEffort }
		};
		agent.model.select(selection);
	}
	/** Reject post-binding Team-mode changes even when the Host's Team pane stays clickable. */
	guardTeamChanges(ctx) {
		ctx.inject.call(ctx, ["agentTeams"], (scope) => {
			const raw = scope.get("agentTeams");
			if (raw === void 0 || typeof raw.setEnabled !== "function") return;
			const team = raw;
			const original = team.setEnabled;
			const descriptor = Object.getOwnPropertyDescriptor(team, "setEnabled");
			const guarded = async (agent, enabled, signal) => {
				const binding = this.bindingOf(agent.session);
				if (binding !== null) {
					const current = this.collaborationSnapshot(agent);
					const expected = binding.collaboration;
					if (expected === void 0 ? current === void 0 || current !== enabled : enabled !== expected || current === void 0 || current !== expected) throw new HarnessEngineError(`当前会话已锁定为 ${this.engineName(binding.engine)} · ${routeText(binding)}，无法切换协作模式。请新建会话。`, "HARNESS_CONFIG_LOCKED");
				}
				return await original.call(team, agent, enabled, signal);
			};
			team.setEnabled = guarded;
			scope.effect(() => () => {
				if (team.setEnabled !== guarded) return;
				if (descriptor !== void 0) Object.defineProperty(team, "setEnabled", descriptor);
				else Reflect.deleteProperty(team, "setEnabled");
			}, "harness team guard");
		});
	}
};
//#endregion
export { HarnessEngineError, HarnessService, HarnessService as default };

//# sourceMappingURL=index.js.map