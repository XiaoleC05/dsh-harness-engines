import { readFileSync, statSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { HarnessError } from "@deepseek-ai/dsh-error";
//#region lib/types/conversation.js
/**
* One Session's Claude Code conversation: a long-lived `claude -p` process speaking stream-json,
* and one user message per engine turn. Claude Code 2.1 has no `acp` command; this is the CLI's
* stream-json control protocol (`--permission-prompt-tool stdio`).
* @module
*/
/** Failure raised by the Claude Code process. */
var ClaudeEngineError = class extends HarnessError {
	/**
	* @param message - names the failed stage and the safe next step.
	* @param code - `HARNESS_*` failure code.
	* @param options - standard `cause` chaining.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "ClaudeEngineError";
	}
};
/**
* Build the process argv. Model, effort, and resume are appended so a profile can replace `args`
* without restating them.
* @param spec - engine process settings.
* @param model - the Session's model id.
* @param effort - the Session's effort, when chosen.
* @param resume - recorded Claude session id, when reopening.
* @param systemPromptFile - file holding the Session's rendered prompt, appended to Claude's own.
* @param mcpConfigFile - file holding the MCP servers of this conversation, when the Host offers any.
* @param isolated - disable native slash commands/skills and non-CLI MCP sources for capability-aware sessions.
* @returns the executable followed by its arguments.
*/
function claudeArgv(spec, model, effort, resume, systemPromptFile, mcpConfigFile, isolated = false) {
	const args = [
		...spec.args,
		"--model",
		model
	];
	if (effort !== void 0) args.push("--effort", effort);
	if (resume !== void 0) args.push("--resume", resume);
	if (systemPromptFile !== void 0) args.push("--append-system-prompt-file", systemPromptFile);
	if (mcpConfigFile !== void 0) args.push("--mcp-config", mcpConfigFile);
	if (isolated) args.push("--disable-slash-commands", "--strict-mcp-config");
	return [spec.command, ...args];
}
/**
* Write a temporary file holding conversation settings that must not sit on the command line.
* @param contents - file contents.
* @param suffix - file extension that names the format.
* @returns the absolute file path.
*/
async function writeTemporary(contents, suffix) {
	const file = join(tmpdir(), `dsh-harness-${process.pid}-${randomUUID()}${suffix}`);
	await writeFile(file, contents, {
		encoding: "utf8",
		flag: "wx",
		mode: 384
	});
	return file;
}
function bridgeEntry(server) {
	return {
		type: "http",
		url: server.url,
		...server.headers === void 0 ? {} : { headers: server.headers }
	};
}
/**
* The Claude Code MCP configuration of this conversation.
* @param servers - endpoints the Host offers, if any.
* @returns file contents, or undefined when a conversation mounts none.
*/
function mcpConfig(servers) {
	if (servers === void 0 || servers.length === 0) return void 0;
	return JSON.stringify({ mcpServers: Object.fromEntries(servers.map((server) => [server.name, bridgeEntry(server)])) });
}
/**
* Resolve the Claude config directory from the engine's settings file, then the process environment.
* @param settingsFile - resolved Claude settings file, when configured.
* @param env - child environment overrides.
* @returns the directory holding Claude's `.claude.json`.
*/
function resolveClaudeConfigDir(settingsFile, env = process.env) {
	if (settingsFile !== void 0) return dirname(settingsFile);
	return env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}
/**
* Read native Claude MCP definitions. Missing, malformed, or unreadable files yield no entries.
* @param configDir - directory holding `.claude.json`.
* @returns the raw `mcpServers` object entries.
*/
async function readClaudeMcpServers(configDir) {
	try {
		const servers = objectOf(objectOf(JSON.parse(await readFile(join(configDir, ".claude.json"), "utf8")))?.mcpServers);
		if (servers === void 0) return {};
		return Object.fromEntries(Object.entries(servers).flatMap(([name, value]) => {
			const entry = objectOf(value);
			return entry === void 0 ? [] : [[name, entry]];
		}));
	} catch {
		return {};
	}
}
/**
* Build the private `--mcp-config` contents for an isolated conversation. Native definitions pass
* through unchanged; the DSH bridge wins a name collision.
* @param servers - DSH bridge endpoints offered by the Host.
* @param capabilities - selected native MCP servers; an omitted flag keeps the entry.
* @param configDir - Claude config directory containing `.claude.json`.
* @returns the JSON file contents, or undefined when no server is selected.
*/
async function claudeIsolatedMcpConfig(servers, capabilities, configDir) {
	const merged = /* @__PURE__ */ new Map();
	for (const [name, entry] of Object.entries(await readClaudeMcpServers(configDir))) if (capabilities.nativeMcp?.[name] !== false) merged.set(name, entry);
	for (const server of servers ?? []) merged.set(server.name, bridgeEntry(server));
	if (merged.size === 0) return void 0;
	return JSON.stringify({ mcpServers: Object.fromEntries(merged) });
}
function capabilitiesOf(request) {
	return request.capabilities;
}
/**
* Write the Session's rendered prompt to a private file for `--append-system-prompt-file`.
* @param instructions - rendered prompt, or undefined when the host assembled none.
* @returns the absolute file path, or undefined.
*/
async function writeInstructions(instructions) {
	if (instructions === void 0) return void 0;
	return writeTemporary(instructions, ".md");
}
/**
* Remove a temporary file; a file already gone needs no report.
* @param file - path written by {@link writeTemporary}.
*/
async function removeFile(file) {
	if (file === void 0) return;
	await rm(file, { force: true }).catch(() => void 0);
}
function detailOf(error) {
	const message = error instanceof Error ? error.message : String(error);
	return message.length <= 500 ? message : `${message.slice(0, 499)}…`;
}
function writeLine(stdin, value) {
	stdin.write(`${JSON.stringify(value)}\n`);
}
function objectOf(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	return value;
}
function textOf(value) {
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function tokenCount(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
const RECENT_LIMIT = 8;
function agentName(value) {
	const name = textOf(value)?.trim();
	return name && /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : void 0;
}
function finished(status) {
	return status === "completed" || status === "failed" || status === "stopped";
}
/** Claude reports a tool use before assigning a task id. Only the id, display
* name and status leave this tracker, never the tool input or task summary. */
var ClaudeSubagents = class {
	tasks = /* @__PURE__ */ new Map();
	snapshot() {
		const active = [];
		const recent = [];
		for (const [id, { name, status }] of this.tasks) (finished(status) ? recent : active).push({
			id,
			...name && { name },
			status
		});
		return [...active, ...recent];
	}
	finish(id, task, status) {
		task.status = status;
		this.tasks.delete(id);
		this.tasks.set(id, task);
		if (this.tasks.size > RECENT_LIMIT) {
			const recent = [...this.tasks].filter(([, value]) => finished(value.status));
			if (recent.length > RECENT_LIMIT) this.tasks.delete(recent[0][0]);
		}
	}
	endTurn() {
		for (const [id, task] of this.tasks) {
			if (finished(task.status)) continue;
			const unconfirmed = task.status === "starting" && id === task.call;
			if (!task.background || unconfirmed) this.finish(id, task, "stopped");
		}
	}
	byCall(call) {
		for (const entry of this.tasks) if (entry[1].call === call) return entry;
	}
	start(call, input) {
		const name = agentName(input?.name) ?? agentName(input?.subagent_type);
		const existing = this.byCall(call);
		if (existing) {
			if (name) existing[1].name = name;
			return;
		}
		this.tasks.set(call, {
			call,
			name,
			background: input?.run_in_background === true,
			status: "starting"
		});
	}
	result(call, failed, result) {
		const entry = this.byCall(call);
		if (!entry || finished(entry[1].status)) return;
		const [id, task] = entry;
		if (failed) this.finish(id, task, "failed");
		else if (result?.status === "async_launched") {
			task.background = true;
			task.status = "running";
			const agentId = textOf(result.agentId);
			if (id === call && agentId) {
				this.tasks.delete(id);
				this.tasks.set(agentId, task);
			}
		} else if (result?.status === "completed" || !task.background) this.finish(id, task, "completed");
		else if (task.status === "starting") task.status = "running";
	}
	system(id, message) {
		const call = textOf(message.tool_use_id);
		const prior = call === void 0 ? void 0 : this.byCall(call);
		const task = this.tasks.get(id) ?? prior?.[1];
		if (message.ambient === true || message.skip_transcript === true) {
			if (prior) this.tasks.delete(prior[0]);
			this.tasks.delete(id);
			return;
		}
		if (message.subtype === "task_started" || message.subtype === "task_progress") {
			const name = agentName(message.subagent_type);
			if (message.task_type !== "local_agent" && (message.task_type !== void 0 || !task && !name)) return;
			if (message.subtype === "task_progress" && (!task || finished(task.status))) return;
			if (prior && prior[0] !== id) this.tasks.delete(prior[0]);
			this.tasks.set(id, {
				call: call ?? task?.call,
				name: task?.name ?? name,
				background: typeof message.is_backgrounded === "boolean" ? message.is_backgrounded : task?.background ?? true,
				status: "running"
			});
			return;
		}
		if (!task || finished(task.status)) return;
		const patch = message.subtype === "task_updated" ? objectOf(message.patch) : void 0;
		if (typeof patch?.is_backgrounded === "boolean") task.background = patch.is_backgrounded;
		const status = message.subtype === "task_notification" ? message.status : patch?.status;
		if (prior && prior[0] !== id) {
			this.tasks.delete(prior[0]);
			this.tasks.set(id, task);
		}
		if (status === "completed" || status === "failed" || status === "stopped") this.finish(id, task, status);
		else if (status === "killed") this.finish(id, task, "stopped");
		else if (status === "pending") task.status = "starting";
		else if (status === "paused") task.status = "waiting";
		else if (status === "running") task.status = "running";
	}
};
/**
* Open a Claude Code conversation. A failure releases the process before rejecting.
* @param spec - engine process settings.
* @param request - Session, model, directory, environment, recorded conversation, and cancellation.
* @returns the live conversation.
*/
async function openClaudeConversation(spec, request) {
	request.signal.throwIfAborted();
	const capabilities = capabilitiesOf(request);
	let brief;
	let mcpFile;
	try {
		brief = await writeInstructions(request.instructions);
		const config = capabilities === void 0 ? mcpConfig(request.mcpServers) : await claudeIsolatedMcpConfig(request.mcpServers, capabilities, resolveClaudeConfigDir(spec.settingsFile, {
			...process.env,
			...request.env
		}));
		mcpFile = config === void 0 ? void 0 : await writeTemporary(config, ".json");
	} catch (error) {
		await removeFile(brief);
		throw new ClaudeEngineError(`${spec.displayName} could not prepare its conversation settings: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
	}
	let child;
	try {
		child = spec.spawn({
			argv: claudeArgv(spec, request.model, request.reasoningEffort, request.resume?.externalSessionId, brief, mcpFile, capabilities !== void 0),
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
		await removeFile(brief);
		await removeFile(mcpFile);
		throw new ClaudeEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
	}
	if (child.stdin === void 0 || child.stdout === void 0) throw new ClaudeEngineError(`${spec.displayName} started without protocol streams`, "HARNESS_ENGINE_START_FAILED");
	const stdin = child.stdin;
	const session = new ClaudeSession(spec, child, stdin, child.stdout);
	try {
		await session.opened(request);
		const conversation = {
			get externalSessionId() {
				return session.externalSessionId;
			},
			get childCount() {
				return session.childCount;
			},
			get subagents() {
				return session.subagents.snapshot();
			},
			get contextUsed() {
				return session.contextUsed;
			},
			get contextWindow() {
				return session.contextWindow;
			},
			get plan() {
				return session.plan;
			},
			steer: (text) => session.steer(text),
			closed: session.closed,
			close: async () => {
				try {
					await session.close();
				} finally {
					await removeFile(brief);
					await removeFile(mcpFile);
				}
			},
			turn: (turn) => session.turn(turn)
		};
		return Object.defineProperty(conversation, "compact", { get: () => session.supportsCompact ? () => session.compact() : void 0 });
	} catch (error) {
		try {
			await session.close();
		} catch (closeError) {
			spec.warn(`${spec.displayName} startup cleanup failed`, closeError);
		}
		await removeFile(brief);
		await removeFile(mcpFile);
		throw error;
	}
}
/** Stdio session for one Claude Code process. */
var ClaudeSession = class {
	spec;
	child;
	stdin;
	closed;
	subagents = new ClaudeSubagents();
	contextUsed;
	contextWindow;
	supportsCompact = false;
	plan;
	model;
	sessionId;
	active;
	outcome;
	disposal;
	initRequestId;
	protocolSettled = false;
	pendingDelivered;
	protocolReady;
	decoder = new StringDecoder("utf8");
	buffer = "";
	shellCalls = /* @__PURE__ */ new Set();
	backgroundShells = /* @__PURE__ */ new Map();
	get childCount() {
		return this.shellCalls.size + this.backgroundShells.size;
	}
	/** Claude session id once `system/init` or a resume id provides one. */
	get externalSessionId() {
		return this.sessionId ?? "";
	}
	constructor(spec, child, stdin, stdout) {
		this.spec = spec;
		this.child = child;
		this.stdin = stdin;
		this.protocolReady = Promise.withResolvers();
		this.protocolReady.promise.catch(() => {});
		const exited = child.done.then((value) => {
			this.outcome = value;
		}, (error) => {
			this.spec.warn(`${spec.displayName} process failed`, error);
		});
		this.closed = exited.then(() => void 0);
		stdin.on("error", (error) => {
			this.fail(error);
		});
		stdout.on("data", (chunk) => {
			this.onData(chunk);
		});
		stdout.on("error", (error) => {
			this.fail(error);
		});
		this.closed.then(() => {
			const turn = this.active;
			if (turn !== void 0) turn.done.resolve(this.closedOutcome(turn.request));
			this.fail(new ClaudeEngineError(`${spec.displayName} ended before its session was ready.`, "HARNESS_ENGINE_START_FAILED"));
		}, () => {});
	}
	/**
	* Send the control-protocol initialize and wait until the CLI accepts it.
	* Claude Code 2.1 answers initialize with `control_response` and emits `system/init`
	* only after the first user message, so this does not wait for the session id.
	* A resumed process already knows its id from `--resume`.
	* @param request - opening request, including cancellation and an optional resume id.
	* @returns the Claude session id when it is already known, otherwise an empty string.
	*/
	async opened(request) {
		this.model = request.model;
		const resumeId = request.resume?.externalSessionId;
		if (resumeId !== void 0 && this.sessionId === void 0) this.sessionId = resumeId;
		const requestId = randomUUID();
		this.initRequestId = requestId;
		writeLine(this.stdin, {
			type: "control_request",
			request_id: requestId,
			request: {
				subtype: "initialize",
				protocolVersion: "1.0"
			}
		});
		const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]);
		try {
			await new Promise((resolve, reject) => {
				const onAbort = () => {
					reject(bound.reason instanceof Error ? bound.reason : /* @__PURE__ */ new Error(`${this.spec.displayName} did not finish initialization within ${this.spec.startTimeoutMs} ms.`));
				};
				bound.addEventListener("abort", onAbort, { once: true });
				this.protocolReady.promise.then(() => {
					bound.removeEventListener("abort", onAbort);
					resolve();
				}, (error) => {
					bound.removeEventListener("abort", onAbort);
					reject(error);
				});
			});
			return this.externalSessionId;
		} catch (error) {
			request.signal.throwIfAborted();
			if (error instanceof ClaudeEngineError) throw error;
			const auth = /sign in|login|unauthorized|not logged/i.test(detailOf(error));
			throw new ClaudeEngineError(auth ? `${this.spec.displayName} requires sign-in; sign in with its CLI, then send the message again.` : `${this.spec.displayName} did not become ready: ${detailOf(error)}`, auth ? "HARNESS_ENGINE_AUTH_REQUIRED" : "HARNESS_ENGINE_START_FAILED", { cause: error });
		}
	}
	async steer(text) {
		const current = this.active;
		if (!current || current.request.signal.aborted || this.disposal || !text.trim() || !this.sessionId) throw new Error("没有可追加指令的回合");
		writeLine(this.stdin, {
			type: "user",
			session_id: this.sessionId,
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{
					type: "text",
					text
				}]
			}
		});
	}
	async compact() {
		if (this.active || !this.supportsCompact || this.disposal) throw new Error("当前无法压缩会话");
		const outcome = await this.turn({
			signal: AbortSignal.timeout(this.spec.startTimeoutMs),
			text: ["/compact"],
			images: [],
			emit: () => {},
			delivered: () => {},
			decide: async () => "deny"
		});
		if (outcome.kind !== "completed") throw new Error(outcome.kind === "failed" ? outcome.message : "会话压缩已中止");
	}
	/**
	* Run one turn on the open process.
	* @param request - input, cancellation, and reporting callbacks.
	* @returns the turn's terminal outcome.
	*/
	async turn(request) {
		if (this.active) return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: "会话正在处理其他请求，请稍后再试"
		};
		if (this.disposal !== void 0 || !this.protocolSettled) return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} is not running.`
		};
		if (request.signal.aborted) return { kind: "cancelled" };
		const done = Promise.withResolvers();
		let timer;
		const timedOut = Promise.withResolvers();
		const onAbort = () => {
			timer = setTimeout(() => timedOut.resolve(), this.spec.cancelGraceMs);
			try {
				writeLine(this.stdin, {
					type: "control_request",
					request_id: randomUUID(),
					request: { subtype: "interrupt" }
				});
			} catch (error) {
				this.spec.warn(`${this.spec.displayName} interrupt failed`, error);
				timedOut.resolve();
			}
		};
		try {
			this.active = {
				request,
				done,
				meter: void 0,
				closedMeterId: void 0,
				sawText: false,
				streamed: /* @__PURE__ */ new Map(),
				streamBlocks: /* @__PURE__ */ new Set(),
				tools: /* @__PURE__ */ new Map()
			};
			const message = {
				type: "user",
				message: {
					role: "user",
					content: (request.content ?? [...request.text, ...request.images]).map((part) => typeof part === "string" ? {
						type: "text",
						text: part
					} : {
						type: "image",
						source: {
							type: "base64",
							media_type: part.mediaType,
							data: Buffer.from(part.data).toString("base64")
						}
					})
				}
			};
			if (this.sessionId !== void 0) message.session_id = this.sessionId;
			writeLine(this.stdin, message);
			this.noteDelivered(request);
			request.signal.addEventListener("abort", onAbort, { once: true });
			if (request.signal.aborted) onAbort();
			const outcome = await Promise.race([done.promise, timedOut.promise]);
			if (outcome !== void 0) return outcome;
			await this.close();
			return { kind: "cancelled" };
		} finally {
			if (this.active !== void 0) this.endRequest(this.active);
			this.active = void 0;
			this.subagents.endTurn();
			this.shellCalls.clear();
			this.pendingDelivered = void 0;
			if (timer !== void 0) clearTimeout(timer);
			request.signal.removeEventListener("abort", onAbort);
		}
	}
	/**
	* Stop the process. Idempotent.
	* @returns after the process range is released.
	*/
	close() {
		return this.disposal ??= (async () => {
			this.stdin.end();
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
	/** Close the previous internal request and begin one announced by `message_start`. */
	beginStreamRequest(turn, message) {
		this.endRequest(turn);
		turn.closedMeterId = void 0;
		if (message?.model === "<synthetic>") return;
		const id = textOf(message?.id);
		turn.meter = {
			startedAt: Date.now(),
			...id === void 0 ? {} : { messageId: id }
		};
	}
	/** Attach a completed assistant snapshot to its request; id-less snapshots reuse the active request. */
	prepareAssistantRequest(turn, message) {
		if (message?.model === "<synthetic>") {
			this.endRequest(turn);
			return;
		}
		const id = textOf(message?.id);
		const meter = turn.meter;
		if (meter === void 0) {
			if (id === void 0 ? turn.closedMeterId === "" : id === turn.closedMeterId) return;
			turn.meter = {
				startedAt: Date.now(),
				...id === void 0 ? {} : { messageId: id }
			};
			return;
		}
		if (id !== void 0 && meter.messageId !== void 0 && id !== meter.messageId) {
			this.endRequest(turn);
			turn.meter = {
				startedAt: Date.now(),
				messageId: id
			};
			return;
		}
		if (id !== void 0 && meter.messageId === void 0) meter.messageId = id;
	}
	markFirstToken(turn) {
		const meter = turn.meter ?? (turn.meter = {});
		if (meter.firstTokenAt === void 0) meter.firstTokenAt = Date.now();
	}
	/** Emit one completed internal request. A no-op outside an observed request. */
	endRequest(turn, completedAt = Date.now()) {
		const meter = turn.meter;
		if (meter === void 0) return;
		turn.meter = void 0;
		turn.closedMeterId = meter.messageId ?? "";
		if (meter.firstTokenAt === void 0 && meter.usage === void 0) return;
		turn.request.emit({
			kind: "step",
			completedAt,
			...meter.startedAt === void 0 ? {} : { startedAt: meter.startedAt },
			...meter.firstTokenAt === void 0 ? {} : { firstTokenAt: meter.firstTokenAt },
			...meter.usage === void 0 ? {} : { usage: meter.usage }
		});
	}
	onData(chunk) {
		this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) break;
			const line = this.buffer.slice(0, newline).replace(/\r$/, "").trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line.length > 0) this.onLine(line);
		}
	}
	onLine(line) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			this.spec.warn(`${this.spec.displayName} ignored a non-JSON line`, error);
			return;
		}
		const message = objectOf(parsed);
		if (message === void 0) return;
		const type = message.type;
		if (type === "system" && typeof message.task_id === "string") {
			this.subagents.system(message.task_id, message);
			if (message.subtype === "task_started" && message.task_type === "local_bash") {
				const call = textOf(message.tool_use_id);
				if (call !== void 0) this.shellCalls.delete(call);
				this.backgroundShells.set(message.task_id, call);
			}
			if (message.subtype === "task_notification") this.backgroundShells.delete(message.task_id);
			return;
		}
		if (type === "system" && message.subtype === "init") {
			if (Array.isArray(message.slash_commands)) this.supportsCompact = message.slash_commands.includes("compact");
			this.model = textOf(message.model) ?? this.model;
			const id = textOf(message.session_id);
			if (id !== void 0 && this.sessionId === void 0) this.sessionId = id;
			this.markProtocolReady();
			if (this.sessionId !== void 0) this.pendingDelivered?.();
			return;
		}
		if (type === "control_request") {
			this.answerControl(message);
			return;
		}
		if (type === "control_response") {
			const response = objectOf(message.response);
			if (textOf(response?.request_id) === this.initRequestId) if (response?.subtype === "success") this.markProtocolReady();
			else this.fail(new ClaudeEngineError(`${this.spec.displayName} rejected initialization.`, "HARNESS_ENGINE_START_FAILED"));
			return;
		}
		const turn = this.active;
		if (turn === void 0) return;
		if (type === "stream_event") {
			if (message.parent_tool_use_id == null) {
				const event = objectOf(message.event);
				if (event?.type === "message_start") {
					const start = objectOf(event.message);
					this.beginStreamRequest(turn, start);
					turn.streamUsage = start?.model === "<synthetic>" ? void 0 : objectOf(start?.usage);
					this.sampleUsage(turn, turn.streamUsage, textOf(start?.model));
				} else if (event?.type === "message_delta" && turn.streamUsage) this.sampleUsage(turn, {
					...turn.streamUsage,
					...objectOf(event.usage)
				});
				else if (event?.type === "message_stop") this.endRequest(turn);
				else if (event?.type === "content_block_start") {
					if (objectOf(event.content_block)?.type === "tool_use") this.markFirstToken(turn);
				} else if (event?.type === "content_block_delta") {
					const delta = objectOf(event.delta);
					if (delta?.type === "input_json_delta" && textOf(delta.partial_json) !== void 0) this.markFirstToken(turn);
				}
			}
			if (message.parent_tool_use_id == null) this.onStream(turn, message.event);
			return;
		}
		if (type === "assistant") {
			if (message.parent_tool_use_id == null) {
				const assistant = objectOf(message.message);
				if (assistant?.model !== "<synthetic>") {
					this.prepareAssistantRequest(turn, assistant);
					this.sampleUsage(turn, objectOf(assistant?.usage), textOf(assistant?.model));
				} else this.endRequest(turn);
			}
			if (message.parent_tool_use_id == null) this.onAssistant(turn, message.message);
			return;
		}
		if (type === "user") {
			const content = objectOf(message.message)?.content;
			if (Array.isArray(content)) for (const block of content) {
				const item = objectOf(block);
				if (item?.type !== "tool_result" || typeof item.tool_use_id !== "string") continue;
				const tool = turn.tools.get(item.tool_use_id);
				if (tool) {
					turn.request.emit({
						kind: "tool",
						...tool,
						callId: item.tool_use_id,
						status: item.is_error === true ? "failed" : "completed"
					});
					turn.tools.delete(item.tool_use_id);
				}
				this.shellCalls.delete(item.tool_use_id);
				this.subagents.result(item.tool_use_id, item.is_error === true, objectOf(message.tool_use_result));
			}
			return;
		}
		if (type === "result") this.onResult(turn, message);
	}
	onStream(turn, event) {
		const record = objectOf(event);
		if (record?.type === "message_start") {
			turn.streamed.clear();
			turn.streamBlocks.clear();
		}
		const delta = objectOf(record?.delta);
		if (record?.type !== "content_block_delta" || delta === void 0) return;
		const index = typeof record.index === "number" ? record.index : "*";
		if (delta.type === "text_delta") {
			const text = textOf(delta.text);
			if (text === void 0) return;
			this.markFirstToken(turn);
			turn.sawText = true;
			this.markStreamed(turn, "text", index);
			turn.request.emit({
				kind: "text",
				text
			});
			return;
		}
		if (delta.type === "thinking_delta") {
			const text = textOf(delta.thinking) ?? textOf(delta.text);
			if (text === void 0) return;
			this.markFirstToken(turn);
			this.markStreamed(turn, "reasoning", index);
			turn.request.emit({
				kind: "reasoning",
				text
			});
		}
	}
	/** Count each streamed block once per model message; CLI snapshots index blocks locally. */
	markStreamed(turn, kind, index) {
		const key = `${kind}:${index}`;
		if (turn.streamBlocks.has(key)) return;
		turn.streamBlocks.add(key);
		turn.streamed.set(kind, (turn.streamed.get(kind) ?? 0) + 1);
	}
	/** CLI snapshots can restart local indexes per content block, so match the next streamed block of that kind. */
	consumeStreamed(turn, kind) {
		const remaining = turn.streamed.get(kind) ?? 0;
		if (remaining === 0) return false;
		if (remaining === 1) turn.streamed.delete(kind);
		else turn.streamed.set(kind, remaining - 1);
		return true;
	}
	onAssistant(turn, message) {
		const content = objectOf(message)?.content;
		if (!Array.isArray(content)) return;
		for (const block of content) {
			const item = objectOf(block);
			if (item === void 0) continue;
			if (item.type === "text") {
				if (this.consumeStreamed(turn, "text")) continue;
				const text = textOf(item.text);
				if (text !== void 0) {
					turn.sawText = true;
					turn.request.emit({
						kind: "text",
						text
					});
				}
			} else if (item.type === "thinking" || item.type === "reasoning") {
				if (this.consumeStreamed(turn, "reasoning")) continue;
				const text = textOf(item.thinking) ?? textOf(item.text);
				if (text !== void 0) turn.request.emit({
					kind: "reasoning",
					text
				});
			} else if (item.type === "tool_use") {
				const callId = textOf(item.id) ?? randomUUID();
				const name = textOf(item.name) ?? "tool";
				if ((name === "Bash" || name === "PowerShell") && ![...this.backgroundShells.values()].includes(callId)) this.shellCalls.add(callId);
				if ((name === "Agent" || name === "Task") && textOf(item.id)) this.subagents.start(callId, objectOf(item.input));
				const todos = objectOf(item.input)?.todos;
				if (name === "TodoWrite" && Array.isArray(todos)) this.plan = todos.flatMap((todo) => {
					const entry = objectOf(todo);
					if (!entry || typeof entry.content !== "string") return [];
					return [(entry.status === "completed" ? "已完成" : entry.status === "in_progress" ? "进行中" : "待处理") + " · " + entry.content];
				});
				const tool = {
					title: name,
					toolKind: name.startsWith("mcp__") ? "mcp" : name === "Read" ? "read" : ["Edit", "Write"].includes(name) ? "edit" : "execute"
				};
				turn.tools.set(callId, tool);
				turn.request.emit({
					kind: "tool",
					...tool,
					callId,
					status: "in_progress"
				});
			}
		}
	}
	/** Each assistant request replaces the preceding sample, including after a tool call. */
	sampleUsage(turn, sample, model) {
		if (!sample) return;
		const { input_tokens: inputTokens, output_tokens: outputTokens = 0, cache_read_input_tokens: cacheReadTokens = 0, cache_creation_input_tokens: cacheWriteTokens = 0 } = sample;
		if (!tokenCount(inputTokens) || !tokenCount(outputTokens) || !tokenCount(cacheReadTokens) || !tokenCount(cacheWriteTokens)) return;
		const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
		if (!tokenCount(totalTokens)) return;
		if (model && model !== this.model) {
			this.model = model;
			this.contextWindow = void 0;
		}
		this.contextUsed = inputTokens + cacheReadTokens + cacheWriteTokens;
		turn.usage = {
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			totalTokens
		};
		if (turn.meter !== void 0) turn.meter.usage = turn.usage;
		turn.request.emit({
			kind: "usage",
			usage: turn.usage
		});
	}
	onResult(turn, message) {
		const costUsd = message.total_cost_usd;
		this.endRequest(turn);
		const { input_tokens, output_tokens, cache_read_input_tokens: read = 0, cache_creation_input_tokens: write = 0 } = objectOf(message.usage) ?? {};
		const valid = tokenCount(input_tokens) && tokenCount(output_tokens) && tokenCount(read) && tokenCount(write) && tokenCount(input_tokens + read + write);
		const turnTotals = valid ? {
			input: input_tokens + read + write,
			output: output_tokens
		} : void 0;
		const totalTokens = valid ? input_tokens + read + write + output_tokens : void 0;
		const turnUsage = valid && tokenCount(totalTokens) ? {
			inputTokens: input_tokens,
			outputTokens: output_tokens,
			cacheReadTokens: read,
			cacheWriteTokens: write,
			totalTokens
		} : void 0;
		if (turn.usage !== void 0 || turnUsage !== void 0) turn.request.emit({
			kind: "usage",
			...turn.usage === void 0 ? {} : { usage: turn.usage },
			...turnTotals && { turnTotals },
			...turnUsage && { turnUsage },
			...typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 && { costUsd }
		});
		const byModel = objectOf(message.modelUsage);
		if (this.model && byModel && Object.hasOwn(byModel, this.model)) {
			const limit = objectOf(byModel[this.model])?.contextWindow;
			if (tokenCount(limit) && limit > 0) this.contextWindow = limit;
		}
		const id = textOf(message.session_id);
		if (id !== void 0) {
			this.sessionId = id;
			this.pendingDelivered?.();
		}
		if (turn.request.signal.aborted) {
			turn.done.resolve({ kind: "cancelled" });
			return;
		}
		if (!(message.is_error === true || typeof message.subtype === "string" && message.subtype.startsWith("error"))) {
			if (!turn.sawText) {
				const text = textOf(message.result);
				if (text !== void 0) turn.request.emit({
					kind: "text",
					text
				});
			}
			turn.done.resolve({ kind: "completed" });
			return;
		}
		const detail = textOf(message.result) ?? (Array.isArray(message.errors) ? message.errors.map((item) => String(item)).join("; ") : message.subtype);
		const text = typeof detail === "string" ? detail : "the turn failed";
		const auth = /sign in|login|unauthorized|not logged/i.test(text);
		turn.done.resolve(auth ? {
			kind: "failed",
			code: "HARNESS_ENGINE_AUTH_REQUIRED",
			message: `${this.spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`
		} : {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} failed the turn: ${text}`
		});
	}
	async answerControl(message) {
		const requestId = textOf(message.request_id) ?? "";
		const request = objectOf(message.request);
		const subtype = request?.subtype;
		let response = {};
		if (subtype === "can_use_tool") {
			const turn = this.active;
			const decision = turn === void 0 || turn.request.signal.aborted ? "deny" : await turn.request.decide({
				toolName: textOf(request?.tool_name) ?? "tool",
				title: textOf(request?.tool_name) ?? "tool"
			}).catch(() => "deny");
			let input = objectOf(request?.input) ?? {};
			if (request?.tool_name === "AskUserQuestion" && decision === "allow" && turn && turn === this.active && !turn.request.signal.aborted) input = await this.askUser(turn, input).catch(() => void 0);
			response = decision === "allow" && input && turn !== void 0 && turn === this.active && !turn.request.signal.aborted ? {
				behavior: "allow",
				updatedInput: input
			} : {
				behavior: "deny",
				message: `${this.spec.displayName} denied this tool.`
			};
		}
		try {
			writeLine(this.stdin, {
				type: "control_response",
				response: {
					subtype: "success",
					request_id: requestId,
					response
				}
			});
		} catch (error) {
			this.spec.warn(`${this.spec.displayName} could not answer a control request`, error);
		}
	}
	async askUser(turn, input) {
		if (!turn.request.ask || !Array.isArray(input.questions) || !input.questions.length) return;
		const questions = input.questions.map((value, index) => {
			const item = objectOf(value);
			const question = textOf(item?.question);
			if (!question) throw new Error("问题内容为空");
			const options = Array.isArray(item?.options) ? item.options.flatMap((option) => textOf(objectOf(option)?.label) ?? []) : [];
			return {
				id: String(index),
				question,
				multiSelect: item?.multiSelect === true,
				...options.length ? { options } : {}
			};
		});
		const response = await turn.request.ask(questions);
		if (questions.some((q) => !response[q.id]?.length)) return;
		const answers = Object.fromEntries(questions.map((q) => [q.question, response[q.id].join(", ")]));
		return {
			...input,
			answers
		};
	}
	/** Record that initialize was accepted, or that `system/init` already arrived. */
	markProtocolReady() {
		if (this.protocolSettled) return;
		this.protocolSettled = true;
		this.protocolReady.resolve();
	}
	/**
	* Mark the user message delivered once the Claude session id is known.
	* The id arrives on `system/init`, which follows the first user message.
	* @param request - the turn whose input should be recorded.
	*/
	noteDelivered(request) {
		const deliver = () => {
			if (this.pendingDelivered !== deliver) return;
			this.pendingDelivered = void 0;
			request.delivered();
		};
		this.pendingDelivered = deliver;
		if (this.sessionId !== void 0) deliver();
	}
	fail(error) {
		if (!this.protocolSettled) {
			this.protocolSettled = true;
			this.protocolReady.reject(error);
		}
		this.active?.done.resolve({
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${this.spec.displayName} ${detailOf(error)}`
		});
	}
};
//#endregion
//#region lib/types/settings-models.js
/**
* Claude Code model catalog read from a shared `settings.json`.
* CC Switch writes the active provider into `env`; this reader never starts the CLI.
* @module
*/
/** Context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or not a positive integer. */
const CLAUDE_SETTINGS_CONTEXT_FALLBACK = 1e6;
/** Most parsed settings documents kept; one process reads a handful of paths. */
const MAX_CACHED_DOCUMENTS = 8;
/**
* Parsed settings documents by absolute path. The catalog is read on every model query
* (selection, roster, resolution), so the file is parsed once per change instead of once per read.
*/
const documents = /* @__PURE__ */ new Map();
/**
* Forget the parsed document of one settings file, or of every file.
* @param file - absolute path whose cached document is dropped; omission drops all.
*/
function invalidateClaudeSettings(file) {
	if (file === void 0) documents.clear();
	else documents.delete(file);
}
const MODEL_SLOTS = [
	["ANTHROPIC_MODEL", "ANTHROPIC_MODEL_NAME"],
	["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"],
	["ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"],
	["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"],
	["ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"]
];
/**
* Read model rows from a parsed Claude Code settings document.
* Duplicate ids collapse to one row. The display name is the first matching `*_MODEL_NAME`.
* The default row is `ANTHROPIC_MODEL` when that id is present, otherwise the first row.
* @param value - parsed `settings.json`.
* @param contextFallback - context window used when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is absent or invalid.
* @returns the models, or undefined when `env` lists no model id.
*/
function claudeModelsFromSettings(value, contextFallback = CLAUDE_SETTINGS_CONTEXT_FALLBACK) {
	if (typeof value !== "object" || value === null) return void 0;
	const env = Reflect.get(value, "env");
	if (typeof env !== "object" || env === null) return void 0;
	const contextWindow = positiveInteger(Reflect.get(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW")) ?? contextFallback;
	const rows = [];
	for (const [idKey, nameKey] of MODEL_SLOTS) {
		const id = text(Reflect.get(env, idKey));
		if (id === void 0) continue;
		const name = text(Reflect.get(env, nameKey));
		const existing = rows.find((row) => row.id === id);
		if (existing === void 0) rows.push(name === void 0 ? { id } : {
			id,
			name
		});
		else if (existing.name === void 0 && name !== void 0) existing.name = name;
	}
	if (rows.length === 0) return void 0;
	const primary = text(Reflect.get(env, "ANTHROPIC_MODEL"));
	const defaultId = primary !== void 0 && rows.some((row) => row.id === primary) ? primary : rows[0].id;
	return rows.map((row) => ({
		id: row.id,
		name: row.name ?? row.id,
		default: row.id === defaultId,
		contextWindow
	}));
}
/**
* Read effort defaults from a parsed Claude Code settings document.
* `modelSettings` entries override the top-level `effortLevel` for that model id.
* @param value - parsed `settings.json`.
* @returns the effort defaults; both are absent when the document names none.
*/
function claudeEffortFromSettings(value) {
	if (typeof value !== "object" || value === null) return { byModel: {} };
	const effortLevel = text(Reflect.get(value, "effortLevel"));
	const byModel = {};
	const settings = Reflect.get(value, "modelSettings");
	if (typeof settings === "object" && settings !== null) for (const [id, row] of Object.entries(settings)) {
		if (typeof row !== "object" || row === null) continue;
		const effort = text(Reflect.get(row, "effortLevel"));
		if (effort !== void 0) byModel[id] = effort;
	}
	return {
		byModel,
		...effortLevel === void 0 ? {} : { effortLevel }
	};
}
/**
* Read model rows from a Claude Code `settings.json` file.
* @param file - absolute or relative path of `settings.json`.
* @param contextFallback - context window used when the compact-window field is absent or invalid.
* @returns the models, or undefined when the file is missing, unreadable, invalid, or has no model id.
*/
function readClaudeSettingsFile(file, contextFallback = CLAUDE_SETTINGS_CONTEXT_FALLBACK) {
	const document = readSettingsDocument(file);
	return document === void 0 ? void 0 : claudeModelsFromSettings(document, contextFallback);
}
/**
* Read effort defaults from a Claude Code `settings.json` file.
* @param file - absolute or relative path of `settings.json`.
* @returns the effort defaults, or an empty result when the file is missing or invalid.
*/
function readClaudeSettingsEffort(file) {
	const document = readSettingsDocument(file);
	return document === void 0 ? { byModel: {} } : claudeEffortFromSettings(document);
}
function readSettingsDocument(file) {
	try {
		const stats = statSync(file);
		const cached = documents.get(file);
		if (cached !== void 0 && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.value;
		const value = JSON.parse(readFileSync(file, "utf8"));
		if (documents.size >= MAX_CACHED_DOCUMENTS) {
			const oldest = documents.keys().next();
			if (oldest.done !== true) documents.delete(oldest.value);
		}
		documents.set(file, {
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			value
		});
		return value;
	} catch (error) {
		documents.delete(file);
		return;
	}
}
function text(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length === 0 ? void 0 : trimmed;
}
function positiveInteger(value) {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	if (typeof value === "string" && /^[1-9]\d*$/u.test(value)) {
		const parsed = Number(value);
		if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
	}
}
//#endregion
//#region lib/types/index.js
/**
* Claude Code engine for the harness. Each Session bound to this engine keeps one `claude -p` process
* speaking stream-json. Claude Code does not provide an `acp` command; model steps are user messages on
* that process, and a released process resumes with `--resume`.
* @module dsh-harness-engine-claude
*/
const name = "harness-engine-claude";
const inject = ["harness", "subprocess"];
const STREAM_ARGS = [
	"-p",
	"--input-format",
	"stream-json",
	"--output-format",
	"stream-json",
	"--verbose",
	"--include-partial-messages",
	"--permission-prompts",
	"host",
	"--permission-prompt-tool",
	"stdio"
];
const permissionMode = z.union([
	"allow",
	"ask",
	"reject"
]);
const Model = z.object({
	id: z.string().min(1).required().description("Model id passed to claude --model."),
	name: z.string().min(1).description("Name shown in model selectors; omission shows the id."),
	default: z.boolean().default(false).description("Whether a blank session that switches to this engine records this model."),
	contextWindow: z.natural().min(1).description("Combined request and response context in tokens."),
	efforts: z.array(z.string().min(1)).default([]).description("Selectable reasoning efforts passed to --effort."),
	defaultEffort: z.string().min(1).description("Effort used when a session selects none."),
	inputModalities: z.array(z.union(["text", "image"])).default(["text"]).description("Input modalities the model accepts.")
});
const Route = z.object({
	displayName: z.string().min(1).required().description("Provider group name in model selectors."),
	env: z.dict(z.string()).default({}).description("Literal environment entries for the Claude process."),
	credentialEnv: z.dict(z.string()).default({}).description("Environment entries resolved from credential references, keyed by variable name."),
	models: z.array(Model).required().description("Models of the route.")
});
const Config = z.object({
	engine: z.string().min(1).required().description("Engine identity recorded in session bindings."),
	displayName: z.string().min(1).required().description("Display name in lock and failure messages."),
	preset: z.string().min(1).required().description("Agent preset whose sessions this engine serves."),
	command: z.string().min(1).required().description("Claude executable."),
	settingsFile: z.string().min(1).description("Claude Code settings.json. Catalog models are read from its env; route models are the fallback."),
	args: z.array(z.string()).default(STREAM_ARGS).description("Arguments before --model, --effort, and --resume."),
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
	idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 6e4).description("Idle time after which a session's Claude process is released."),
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
		...model.defaultEffort === void 0 ? {} : { defaultEffort: model.defaultEffort },
		inputModalities: model.inputModalities ?? ["text"]
	}));
}
function policyModel(models) {
	return models.find((model) => model.default === true) ?? models[0];
}
function effortFor(modelId, declared, effort, fallbackDefault) {
	return [
		effort.byModel[modelId],
		effort.effortLevel,
		fallbackDefault
	].find((value) => value !== void 0 && declared.includes(value));
}
function withPolicy(derived, fallback, effort) {
	const policy = policyModel(fallback);
	return derived.map((model) => {
		const known = fallback.find((entry) => entry.id === model.id);
		const declared = [...known?.efforts ?? policy?.efforts ?? []];
		const defaultEffort = effortFor(model.id, declared, effort, known?.defaultEffort ?? policy?.defaultEffort);
		return {
			id: model.id,
			name: model.name,
			default: model.default,
			contextWindow: model.contextWindow,
			...declared.length === 0 ? {} : { efforts: declared },
			...defaultEffort === void 0 ? {} : { defaultEffort },
			inputModalities: known?.inputModalities ?? policy?.inputModalities ?? ["text"]
		};
	});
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
	throw new Error(`harness-engine-claude "${engine}": routes must list at least one model`);
}
/**
* Register the configured Claude Code engine on `ctx.harness` for this plugin's lifetime.
* Catalog rows are read from `settingsFile` when it is set. The Claude process starts only when a Session opens a turn.
* @param ctx - plugin context providing the harness and subprocess services.
* @param config - validated engine settings.
*/
function apply(ctx, config) {
	const resolved = config;
	const permission = resolved.permission;
	const settingsFile = resolved.settingsFile === void 0 ? void 0 : isAbsolute(resolved.settingsFile) ? resolved.settingsFile : resolve(resolved.settingsFile);
	let reportedFallback = false;
	const read = (route) => {
		if (settingsFile === void 0) return route.models;
		const derived = readClaudeSettingsFile(settingsFile);
		if (derived === void 0) {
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
		...settingsFile === void 0 ? {} : { settingsFile },
		startTimeoutMs: resolved.startTimeoutMs,
		cancelGraceMs: resolved.cancelGraceMs,
		disposeEofGraceMs: resolved.disposeEofGraceMs,
		disposeGraceMs: resolved.disposeGraceMs,
		spawn: (request) => ctx.subprocess.spawn({
			...request,
			env: claudeChildEnv(request.env, settingsFile)
		}),
		warn: (message, error) => {
			ctx.logger.warn(`harness-engine-claude "${resolved.engine}": ${message}: %o`, error);
		}
	};
	ctx.harness.registerEngine({
		id: resolved.engine,
		launch: {
			command: resolved.command,
			args: resolved.args,
			configFile: settingsFile
		},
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
		open: (request) => openClaudeConversation(spec, request)
	});
	if (settingsFile !== void 0) watchSettings(ctx, resolved.engine, settingsFile, routes);
}
/** Reload the composer catalog when CC Switch rewrites the shared settings file. */
function watchSettings(ctx, engine, file, routes) {
	const base = basename(file);
	let previous = catalogKey(routes);
	let timer;
	let watcher;
	try {
		watcher = watch(dirname(file), { persistent: false }, (_event, filename) => {
			if (filename != null && basename(filename.toString()) !== base) return;
			if (timer !== void 0) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = void 0;
				invalidateClaudeSettings(file);
				const next = catalogKey(routes);
				if (next === previous) return;
				previous = next;
				for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
			}, 200);
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : "watch failed";
		ctx.logger.warn(`harness-engine-claude "${engine}": not watching ${file}: ${detail}`);
		return;
	}
	watcher.on("error", (error) => {
		ctx.logger.warn(`harness-engine-claude "${engine}": stopped watching ${file}: %o`, error);
		if (timer !== void 0) clearTimeout(timer);
		timer = void 0;
		watcher.close();
	});
	ctx.effect(() => () => {
		if (timer !== void 0) clearTimeout(timer);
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
	if (settingsFile !== void 0 && typeof copy.CLAUDE_CONFIG_DIR !== "string") copy.CLAUDE_CONFIG_DIR = dirname(settingsFile);
	return copy;
}
function catalogKey(routes) {
	return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map((model) => `${model.id}\t${model.name}\t${model.contextWindow ?? ""}\t${model.defaultEffort ?? ""}\t${(model.efforts ?? []).join(",")}\t${(model.inputModalities ?? ["text"]).join(",")}`).join("\n")}`).join("\n");
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map