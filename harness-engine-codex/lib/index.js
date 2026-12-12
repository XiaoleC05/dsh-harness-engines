import { readFileSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { randomUUID } from "node:crypto";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { JsonRpcLineTransport, JsonRpcResponseError } from "@deepseek-ai/dsh-sdk-protocol";
//#region lib/types/config-model.js
/**
* Codex model catalog read from a shared `config.toml`.
* Only the top-level `model` field, before the first table, is a catalog id.
* The reader never starts the CLI and does not return other fields.
* @module
*/
/**
* Read the top-level model from Codex config text.
* Lines inside `[tables]` are ignored, so provider credentials there are not catalog fields.
* @param text - `config.toml` text.
* @returns the model, or undefined when no top-level `model` is set.
*/
function codexModelFromConfig(text) {
	let id;
	let contextWindow;
	let effort;
	let catalogFile;
	for (const line of text.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) break;
		if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const key = trimmed.slice(0, eq).trim();
		const raw = trimmed.slice(eq + 1).trim();
		if (key === "model") id = scalar(raw);
		else if (key === "model_context_window") contextWindow = positiveInteger(scalar(raw));
		else if (key === "model_reasoning_effort") effort = scalar(raw);
		else if (key === "model_catalog_json") catalogFile = scalar(raw);
	}
	if (id === void 0) return void 0;
	return {
		id,
		...contextWindow === void 0 ? {} : { contextWindow },
		...effort === void 0 ? {} : { effort },
		...catalogFile === void 0 ? {} : { catalogFile }
	};
}
/**
* Read one model's advertised efforts from a CC Switch Codex catalog document.
* @param value - parsed catalog JSON.
* @param modelId - the top-level Codex model id.
* @returns that model's efforts, or undefined when the catalog has no matching row with a level.
*/
function codexCatalogModel(value, modelId) {
	if (typeof value !== "object" || value === null) return void 0;
	const models = Reflect.get(value, "models");
	if (!Array.isArray(models)) return void 0;
	const row = models.find((item) => {
		if (typeof item !== "object" || item === null) return false;
		return Reflect.get(item, "slug") === modelId || Reflect.get(item, "id") === modelId;
	});
	if (typeof row !== "object" || row === null) return void 0;
	const levels = Reflect.get(row, "supported_reasoning_levels");
	const efforts = [];
	if (Array.isArray(levels)) for (const level of levels) {
		if (typeof level !== "object" || level === null) continue;
		const effort = text(Reflect.get(level, "effort"));
		if (effort !== void 0 && !efforts.includes(effort)) efforts.push(effort);
	}
	if (efforts.length === 0) return void 0;
	const preferred = text(Reflect.get(row, "default_reasoning_level"));
	const contextWindow = widest$1(positiveNumber(Reflect.get(row, "context_window")), positiveNumber(Reflect.get(row, "max_context_window")));
	return {
		efforts,
		...preferred !== void 0 && efforts.includes(preferred) ? { defaultEffort: preferred } : {},
		...contextWindow === void 0 ? {} : { contextWindow }
	};
}
/**
* Read one model's advertised efforts from a CC Switch catalog file.
* @param file - absolute or relative path of the catalog JSON.
* @param modelId - the top-level Codex model id.
* @returns that model's efforts, or undefined when the file is missing, invalid, or has no matching row.
*/
function readCodexCatalogModel(file, modelId) {
	try {
		return codexCatalogModel(JSON.parse(readFileSync(file, "utf8")), modelId);
	} catch (error) {
		return;
	}
}
/**
* Read the top-level model from a Codex `config.toml` file.
* @param file - absolute or relative path of `config.toml`.
* @returns the model, or undefined when the file is missing, unreadable, or has no top-level model.
*/
function readCodexConfigFile(file) {
	try {
		const found = codexModelFromConfig(readFileSync(file, "utf8"));
		if (found?.catalogFile === void 0) return found;
		const catalogFile = isAbsolute(found.catalogFile) ? found.catalogFile : resolve(dirname(file), found.catalogFile);
		return {
			...found,
			catalogFile
		};
	} catch (error) {
		return;
	}
}
function scalar(raw) {
	if (raw.startsWith("'")) {
		const end = raw.indexOf("'", 1);
		if (end <= 1) return void 0;
		return raw.slice(1, end);
	}
	if (raw.startsWith("\"")) {
		let value = "";
		for (let i = 1; i < raw.length; i += 1) {
			const char = raw[i];
			if (char === "\\") {
				const next = raw[i + 1];
				if (next === void 0) return void 0;
				value += next;
				i += 1;
				continue;
			}
			if (char === "\"") return value.length === 0 ? void 0 : value;
			value += char;
		}
		return;
	}
	const bare = raw.split(/\s+/u)[0] ?? "";
	const cleaned = bare.startsWith("#") ? "" : bare;
	return cleaned.length === 0 ? void 0 : cleaned;
}
function positiveInteger(value) {
	if (value === void 0 || !/^[1-9]\d*$/u.test(value)) return void 0;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : void 0;
}
function positiveNumber(value) {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	return typeof value === "string" ? positiveInteger(value) : void 0;
}
function text(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length === 0 ? void 0 : trimmed;
}
function widest$1(...values) {
	let best;
	for (const value of values) if (value !== void 0 && (best === void 0 || value > best)) best = value;
	return best;
}
//#endregion
//#region lib/types/conversation.js
/**
* One Session's Codex conversation: a long-lived `codex app-server --stdio` process.
* Each model step is one `turn/start` on a thread created with `thread/start` or reopened with `thread/resume`.
* @module
*/
/** Failure raised by the Codex app-server process. */
var CodexEngineError = class extends HarnessError {
	/**
	* @param message - names the failed stage and the safe next step.
	* @param code - `HARNESS_*` failure code.
	* @param options - standard `cause` chaining.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "CodexEngineError";
	}
};
const THREAD_POLICY = {
	approvalPolicy: "on-request",
	approvalsReviewer: "user",
	sandbox: "workspace-write"
};
function detailOf(error) {
	const message = error instanceof Error ? error.message : String(error);
	return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
}
function objectOf(value, label) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new CodexEngineError(`Codex app-server returned invalid ${label}`, "HARNESS_ENGINE_START_FAILED");
	return value;
}
function textOf(value, label) {
	if (typeof value !== "string" || value.length === 0) throw new CodexEngineError(`Codex app-server returned invalid ${label}`, "HARNESS_ENGINE_START_FAILED");
	return value;
}
function authFailure(spec, error) {
	const detail = detailOf(error);
	if (!/unauthorized|sign in|login|auth/i.test(detail)) return void 0;
	return new CodexEngineError(`${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`, "HARNESS_ENGINE_AUTH_REQUIRED", { cause: error });
}
/**
* Open a Codex app-server conversation. A failure releases the process before rejecting.
* @param spec - engine process settings.
* @param request - Session, model, directory, environment, recorded thread, and cancellation.
* @returns the live conversation.
*/
async function openCodexConversation(spec, request) {
	request.signal.throwIfAborted();
	let child;
	try {
		child = spec.spawn({
			argv: [spec.command, ...spec.args],
			cwd: request.cwd,
			stdio: {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit"
			},
			graceMs: spec.disposeGraceMs,
			env: request.env
		});
	} catch (error) {
		throw new CodexEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
	}
	if (child.stdin === void 0 || child.stdout === void 0) throw new CodexEngineError(`${spec.displayName} started without protocol streams`, "HARNESS_ENGINE_START_FAILED");
	const session = new CodexSession(spec, child, child.stdin, child.stdout);
	try {
		return {
			externalSessionId: await session.opened(request),
			closed: session.closed,
			close: () => session.close(),
			turn: (turn) => session.turn(turn)
		};
	} catch (error) {
		try {
			await session.close();
		} catch (closeError) {
			spec.warn(`${spec.displayName} startup cleanup failed`, closeError);
		}
		throw error;
	}
}
/** JSON-RPC session for one Codex app-server process. */
var CodexSession = class {
	spec;
	child;
	closed;
	transport;
	threadId;
	active;
	outcome;
	disposal;
	constructor(spec, child, stdin, stdout) {
		this.spec = spec;
		this.child = child;
		this.transport = new JsonRpcLineTransport(stdout, stdin);
		this.transport.onRequest((method, params) => this.onRequest(method, params));
		this.transport.onNotification((method, params) => {
			try {
				this.onNotification(method, params);
			} catch (error) {
				this.active?.done.resolve({
					kind: "failed",
					code: "HARNESS_ENGINE_TURN_FAILED",
					message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`
				});
			}
		});
		this.transport.start();
		const exited = child.done.then((value) => {
			this.outcome = value;
		}, (error) => {
			this.spec.warn(`${spec.displayName} process failed`, error);
		});
		this.closed = exited.then(() => void 0);
		stdin.on("error", (error) => {
			this.spec.warn(`${spec.displayName} stdin failed`, error);
		});
	}
	/**
	* Handshake, then start or resume the thread.
	* @param request - opening request.
	* @returns the Codex thread id.
	*/
	async opened(request) {
		const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]);
		try {
			await this.transport.request("initialize", {
				clientInfo: {
					name: "deepseek-harness",
					title: "DeepSeek Harness",
					version: "0.2.3"
				},
				capabilities: { experimentalApi: false }
			}, bound);
			this.transport.notify("initialized", {});
			const params = {
				cwd: request.cwd,
				model: request.model,
				...THREAD_POLICY
			};
			const thread = objectOf(objectOf(request.resume === void 0 ? await this.transport.request("thread/start", {
				...params,
				ephemeral: false
			}, bound) : await this.transport.request("thread/resume", {
				threadId: request.resume.externalSessionId,
				excludeTurns: true,
				...params
			}, bound), "thread response").thread, "thread");
			this.threadId = textOf(thread.id, "thread id");
			return this.threadId;
		} catch (error) {
			request.signal.throwIfAborted();
			const auth = authFailure(this.spec, error);
			if (auth !== void 0) throw auth;
			if (request.resume !== void 0) throw new CodexEngineError(`${this.spec.displayName} could not resume this session's conversation: ${detailOf(error)}. Start a new session.`, "HARNESS_ENGINE_SESSION_LOST", { cause: error });
			throw new CodexEngineError(`${this.spec.displayName} did not become ready: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
		}
	}
	/**
	* Run one turn on the open thread.
	* @param request - input, cancellation, and reporting callbacks.
	* @returns the turn's terminal outcome.
	*/
	async turn(request) {
		const threadId = this.threadId;
		if (this.disposal !== void 0 || threadId === void 0) return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} is not running.`
		};
		const done = Promise.withResolvers();
		const active = {
			request,
			done,
			turnId: void 0,
			sawText: false
		};
		this.active = active;
		const onAbort = () => {
			const turnId = active.turnId;
			if (turnId === void 0) return;
			this.transport.request("turn/interrupt", {
				threadId,
				turnId
			}).catch((error) => {
				this.spec.warn(`${this.spec.displayName} interrupt failed`, error);
			});
		};
		request.signal.addEventListener("abort", onAbort, { once: true });
		if (request.signal.aborted) onAbort();
		try {
			request.delivered();
			active.turnId = textOf(objectOf(objectOf(await this.transport.request("turn/start", {
				threadId,
				input: request.text.map((text) => ({
					type: "text",
					text,
					text_elements: []
				})),
				...request.reasoningEffort === void 0 ? {} : { effort: request.reasoningEffort }
			}, request.signal), "turn/start response").turn, "turn").id, "turn id");
			let timer;
			const cancelTimer = new Promise((resolve) => {
				if (request.signal.aborted) {
					timer = setTimeout(() => {
						resolve({ kind: "cancelled" });
					}, this.spec.cancelGraceMs);
					return;
				}
				request.signal.addEventListener("abort", () => {
					timer = setTimeout(() => {
						resolve({ kind: "cancelled" });
					}, this.spec.cancelGraceMs);
				}, { once: true });
			});
			return await Promise.race([
				done.promise,
				this.closed.then(() => this.closedOutcome(request)),
				cancelTimer
			]).finally(() => {
				if (timer !== void 0) clearTimeout(timer);
			});
		} catch (error) {
			if (request.signal.aborted) return { kind: "cancelled" };
			const auth = authFailure(this.spec, error);
			if (auth !== void 0) return {
				kind: "failed",
				code: auth.code,
				message: auth.message
			};
			return {
				kind: "failed",
				code: "HARNESS_ENGINE_TURN_FAILED",
				message: `${this.spec.displayName} failed the turn: ${detailOf(error)}`
			};
		} finally {
			this.active = void 0;
			request.signal.removeEventListener("abort", onAbort);
		}
	}
	/**
	* Stop the process. Idempotent.
	* @returns after the process range is released.
	*/
	close() {
		return this.disposal ??= (async () => {
			this.transport.close();
			this.child.stdin?.end();
			let quiescent = false;
			try {
				quiescent = await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs));
			} catch (error) {
				this.spec.warn(`${this.spec.displayName} exit observation failed`, error);
			}
			if (!quiescent) {
				this.child.terminate();
				await this.child.waitForExit();
			}
		})();
	}
	closedOutcome(request) {
		if (request.signal.aborted) return { kind: "cancelled" };
		const outcome = this.outcome;
		const how = outcome === void 0 ? "ended its protocol stream" : outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`;
		return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} ${how} during the turn.`
		};
	}
	async onRequest(method, params) {
		if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
			const turn = this.active;
			const command = typeof params.command === "string" ? params.command : method;
			return { decision: (turn === void 0 ? "deny" : await turn.request.decide({
				toolName: method,
				title: command
			})) === "allow" ? "accept" : "decline" };
		}
		if (method === "item/permissions/requestApproval") return {
			permissions: {},
			scope: "turn"
		};
		if (method === "item/tool/requestUserInput") return { answers: {} };
		if (method === "mcpServer/elicitation/request") return {
			action: "decline",
			content: null,
			_meta: null
		};
		throw new JsonRpcResponseError(-32601, `${this.spec.displayName} does not handle ${method}`);
	}
	onNotification(method, params) {
		const turn = this.active;
		if (turn === void 0 || params.threadId !== this.threadId) return;
		if (turn.turnId !== void 0 && params.turnId !== void 0 && params.turnId !== turn.turnId) return;
		if (method === "item/agentMessage/delta") {
			const text = typeof params.delta === "string" ? params.delta : void 0;
			if (text !== void 0 && text.length > 0) {
				turn.sawText = true;
				turn.request.emit({
					kind: "text",
					text
				});
			}
			return;
		}
		if (method === "item/completed") {
			const item = objectOf(params.item, "item");
			this.onItem(turn, item);
			return;
		}
		if (method !== "turn/completed") return;
		const completed = objectOf(params.turn, "turn");
		const status = completed.status;
		if (turn.request.signal.aborted || status === "interrupted") {
			turn.done.resolve({ kind: "cancelled" });
			return;
		}
		if (status === "completed") {
			turn.done.resolve({ kind: "completed" });
			return;
		}
		const detail = detailOf(completed.error ?? status);
		if (/context window/i.test(detail)) {
			turn.done.resolve({ kind: "max-tokens" });
			return;
		}
		turn.done.resolve({
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} failed the turn: ${detail}`
		});
	}
	onItem(turn, item) {
		if (item.type === "agentMessage") {
			if (item.phase === "commentary" || turn.sawText) return;
			if (typeof item.text === "string" && item.text.length > 0) turn.request.emit({
				kind: "text",
				text: item.text
			});
			return;
		}
		if (item.type !== "commandExecution" && item.type !== "fileChange") return;
		const callId = typeof item.id === "string" ? item.id : randomUUID();
		const title = typeof item.command === "string" ? item.command : item.type === "fileChange" ? "file change" : "command";
		const status = item.status === "failed" || item.status === "declined" ? "failed" : "completed";
		turn.request.emit({
			kind: "tool",
			callId,
			title,
			toolKind: item.type === "fileChange" ? "edit" : "execute",
			status
		});
	}
};
//#endregion
//#region lib/types/index.js
/**
* Codex engine for the harness. Each Session bound to this engine keeps one `codex app-server --stdio`
* process. Model steps are `turn/start` requests on a thread, resumed with `thread/resume` after the
* process is released.
* @module dsh-harness-engine-codex
*/
const name = "harness-engine-codex";
const inject = ["harness", "subprocess"];
const APP_SERVER_ARGS = ["app-server", "--stdio"];
const permissionMode = z.union([
	"allow",
	"ask",
	"reject"
]);
const Model = z.object({
	id: z.string().min(1).required().description("Model id passed to the Codex thread."),
	name: z.string().min(1).description("Name shown in model selectors; omission shows the id."),
	default: z.boolean().default(false).description("Whether a blank session that switches to this engine records this model."),
	contextWindow: z.natural().min(1).description("Combined request and response context in tokens."),
	efforts: z.array(z.string().min(1)).default([]).description("Selectable reasoning efforts passed as turn effort."),
	defaultEffort: z.string().min(1).description("Effort used when a session selects none.")
});
const Route = z.object({
	displayName: z.string().min(1).required().description("Provider group name in model selectors."),
	env: z.dict(z.string()).default({}).description("Literal environment entries for the Codex process."),
	credentialEnv: z.dict(z.string()).default({}).description("Environment entries resolved from credential references, keyed by variable name."),
	models: z.array(Model).required().description("Models of the route.")
});
const Config = z.object({
	engine: z.string().min(1).required().description("Engine identity recorded in session bindings."),
	displayName: z.string().min(1).required().description("Display name in lock and failure messages."),
	preset: z.string().min(1).required().description("Agent preset whose sessions this engine serves."),
	command: z.string().min(1).required().description("Codex executable."),
	configFile: z.string().min(1).description("Codex config.toml. The catalog model is its top-level model field; route models are the fallback."),
	args: z.array(z.string()).default(APP_SERVER_ARGS).description("Arguments of the executable. Omission starts app-server --stdio."),
	routes: z.dict(Route).required().description("Provider routes of the engine, keyed by route name."),
	auxiliaryRoute: z.union([z.object({
		provider: z.string().min(1).required(),
		model: z.string().min(1).required()
	}), z.const(void 0)]).description("Route answering auxiliary requests such as session titles."),
	permission: z.object({
		presets: z.dict(permissionMode).default({
			"workspace-write": "ask",
			"danger-full-access": "allow"
		}),
		fallback: permissionMode.default("reject")
	}).default({}).description("Answers to permission requests by the session's permission preset."),
	idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 6e4).description("Idle time after which a session's Codex process is released."),
	approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description("Time after which an unanswered permission request is denied."),
	startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e4).description("Bound for startup."),
	cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(1e4).description("Wait for a cancelled turn before the process is released."),
	disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e3).description("Grace after stdin EOF before termination."),
	disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3e3).description("Grace between termination tiers.")
});
function listedModels(models) {
	return models.map((model) => ({
		id: model.id,
		name: model.name ?? model.id,
		...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
		...model.efforts === void 0 || model.efforts.length === 0 ? {} : { efforts: model.efforts },
		...model.defaultEffort === void 0 ? {} : { defaultEffort: model.defaultEffort }
	}));
}
function policyModel(models) {
	return models.find((model) => model.default === true) ?? models[0];
}
function included(efforts, preferred) {
	return preferred !== void 0 && efforts.includes(preferred) ? preferred : void 0;
}
function widest(...values) {
	let best;
	for (const value of values) if (value !== void 0 && (best === void 0 || value > best)) best = value;
	return best;
}
function fromConfig(found, fallback) {
	const known = fallback.find((model) => model.id === found.id);
	const policy = policyModel(fallback);
	const catalog = found.catalogFile === void 0 ? void 0 : readCodexCatalogModel(found.catalogFile, found.id);
	const efforts = [...catalog?.efforts ?? known?.efforts ?? policy?.efforts ?? []];
	const defaultEffort = included(efforts, found.effort) ?? included(efforts, catalog?.defaultEffort) ?? included(efforts, known?.defaultEffort ?? policy?.defaultEffort);
	const contextWindow = widest(found.contextWindow, known?.contextWindow, policy?.contextWindow, catalog?.contextWindow);
	return [{
		id: found.id,
		name: known?.name ?? found.id,
		default: true,
		...contextWindow === void 0 ? {} : { contextWindow },
		...efforts.length === 0 ? {} : { efforts },
		...defaultEffort === void 0 ? {} : { defaultEffort }
	}];
}
function harnessRoutes(routes, read) {
	return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
		displayName: route.displayName,
		env: route.env ?? {},
		credentialEnv: route.credentialEnv ?? {},
		get models() {
			return listedModels(read(route));
		}
	}]));
}
function selectionOf(engine, routes, read) {
	for (const [provider, route] of Object.entries(routes)) {
		const marked = read(route).find((model) => model.default === true);
		if (marked !== void 0) return {
			provider,
			model: marked.id
		};
	}
	for (const [provider, route] of Object.entries(routes)) {
		const first = read(route)[0];
		if (first !== void 0) return {
			provider,
			model: first.id
		};
	}
	throw new Error(`harness-engine-codex "${engine}": routes must list at least one model`);
}
/**
* Register the configured Codex engine on `ctx.harness` for this plugin's lifetime.
* Catalog rows are read from `configFile` when it is set. The Codex process starts only when a Session opens a turn.
* @param ctx - plugin context providing the harness and subprocess services.
* @param config - validated engine settings.
*/
function apply(ctx, config) {
	const resolved = config;
	const permission = resolved.permission;
	const configFile = resolved.configFile === void 0 ? void 0 : isAbsolute(resolved.configFile) ? resolved.configFile : resolve(resolved.configFile);
	let reportedFallback = false;
	const read = (route) => {
		if (configFile === void 0) return route.models;
		const derived = readCodexConfigFile(configFile);
		if (derived === void 0) {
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
		spawn: (request) => ctx.subprocess.spawn(request),
		warn: (message, error) => {
			ctx.logger.warn(`harness-engine-codex "${resolved.engine}": ${message}: %o`, error);
		}
	};
	ctx.harness.registerEngine({
		id: resolved.engine,
		displayName: resolved.displayName,
		preset: resolved.preset,
		routes,
		get defaultModel() {
			return selectionOf(resolved.engine, resolved.routes, read);
		},
		...resolved.auxiliaryRoute === void 0 ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
		permission: {
			presets: permission.presets,
			fallback: permission.fallback
		},
		idleTimeoutMs: resolved.idleTimeoutMs,
		...resolved.approvalTimeoutMs === void 0 ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
		open: (request) => openCodexConversation(spec, request)
	});
	if (configFile !== void 0) watchConfig(ctx, resolved.engine, configFile, routes);
}
/** Reload the composer catalog when CC Switch rewrites the shared Codex config. */
function watchConfig(ctx, engine, file, routes) {
	const base = basename(file);
	let previous = catalogKey(routes);
	let timer;
	let watcher;
	const relevant = (filename) => {
		if (filename == null) return true;
		const name = basename(filename.toString());
		if (name === base) return true;
		const catalog = readCodexConfigFile(file)?.catalogFile;
		return catalog !== void 0 && basename(catalog) === name && dirname(catalog) === dirname(file);
	};
	try {
		watcher = watch(dirname(file), { persistent: false }, (_event, filename) => {
			if (!relevant(filename)) return;
			if (timer !== void 0) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = void 0;
				const next = catalogKey(routes);
				if (next === previous) return;
				previous = next;
				for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
			}, 200);
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : "watch failed";
		ctx.logger.warn(`harness-engine-codex "${engine}": not watching ${file}: ${detail}`);
		return;
	}
	ctx.effect(() => () => {
		if (timer !== void 0) clearTimeout(timer);
		watcher.close();
	}, `harness-engine-codex "${engine}": config watch`);
}
function catalogKey(routes) {
	return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map((model) => `${model.id}\t${model.name}\t${model.contextWindow ?? ""}\t${model.defaultEffort ?? ""}\t${(model.efforts ?? []).join(",")}`).join("\n")}`).join("\n");
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map