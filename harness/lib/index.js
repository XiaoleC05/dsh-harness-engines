import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { LlmAdapter, LlmError, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import { renderPrompt } from "@deepseek-ai/dsh-system-prompt";
import { z as z$1 } from "zod";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server } from "@modelcontextprotocol/server";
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
//#region lib/types/context-window.js
/** Preserve exact capacities in the selector badge, including non-round context limits. */
function formatContextWindow(tokens) {
	if (tokens >= 1e6 && tokens % 1e6 === 0) return `${tokens / 1e6}M`;
	if (tokens >= 1e3 && tokens % 1e3 === 0) return `${tokens / 1e3}K`;
	return `${tokens} tokens`;
}
//#endregion
//#region lib/types/engine.js
/**
* The model route of one registered engine: an LLM adapter whose every conversation step runs one turn of the
* Session's external engine conversation, plus the per-Session conversation pool behind it.
* @module
*/
/** A repeated engine request would resend input the engine may already have acted on, so engine routes never retry. */
const NO_RETRY = resolveRetryPolicy({
	mode: "normal",
	maxRetries: 0
}, "harness engine route retryPolicy");
/**
* Trailing note of the rendered Session prompt: an engine runs its own toolset, so the note names
* either the mounted plugin tools or the ones this engine cannot reach.
* @param displayName - engine name shown in the Session header.
* @param mcpMounted - whether the Host mounted its plugin tools as an MCP server for this conversation.
* @returns the adapter note.
*/
function engineNotice(displayName, mcpMounted) {
	const tools = mcpMounted ? "DeepSeek Harness plugin tools are mounted as the MCP server `dsh` (some clients prefix their names, such as `mcp__dsh__memory_search`): memory, confluence, skill, web, github_workflow and todo_write run inside this very Session, so call them like any other tool." : "DeepSeek Harness plugin tools such as github_workflow, memory_*, confluence_*, subagent, todo_write, ask_user_question, and schedule_* are not mounted in this engine: when a step needs one, say so and continue instead of pretending to call it.";
	return [
		"## Execution environment",
		"",
		`This Session runs on the ${displayName} engine. The rules, stages, and acceptance standards above still govern your work and take precedence over your harness defaults.`,
		tools
	].join("\n");
}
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
/**
* Assemble engine events into the block protocol: consecutive text or reasoning fragments share one block, and each
* engine tool call contributes a start line and a result line to a reasoning block.
*/
var TurnWriter = class {
	push;
	index = -1;
	open;
	blocks = 0;
	usage;
	/** Title and category of each call seen so far; later states may omit either. */
	tools = /* @__PURE__ */ new Map();
	constructor(push) {
		this.push = push;
	}
	write(event) {
		switch (event.kind) {
			case "text":
				this.append("text", event.text);
				return;
			case "reasoning":
				this.append("reasoning", event.text);
				return;
			case "tool": {
				const known = this.tools.get(event.callId);
				const title = event.title.length > 0 ? event.title : known?.title ?? event.callId;
				const kind = event.toolKind ?? known?.kind;
				const label = kind === void 0 ? title : `[${kind}] ${title}`;
				if (event.status === "completed" || event.status === "failed") this.line(`${event.status === "completed" ? "✓" : "✗"} ${label}`);
				else if (known === void 0) this.line(`▶ ${label}`);
				this.tools.set(event.callId, {
					title,
					kind
				});
				return;
			}
			case "usage":
				this.usage = event.usage;
				return;
			default: throw new Error(`harness: unknown engine event ${JSON.stringify(event)}`);
		}
	}
	finish(outcome, engineName) {
		this.closeBlock();
		if (this.usage !== void 0) this.push({
			type: "usage",
			usage: this.usage
		});
		switch (outcome.kind) {
			case "completed":
				this.push(this.blocks === 0 ? {
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: `${engineName} ended the turn without output`,
							code: "EMPTY_RESPONSE"
						}
					}
				} : {
					type: "finish",
					reason: { kind: "stop" }
				});
				return;
			case "max-tokens":
				this.push({
					type: "finish",
					reason: { kind: "max-tokens" }
				});
				return;
			case "cancelled":
				this.push({
					type: "finish",
					reason: {
						kind: "aborted",
						failure: {
							message: `${engineName} turn cancelled`,
							code: "ABORTED"
						}
					}
				});
				return;
			case "failed":
				this.push({
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: outcome.message,
							code: outcome.code
						}
					}
				});
				return;
			default: throw new Error(`harness: unknown engine turn outcome ${JSON.stringify(outcome)}`);
		}
	}
	line(text) {
		const open = this.open;
		const separator = open?.type === "reasoning" && open.text.length > 0 && !open.text.endsWith("\n") ? "\n" : "";
		this.append("reasoning", `${separator}${text}\n`);
	}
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
	closeBlock() {
		const open = this.open;
		if (open === void 0) return;
		this.open = void 0;
		this.blocks += 1;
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
/** Modalities a route's model advertises; an undeclared model accepts text only. */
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
	/** The adapter registered on `ctx.llm` for every route of the engine. */
	adapter;
	entries = /* @__PURE__ */ new Map();
	pending = /* @__PURE__ */ new Map();
	active = /* @__PURE__ */ new Map();
	closing = false;
	/**
	* @param ctx - harness service context providing Agents, LLM, credentials, and the optional policy services.
	* @param engine - validated engine registration.
	* @param records - binding and conversation records owned by the harness service.
	* @param bridge - loopback MCP endpoint handed to each conversation, when the Host offers one.
	*/
	constructor(ctx, engine, records, bridge = void 0) {
		this.ctx = ctx;
		this.engine = engine;
		this.records = records;
		this.bridge = bridge;
		this.adapter = new EngineRouteAdapter(this);
	}
	/** Observe only the live engine for this Session. This never opens or wakes a conversation. */
	processStatus(sessionId) {
		const entry = this.entries.get(brandString(sessionId));
		if (entry === void 0) return null;
		const { childCount, subagents, contextWindow, contextUsed } = entry.conversation;
		return {
			engine: this.engine.displayName,
			busy: this.active.has(entry.agent),
			children: childCount ?? 0,
			...subagents === void 0 ? {} : { subagents: subagents.map(({ id, name, status }) => ({
				id,
				status,
				...name ? { name } : {}
			})) },
			...contextUsed === void 0 ? {} : { contextUsed },
			...contextWindow === void 0 ? {} : { contextWindow }
		};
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
		if (options.purpose !== void 0) {
			yield* this.auxiliary(options);
			return;
		}
		const name = this.engine.displayName;
		const agent = options.sessionId === void 0 ? void 0 : this.ctx.agents.get(options.sessionId);
		if (agent === void 0) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${name} answers the conversation steps of a live Session only.`);
		const queue = new ChunkQueue();
		const controller = new AbortController();
		const signal = options.signal === void 0 ? controller.signal : AbortSignal.any([options.signal, controller.signal]);
		const work = (this.pending.get(agent.id) ?? Promise.resolve()).then(async () => {
			signal.throwIfAborted();
			if (this.closing || this.ctx.agents.get(agent.id) !== agent) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${name} is no longer available for this session.`);
			this.active.set(agent, controller);
			try {
				await this.runTurn(agent, options, queue, signal);
			} finally {
				this.active.delete(agent);
			}
		}).then(() => queue.close(), (error) => queue.fail(error));
		this.pending.set(agent.id, work);
		work.then(() => {
			if (this.pending.get(agent.id) === work) this.pending.delete(agent.id);
		});
		const onAbort = () => {
			if (this.active.get(agent) !== controller) queue.fail(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		try {
			yield* queue.drain();
		} finally {
			signal.removeEventListener("abort", onAbort);
			queue.close();
			if (this.active.get(agent) === controller || this.pending.get(agent.id) === work) controller.abort();
		}
	}
	async runTurn(agent, options, queue, signal) {
		const name = this.engine.displayName;
		const binding = this.records.bindingOf(agent.session);
		if (binding !== null && (binding.engine !== this.engine.id || binding.provider !== options.provider || binding.model !== options.model || binding.reasoningEffort !== void 0 && binding.reasoningEffort !== options.reasoningEffort)) throw stepFailure("HARNESS_MODEL_LOCKED", `This session is bound to ${binding.provider}/${binding.model}; start a new session to use ${name}.`);
		const previous = this.records.conversationOf(agent.session, this.engine.id);
		if (previous?.inherited === true) throw stepFailure("HARNESS_ENGINE_FORK_UNSUPPORTED", `A forked session cannot continue the ${name} conversation of its source; start a new session.`);
		const input = await this.newInput(options.messages, previous?.deliveredThrough ?? null, options, signal);
		if (input === void 0) throw stepFailure("HARNESS_ENGINE_NO_INPUT", `${name} already received every message of this session; send a new message to continue.`);
		signal.throwIfAborted();
		const entry = await this.conversationFor(agent, options, previous, signal);
		try {
			signal.throwIfAborted();
			const conversation = entry.conversation;
			const writer = new TurnWriter((chunk) => {
				queue.push(chunk);
			});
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
					writer.write(event);
				},
				decide: (request) => this.decide(agent, request, signal)
			});
			writer.finish(outcome, name);
		} finally {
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
		await entry.conversation.close();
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
	* @param mcpMounted - whether this conversation also mounts the Host's plugin tools.
	* @returns the rendered prompt with the adapter note, or undefined when the host assembles none.
	*/
	async instructionsOf(agent, mcpMounted) {
		const systemPrompt = this.ctx.get("systemPrompt");
		if (systemPrompt === void 0) return void 0;
		try {
			const text = renderPrompt(await systemPrompt.assemble({
				agent,
				session: agent.session
			})).trim();
			return text.length === 0 ? void 0 : `${text}\n\n${engineNotice(this.engine.displayName, mcpMounted)}`;
		} catch (error) {
			this.ctx.logger.warn(`harness ${this.engine.id}: system prompt assembly failed: %o`, error);
			return;
		}
	}
	async conversationFor(agent, options, previous, signal) {
		if (this.closing) throw stepFailure("HARNESS_ENGINE_UNAVAILABLE", `${this.engine.displayName} is unloading.`);
		const existing = this.entries.get(agent.id);
		if (existing !== void 0 && existing.agent === agent) {
			if (existing.idle !== void 0) clearTimeout(existing.idle);
			existing.idle = void 0;
			return existing;
		}
		if (existing !== void 0) await this.drop(existing);
		const route = this.route(options.provider);
		const cwd = previous?.cwd ?? this.directoryOf(agent);
		const env = await this.environment(route);
		const endpoint = await this.bridge?.endpointFor(agent);
		const instructions = await this.instructionsOf(agent, endpoint !== void 0);
		signal.throwIfAborted();
		const conversation = await this.engine.open({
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
			...previous === void 0 ? {} : { resume: { externalSessionId: previous.externalSessionId } },
			signal
		});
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
		const entry = {
			agent,
			conversation,
			cwd,
			idle: void 0
		};
		this.entries.set(agent.id, entry);
		conversation.closed.then(() => {
			if (this.entries.get(agent.id) !== entry) return;
			this.entries.delete(agent.id);
			if (entry.idle !== void 0) clearTimeout(entry.idle);
		});
		return entry;
	}
	/** Record an engine conversation id once the process has reported one. */
	rememberConversation(agent, externalSessionId, cwd) {
		if (externalSessionId.length === 0) return;
		if (this.records.conversationOf(agent.session, this.engine.id)?.externalSessionId === externalSessionId) return;
		this.records.recordConversation(agent.session, {
			engine: this.engine.id,
			externalSessionId,
			cwd
		});
	}
	directoryOf(agent) {
		const directory = this.ctx.get("workingDirectory")?.get(agent.session) ?? agent.session.header.cwd;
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
		return env;
	}
	async newInput(messages, deliveredThrough, options, signal) {
		let start = deliveredThrough === null ? -1 : messages.findIndex((message) => message.id === deliveredThrough);
		if (start === -1) start = messages.findLastIndex((message) => message.role === "assistant");
		const content = [];
		let through;
		for (const message of messages.slice(start + 1)) {
			if (message.role !== "user" || message.source === void 0) continue;
			if ("form" in message.source && message.source.form !== void 0) continue;
			const before = content.length;
			await this.collect(message.content, options, signal, content);
			if (content.length === before) continue;
			through = message.id;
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
	async decide(agent, request, signal) {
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
	auxiliary(options) {
		const route = this.engine.auxiliaryRoute;
		if (route === void 0) throw stepFailure("HARNESS_AUXILIARY_UNAVAILABLE", `${this.engine.displayName} does not answer "${String(options.purpose)}" requests; configure its auxiliaryRoute.`);
		const request = {
			...options,
			provider: route.provider,
			model: route.model
		};
		delete request.reasoningEffort;
		return this.ctx.llm.stream(request);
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
//#region lib/types/switch.js
/** Optional CC Switch integration. No provider configuration or credentials cross this boundary. */
const applications = new Map([
	["codex", ["codex", "currentProviderCodex"]],
	["claude", ["claude-code", "currentProviderClaude"]],
	["agy", ["antigravity", "currentProviderAgy"]],
	["grokbuild", ["grok-build", "currentProviderGrokbuild"]]
]);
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
			const rows = db.prepare("SELECT app_type, id, name, is_current FROM providers ORDER BY name").all();
			const result = [];
			for (const [app, [engine, field]] of applications) {
				const candidates = rows.filter((row) => row.app_type === app && typeof row.name === "string");
				const selected = settings && typeof settings === "object" ? Reflect.get(settings, field) : void 0;
				const active = candidates.find((row) => row.id === selected) ?? candidates.find((row) => row.is_current === 1);
				for (const row of candidates) result.push({
					engine,
					name: String(row.name),
					current: row === active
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
//#endregion
//#region lib/types/engine-settings.js
const label = z.string().min(1).max(256).required();
const preferenceSchema = z.array(z.object({
	id: label,
	preferred: z.union([z.object({
		provider: label,
		model: label
	}), z.const(void 0)]),
	idleTimeoutMs: z.natural().min(1).max(MAX_TIMER_DELAY_MS),
	models: z.array(z.object({
		provider: label,
		id: label,
		name: label,
		contextWindow: z.natural().min(1).max(Number.MAX_SAFE_INTEGER),
		efforts: z.array(label).default([]),
		defaultEffort: z.string().min(1),
		inputModalities: z.array(z.union(["text", "image"])).default(["text"])
	})).default([])
})).default([]).volatile();
const name = z$1.string().trim().min(1).max(256).regex(/^[^\x00-\x1f]+$/u);
const request = z$1.object({
	revision: z$1.number().int().nonnegative(),
	preferences: z$1.object({
		id: name,
		preferred: z$1.object({
			provider: name,
			model: name
		}).strict().exactOptional(),
		idleTimeoutMs: z$1.number().int().positive().max(MAX_TIMER_DELAY_MS).exactOptional(),
		models: z$1.array(z$1.object({
			provider: name,
			id: name,
			name,
			contextWindow: z$1.number().int().positive().exactOptional(),
			efforts: z$1.array(name).max(32).exactOptional(),
			defaultEffort: name.exactOptional(),
			inputModalities: z$1.array(z$1.enum(["text", "image"])).max(2).exactOptional()
		}).strict()).max(512)
	}).strict()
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
				if (method === "save") {
					const parsed = request.safeParse(payload);
					if (!parsed.success) return fail("invalid");
					const { preferences, revision: expected } = parsed.data;
					if (!forms?.writable) return fail("readonly");
					if (revision() !== expected) return fail("conflict");
					if (!await source.validate(preferences)) return fail("invalid");
					const rows = source.preferences().filter((row) => row.id !== preferences.id);
					if (preferences.models.length || preferences.preferred || preferences.idleTimeoutMs) rows.push(preferences);
					signal.throwIfAborted();
					await forms.update(ns, { enginePreferences: rows }, expected);
				} else if (method !== "load") return fail("unknown");
				return {
					ok: true,
					value: {
						...source.read(),
						revision: revision(),
						providers: await readSwitch(),
						canOpenSwitch: !!switchLauncher()
					}
				};
			} catch (error) {
				if (signal.aborted) throw error;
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
const bindingSchema = z$1.object({
	engine: z$1.string().min(1),
	preset: z$1.string().min(1).exactOptional(),
	provider: z$1.string().min(1),
	model: z$1.string().min(1),
	reasoningEffort: z$1.string().min(1).exactOptional()
}).strict();
const engineSessionRecordSchema = z$1.object({
	engine: z$1.string().min(1),
	externalSessionId: z$1.string().min(1),
	cwd: z$1.string().min(1)
}).strict();
const deliveredRecordSchema = z$1.object({
	engine: z$1.string().min(1),
	externalSessionId: z$1.string().min(1),
	throughMessageId: z$1.string().min(1)
}).strict();
const lockSchema = z$1.object({ selection: z$1.object({
	provider: z$1.string().min(1),
	model: z$1.string().min(1),
	reasoningEffort: z$1.string().min(1).exactOptional()
}).strict() }).strict();
/**
* Fold the first valid `plugin:harness/bound` record. A binding is written once per Session, and a
* fork inherits its source's binding with the copied prefix. The client view is the bound selection.
*/
const bindingProjection = {
	key: "modelSelectionLock",
	stateVersion: 1,
	stateSchema: z$1.object({
		binding: bindingSchema,
		lock: lockSchema
	}).strict().nullable(),
	init: () => null,
	apply: (state, event) => {
		if (state !== null) return state;
		const record = readHostRecord(event);
		if (record?.type !== "plugin:harness/bound") return state;
		const parsed = bindingSchema.safeParse(record.data);
		if (!parsed.success) return state;
		const { provider, model, reasoningEffort } = parsed.data;
		return {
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
		view: (state) => state?.lock ?? null,
		summary: false
	}
};
const engineSessionStateSchema = z$1.object({
	externalSessionId: z$1.string().min(1),
	cwd: z$1.string().min(1),
	deliveredThrough: z$1.string().min(1).nullable(),
	inherited: z$1.boolean()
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
	stateSchema: z$1.object({
		inheritedEventCount: z$1.number().int().nonnegative(),
		engines: z$1.record(z$1.string(), engineSessionStateSchema)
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
const engineChoiceSchema = z$1.object({
	id: z$1.string().min(1),
	name: z$1.string().min(1),
	provider: z$1.string(),
	providers: z$1.array(z$1.string().min(1)).exactOptional(),
	model: z$1.string(),
	reasoningEffort: z$1.string().min(1).exactOptional()
}).strict();
const engineRosterSchema = z$1.object({ engines: z$1.array(engineChoiceSchema) }).strict();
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
/** Tool names the bridge offers when a profile configures none. */
const DEFAULT_MCP_TOOLS = [
	"memory_search",
	"memory_save",
	"memory_list",
	"memory_read",
	"confluence_board",
	"confluence_context",
	"confluence_inbox",
	"confluence_memory",
	"confluence_profile",
	"confluence_recall",
	"confluence_send",
	"confluence_style",
	"skill",
	"web_search",
	"web_fetch",
	"github_workflow",
	"todo_write"
];
const MCP_PATH = "/mcp";
const SERVER_NAME = "dsh_harness";
const INSTRUCTIONS = "DeepSeek Harness tools for this Session: memory, confluence, skill, web, github_workflow and todo_write run inside the Session the conversation answers. Call them like any other tool; a call that needs a decision from the user waits for one.";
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
function callResult(content, isError) {
	const blocks = content.map((block) => block.type === "text" ? {
		type: "text",
		text: block.text
	} : {
		type: "text",
		text: JSON.stringify(block)
	});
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
		const server = this.connection(record);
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
	connection(record) {
		const server = new Server({
			name: SERVER_NAME,
			version: "1.0.0"
		}, {
			capabilities: { tools: {} },
			instructions: INSTRUCTIONS
		});
		record.servers.add(server);
		server.setRequestHandler("tools/list", () => ({ tools: this.tools(record) }));
		server.setRequestHandler("tools/call", (request, extra) => this.call(record, request.params.name, request.params.arguments ?? {}, extra.mcpReq.signal));
		return server;
	}
	/** Definitions of the configured names the Agent can call right now, as MCP tools. */
	tools(record) {
		const tools = this.ctx.get("tools");
		if (tools === void 0) return [];
		const listed = [];
		for (const name of record.tools) {
			const definition = this.definition(tools, name, record.agent);
			if (definition === void 0) continue;
			listed.push({
				name: definition.name,
				description: definition.description,
				inputSchema: definition.parameters
			});
		}
		return listed;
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
		const tools = this.ctx.get("tools");
		if (tools === void 0) return {
			content: [{
				type: "text",
				text: "The Host has no tool registry."
			}],
			isError: true
		};
		if (!record.tools.includes(name)) return {
			content: [{
				type: "text",
				text: `unknown tool ${JSON.stringify(name)}`
			}],
			isError: true
		};
		if (this.definition(tools, name, record.agent) === void 0) return {
			content: [{
				type: "text",
				text: `unknown tool ${JSON.stringify(name)}`
			}],
			isError: true
		};
		try {
			const outcome = (await tools.execute({
				calls: [{
					type: "tool-call",
					id: brandString(`mcp-${randomUUID()}`),
					name,
					arguments: JSON.stringify(args)
				}],
				agent: record.agent,
				signal
			})).results[0];
			if (outcome === void 0) return {
				content: [{
					type: "text",
					text: "The tool registry settled without a result."
				}],
				isError: true
			};
			return callResult(outcome.result.content, outcome.result.isError);
		} catch (error) {
			return {
				content: [{
					type: "text",
					text: `The tool call failed: ${error instanceof Error ? error.message : String(error)}`
				}],
				isError: true
			};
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
		"sessionProjections"
	];
	static Config = z.object({
		enginePreferences: preferenceSchema,
		nativeDefault: z.union([z.object({
			provider: z.string().min(1).required(),
			model: z.string().min(1).required(),
			reasoningEffort: z.string().min(1)
		}), z.const(void 0)]).description("Model the engine button records when DeepSeek Harness is chosen."),
		mcp: z.object({
			enabled: z.boolean(),
			tools: z.array(z.string().min(1))
		}).description("Offer Host tools to engine conversations over a loopback MCP endpoint.")
	});
	bindingHandle;
	conversationHandle;
	owner;
	engines = /* @__PURE__ */ new Map();
	bridge;
	/**
	* @param ctx - Host context carrying Agents, LLM, and Session projections.
	* @param config - validated harness settings.
	*/
	constructor(ctx, config) {
		super(ctx, "harness");
		this.config = config;
		this.owner = ctx;
		this.bridge = config.mcp?.enabled ?? true ? new HarnessMcpBridge(ctx, {
			tools: config.mcp?.tools ?? DEFAULT_MCP_TOOLS,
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
		mountEngineSettings(ctx, {
			roster: () => this.roster(),
			processStatus: (sessionId) => this.processStatus(sessionId),
			preferences: () => this.config.enginePreferences.get(),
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
			for (const { engine } of this.engines.values()) for (const provider of Object.keys(engine.routes)) ctx.emit("llm/models-updated", provider);
		});
		ctx.on("agent/pre-step", async (payload, next) => this.guardStep(payload, next), { prepend: true });
		ctx.on("api-session/model-selecting", (agent, selection) => this.refusal(agent, selection));
		ctx.on("agent/disposed", ({ agent }) => {
			for (const { engine, route } of this.engines.values()) route.release(agent).catch((error) => {
				ctx.logger.warn(`harness ${engine.id}: releasing session "${agent.id}" failed: %o`, error);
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
			const route = new EngineRoute(this.owner, engine, records, this.bridge);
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
		let auxiliary = engine.auxiliaryRoute;
		while (auxiliary !== void 0) {
			if (Object.hasOwn(engine.routes, auxiliary.provider)) invalid("the auxiliary route must not lead back to this engine");
			auxiliary = this.engineForProvider(auxiliary.provider)?.auxiliaryRoute;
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
		if (binding === null) {
			this.bind(agent, modelSelection);
			return decision;
		}
		if (!sameSelection(binding, modelSelection)) throw stepFailure("HARNESS_MODEL_LOCKED", `This session is locked to ${this.engineName(binding.engine)} · ${routeText(binding)}; it cannot continue with ${routeText(modelSelection)}. Start a new session to use another harness or model.`);
		return decision;
	}
	bind(agent, selection) {
		const preset = this.owner.get("agentPresets")?.presetForSession(agent.session) ?? null;
		const binding = {
			engine: this.engineForProvider(selection.provider)?.id ?? NATIVE_ENGINE_ID,
			...preset === null ? {} : { preset },
			provider: selection.provider,
			model: selection.model,
			...selection.reasoningEffort === void 0 ? {} : { reasoningEffort: selection.reasoningEffort }
		};
		appendHostRecord(agent.session, BOUND_RECORD, binding);
	}
	refusal(agent, selection) {
		const binding = this.bindingOf(agent.session);
		if (binding === null || sameSelection(binding, selection)) return void 0;
		return { reason: `This session is locked to ${this.engineName(binding.engine)} · ${routeText(binding)}. Start a new session to use another harness or model.` };
	}
};
//#endregion
export { HarnessEngineError, HarnessService, HarnessService as default };

//# sourceMappingURL=index.js.map