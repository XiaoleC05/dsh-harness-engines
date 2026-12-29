import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { z as z$1 } from "zod";
//#region lib/types/narrative.js
/**
* Protocol-order narrative segmentation of one ACP turn: ACP streams prose without a phase marker, so real
* thoughts, progress narration, and the final answer are told apart by what the protocol does around them —
* never by their text content.
* @module
*/
/**
* Segments the prose updates of one turn. Message chunks buffer into the one open message run, and a run
* closes — and is classified — only when the protocol interrupts it:
*
* - a tool call or tool update emitted after it proves the run was progress narration (`commentary`);
* - a different explicit `messageId` proves the agent started a new message (`commentary`);
* - the turn settling with the run still open makes it the trailing answer (`answer`).
*
* Projection: `reasoning` and `commentary` both emit as `reasoning` events (commentary collapses per user
* decision 1A); only `answer` stays a `text` event. Classification here is unchanged.
*
* `agent_thought_chunk` never buffers and never splits a run: thoughts are reasoning wherever they appear,
* and a final answer may interleave text and thought blocks.
*/
var AcpTurnNarrative = class {
	run = [];
	runId;
	/** A thought streams immediately; an empty chunk emits nothing. */
	thought(text) {
		return text.length === 0 ? [] : [{
			channel: "reasoning",
			text
		}];
	}
	/**
	* Buffer one message chunk; when the chunk starts a new message, the interrupted run closes first and is
	* returned as commentary.
	* @param text - the chunk text; an empty chunk buffers nothing.
	* @param messageId - the chunk's `messageId`, when the agent sends one.
	*/
	message(text, messageId) {
		if (text.length === 0) return [];
		const closed = this.runId !== void 0 && messageId != null && messageId !== this.runId ? [this.closeRun("commentary")] : [];
		this.run.push(text);
		if (messageId != null) this.runId = messageId;
		return closed;
	}
	/** The open run was followed by a tool event, so it was narration; the run is closed either way. */
	toolInterrupt() {
		return this.run.length === 0 ? [] : [this.closeRun("commentary")];
	}
	/** The turn settled with this run still open, so it is the trailing answer, whatever the stop reason was. */
	settle() {
		return this.run.length === 0 ? [] : [this.closeRun("answer")];
	}
	/** Join the buffered chunks of the open run into one segment and start an empty run. */
	closeRun(channel) {
		const segment = {
			channel,
			text: this.run.join("")
		};
		this.run = [];
		this.runId = void 0;
		return segment;
	}
};
//#endregion
//#region lib/types/subagent-tracker.js
/** Settled dispatches kept beyond the active rows, matching the native engines' recent window. */
const RECENT_LIMIT = 8;
/** Longest child prompt or report text carried into the read-only child log. */
const CHILD_TEXT_CLIP = 64e3;
/** A `lody.task` epoch-seconds reading below this cannot be a real timestamp (before 2001-09). */
const MIN_EPOCH_SECONDS = 1e9;
/** Safe short engine-supplied names: letters, numbers, spaces, and a little punctuation. */
const SAFE_LABEL = /^[\p{L}\p{N}_.: -]{1,64}$/u;
function recordOf(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function text$1(value) {
	return typeof value === "string" && value.trim().length > 0 ? value : void 0;
}
function count$1(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : void 0;
}
/** Wire epoch-seconds (the adapter normalizes ISO and millisecond sources) onto epoch milliseconds. */
function epochMs(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < MIN_EPOCH_SECONDS) return void 0;
	return Math.floor(value * 1e3);
}
function label(value) {
	const candidate = text$1(value)?.trim();
	return candidate !== void 0 && SAFE_LABEL.test(candidate) ? candidate : void 0;
}
/** First non-blank line of a bounded text, for name candidates taken from prompts or titles. */
function firstLine(value) {
	const line = text$1(value)?.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
	return line === void 0 ? void 0 : line;
}
function clipped(textValue) {
	return textValue.length <= CHILD_TEXT_CLIP ? textValue : `${textValue.slice(0, CHILD_TEXT_CLIP)}…[已截断 ${textValue.length - CHILD_TEXT_CLIP} 字符]`;
}
function finished(status) {
	return status === "completed" || status === "failed" || status === "stopped";
}
/** The adapter's own dispatch badge: a result metadata record needs one recognized field. */
function isDispatchResult(value) {
	const record = recordOf(value);
	return record?.agentId !== void 0 || record?.tokens !== void 0;
}
/** The real brief handed to the child, from the dispatch input's own fields in adapter order. */
function childPromptOf(input) {
	const record = recordOf(input);
	const candidate = record === void 0 ? void 0 : text$1(record.prompt) ?? text$1(record.task) ?? text$1(record.description);
	return candidate === void 0 ? void 0 : clipped(candidate);
}
/** Strip the adapter's dispatch footer markers (`agentId:` line, `<usage>` blocks) from a result text. */
function cleanResultText(value) {
	return value.replace(/<usage>[\s\S]*?<\/usage>/gu, "").split(/\r?\n/u).filter((line) => !/^\s*agentId:\s*agent_[A-Za-z0-9-]+/u.test(line)).join("\n").trim();
}
/** The child's final report, from the terminal update's raw output or text content blocks. */
function resultTextOf(update) {
	const raw = update.rawOutput;
	if (typeof raw === "string") return cleanResultText(raw);
	const rawRecord = recordOf(raw);
	if (typeof rawRecord?.content === "string") return cleanResultText(rawRecord.content);
	const content = update.content;
	if (!Array.isArray(content)) return void 0;
	const parts = [];
	for (const item of content) {
		const block = recordOf(recordOf(item)?.content);
		if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) parts.push(block.text);
	}
	return parts.length > 0 ? cleanResultText(parts.join("\n")) : void 0;
}
/**
* Read-only subagent tracking for one ACP conversation. Feed every tool-call session update to
* {@link observe}; read the parent rows from {@link snapshot} and forward {@link subscribe} events
* to the host's subagent-session channel. Unknown update shapes, unmarked ordinary tools, and late
* updates of a settled dispatch are ignored, so tracking never breaks the turn stream.
*/
var AcpSubagents = class {
	now;
	onListenerError;
	dispatches = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	/**
	* @param now - clock for snapshot timestamps.
	* @param onListenerError - receives an observer failure; tracking continues regardless.
	*/
	constructor(now = Date.now, onListenerError) {
		this.now = now;
		this.onListenerError = onListenerError;
	}
	/** Active dispatches first, then the most recent settled ones, both in observation order. */
	snapshot() {
		const active = [];
		const recent = [];
		for (const [id, dispatch] of this.dispatches) {
			const row = {
				id,
				status: dispatch.status,
				...dispatch.name === void 0 ? {} : { name: dispatch.name },
				...dispatch.role === void 0 ? {} : { role: dispatch.role },
				...dispatch.startedAt === void 0 ? {} : { startedAt: dispatch.startedAt },
				...dispatch.finishedAt === void 0 ? {} : { finishedAt: dispatch.finishedAt },
				...dispatch.durationMs === void 0 ? {} : { durationMs: dispatch.durationMs },
				...dispatch.tokens === void 0 ? {} : { tokens: dispatch.tokens },
				...dispatch.background === void 0 ? {} : { background: dispatch.background }
			};
			(finished(dispatch.status) ? recent : active).push(row);
		}
		return [...active, ...recent];
	}
	/**
	* Subscribe to read-only child transcript events, delivered synchronously in protocol order.
	* @param listener - called for each child start, prompt, report text, and terminal event.
	* @returns an unsubscribe function; a released listener receives nothing further.
	*/
	subscribe(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	publish(event) {
		for (const listener of [...this.listeners]) try {
			listener(event);
		} catch (error) {
			this.onListenerError?.(error);
		}
	}
	/** Announce a dispatch before its first content, carrying only coarse metadata. */
	announce(id, dispatch) {
		if (dispatch.announced) return;
		dispatch.announced = true;
		this.publish({
			kind: "start",
			subagentId: id,
			...dispatch.name === void 0 ? {} : { name: dispatch.name },
			...dispatch.role === void 0 ? {} : { role: dispatch.role },
			...dispatch.startedAt === void 0 ? {} : { startedAt: dispatch.startedAt }
		});
	}
	/** Emit one observed prompt ahead of the dispatch's content; it never repeats within a flight. */
	emitPrompt(id, dispatch) {
		if (dispatch.promptSent || dispatch.prompt === void 0) return;
		dispatch.promptSent = true;
		this.publish({
			kind: "prompt",
			subagentId: id,
			text: dispatch.prompt
		});
	}
	/**
	* Feed one session update from the conversation's notification stream. Only `tool_call` and
	* `tool_call_update` notifications carrying a real dispatch marker are tracked; every other
	* update kind and every unmarked ordinary tool call is ignored.
	*/
	observe(update) {
		const record = recordOf(update);
		if (record === void 0) return;
		const kind = record.sessionUpdate;
		if (kind !== "tool_call" && kind !== "tool_call_update") return;
		const id = text$1(record.toolCallId);
		if (id === void 0) return;
		const meta = recordOf(record._meta);
		const task = recordOf(recordOf(meta?.lody)?.task);
		const badge = meta?.subagent;
		if (task?.kind !== "subagent" && badge !== true && !isDispatchResult(badge)) return;
		const known = this.dispatches.get(id);
		const created = known === void 0;
		const dispatch = known ?? {
			status: kind === "tool_call" ? "starting" : "running",
			announced: false,
			promptSent: false,
			answered: false,
			sealed: false
		};
		if (dispatch.sealed) return;
		const input = recordOf(record.rawInput);
		if (dispatch.name === void 0) dispatch.name = label(input?.description) ?? label(input?.name) ?? label(task?.description) ?? label(firstLine(record.title));
		if (dispatch.role === void 0) dispatch.role = label(input?.subagent_type) ?? label(input?.agent_type) ?? label(input?.subagentType);
		if (dispatch.prompt === void 0) dispatch.prompt = childPromptOf(input);
		if (recordOf(meta?.backgroundTask) !== void 0) dispatch.background = true;
		if (recordOf(badge)?.background === true) dispatch.background = true;
		const usage = recordOf(task?.usage);
		const tokens = count$1(recordOf(badge)?.tokens) ?? count$1(usage?.totalTokens);
		if (tokens !== void 0) dispatch.tokens = tokens;
		const reportedDuration = count$1(recordOf(badge)?.durationMs) ?? count$1(usage?.durationMs);
		if (reportedDuration !== void 0 && reportedDuration >= 0) dispatch.durationMs = reportedDuration;
		const status = dispatchStatus(meta, record.status, kind);
		if (status !== void 0) dispatch.status = status;
		if (dispatch.startedAt === void 0) dispatch.startedAt = epochMs(task?.startedAtEpochSeconds) ?? (created ? this.now() : void 0);
		const terminal = finished(dispatch.status);
		this.dispatches.delete(id);
		this.dispatches.set(id, dispatch);
		this.announce(id, dispatch);
		this.emitPrompt(id, dispatch);
		if (!terminal) return;
		if (!dispatch.answered) {
			const report = resultTextOf(record) ?? text$1(task?.summary);
			if (report !== void 0 && report.length > 0) {
				dispatch.answered = true;
				this.publish({
					kind: "text",
					subagentId: id,
					text: clipped(report),
					phase: "answer"
				});
			}
		}
		if (dispatch.finishedAt === void 0) dispatch.finishedAt = epochMs(task?.endedAtEpochSeconds) ?? this.now();
		if (dispatch.durationMs === void 0 && dispatch.startedAt !== void 0) dispatch.durationMs = Math.max(0, dispatch.finishedAt - dispatch.startedAt);
		dispatch.sealed = true;
		this.publish({
			kind: "end",
			subagentId: id,
			status: dispatch.status === "completed" ? "completed" : dispatch.status === "failed" ? "failed" : "stopped",
			finishedAt: dispatch.finishedAt,
			...dispatch.durationMs === void 0 ? {} : { durationMs: dispatch.durationMs },
			...dispatch.tokens === void 0 ? {} : { tokens: dispatch.tokens }
		});
		this.trim();
	}
	/**
	* The conversation's process or connection ended: every still-running dispatch is stopped and its
	* transcript is sealed. Settled dispatches keep their status.
	*/
	settle() {
		for (const [id, dispatch] of [...this.dispatches]) {
			if (finished(dispatch.status)) continue;
			dispatch.status = "stopped";
			dispatch.finishedAt = dispatch.finishedAt ?? this.now();
			if (dispatch.durationMs === void 0 && dispatch.startedAt !== void 0) dispatch.durationMs = Math.max(0, dispatch.finishedAt - dispatch.startedAt);
			this.announce(id, dispatch);
			this.emitPrompt(id, dispatch);
			dispatch.sealed = true;
			this.publish({
				kind: "end",
				subagentId: id,
				status: "stopped",
				finishedAt: dispatch.finishedAt,
				...dispatch.durationMs === void 0 ? {} : { durationMs: dispatch.durationMs }
			});
		}
	}
	/** Keep the recent window bounded; the oldest settled dispatch row drops out of the snapshot. */
	trim() {
		if (this.dispatches.size <= RECENT_LIMIT) return;
		const settled = [...this.dispatches].filter(([, dispatch]) => finished(dispatch.status));
		if (settled.length > RECENT_LIMIT) this.dispatches.delete(settled[0][0]);
	}
};
/** Map one dispatch update's status spellings onto the snapshot status; unknown spellings change nothing. */
function dispatchStatus(meta, wire, kind) {
	if (recordOf(meta?.backgroundTask)?.cancelled === true) return "stopped";
	const lodyStatus = recordOf(recordOf(meta?.lody)?.task)?.status;
	const fromTask = taskStatus(lodyStatus);
	if (fromTask !== void 0) return fromTask;
	if (typeof wire === "string") switch (wire) {
		case "pending": return "starting";
		case "in_progress": return "running";
		case "completed": return "completed";
		case "failed": return "failed";
	}
	return kind === "tool_call" ? "starting" : void 0;
}
function taskStatus(value) {
	switch (value) {
		case "pending": return "starting";
		case "in_progress": return "running";
		case "completed": return "completed";
		case "failed": return "failed";
		default: return;
	}
}
//#endregion
//#region lib/types/wire-stats.js
/**
* Per-step usage and timing for Kimi Code sessions, read from the CLI's own `wire.jsonl` event log.
* Kimi Code's ACP server omits `usage` on `session/prompt` and never sends `usage_update`; its local
* wire log still records every internal model request (`step.begin` / `step.end` loop events) with
* disjoint token buckets and first-token latency.
* @module
*/
function record$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function count(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function promptSide(usage) {
	return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
function sameUsage(left, right) {
	return left.inputTokens === right.inputTokens && left.outputTokens === right.outputTokens && (left.cacheReadTokens ?? 0) === (right.cacheReadTokens ?? 0) && (left.cacheWriteTokens ?? 0) === (right.cacheWriteTokens ?? 0) && left.totalTokens === right.totalTokens;
}
/**
* Convert Kimi's wire usage buckets (`inputOther` = uncached input, `inputCacheRead`,
* `inputCacheCreation`, `output`) into the host's disjoint `TokenUsage` shape.
* @param raw - raw `usage` object from a `step.end` event.
* @returns normalized usage, or undefined when required counters are absent or invalid.
*/
function wireStepUsage(raw) {
	if (!record$1(raw)) return void 0;
	const read = raw.inputCacheRead ?? 0;
	const write = raw.inputCacheCreation ?? 0;
	if (!count(raw.inputOther) || !count(raw.output) || !count(read) || !count(write)) return void 0;
	const totalTokens = raw.inputOther + read + write + raw.output;
	if (!count(totalTokens)) return void 0;
	return {
		inputTokens: raw.inputOther,
		outputTokens: raw.output,
		cacheReadTokens: read,
		cacheWriteTokens: write,
		totalTokens
	};
}
/**
* Reads one Kimi session's `wire.jsonl` incrementally per engine turn. Only steps whose `step.begin`
* appears after `beginTurn()`'s byte baseline are attributed to that turn; `drain()` waits for the
* trailing `step.end` lines that Kimi flushes after `session/prompt` has already answered.
*/
var KimiWireStats = class {
	homeDir;
	sessionId;
	file;
	readOffset = 0;
	pending = Buffer.alloc(0);
	begins = /* @__PURE__ */ new Map();
	order = [];
	steps = /* @__PURE__ */ new Map();
	completed = [];
	pendingUsage = /* @__PURE__ */ new Map();
	emitted = /* @__PURE__ */ new Set();
	measuredContext = false;
	deliveredCount = 0;
	contextTokensValue;
	initialized = false;
	turnOpen = false;
	turnDelivered = false;
	validSession;
	constructor(homeDir, sessionId) {
		this.homeDir = homeDir;
		this.sessionId = sessionId;
		this.validSession = sessionId.length > 0 && sessionId !== "." && sessionId !== ".." && !/[/\\]/u.test(sessionId);
	}
	/** Resolve the Kimi data home the same way the CLI does. */
	static defaultHomeDir() {
		const configured = process.env.KIMI_CODE_HOME?.trim();
		return configured ? configured : join(homedir(), ".kimi");
	}
	/**
	* Start a DSH turn. The first turn snapshots the current end of the wire log so pre-existing history is excluded.
	* Later turns first absorb any Kimi-initiated background notification cycles written after the previous DSH turn;
	* their settled steps are carried into this turn so their usage is not skipped by a new EOF baseline.
	*/
	beginTurn() {
		if (!this.initialized) {
			this.initialized = true;
			this.resetTurn();
			this.pending = Buffer.alloc(0);
			const file = this.resolveFile();
			this.readOffset = file === void 0 ? 0 : safeSize(file);
			this.readNew();
			return;
		}
		if (!this.turnDelivered) this.deliveredCount = this.completed.length;
		this.turnDelivered = false;
		const previousContext = this.contextTokensValue;
		const previousMeasured = this.measuredContext;
		this.readNew();
		this.emitPendingUsage();
		this.finalizeUnusedSteps();
		const carried = this.completed.slice(this.deliveredCount);
		const nextContext = this.contextTokensValue;
		const nextMeasured = this.measuredContext;
		const contextChanged = nextContext !== previousContext || nextMeasured !== previousMeasured;
		this.resetTurn();
		this.completed = [...carried];
		this.deliveredCount = 0;
		if (carried.length > 0 || contextChanged) {
			this.contextTokensValue = nextContext;
			this.measuredContext = nextMeasured;
		}
	}
	/** Mark the end of a DSH turn so later wire rows belong to Kimi background cycles, not this turn. */
	endTurn() {
		this.deliveredCount = this.completed.length;
		this.turnDelivered = true;
	}
	/** Clear per-turn bookkeeping while keeping the continuous wire read offset and partial line. */
	resetTurn() {
		this.begins = /* @__PURE__ */ new Map();
		this.order = [];
		this.steps = /* @__PURE__ */ new Map();
		this.completed = [];
		this.pendingUsage = /* @__PURE__ */ new Map();
		this.emitted = /* @__PURE__ */ new Set();
		this.measuredContext = false;
		this.deliveredCount = 0;
		this.contextTokensValue = void 0;
	}
	/** Kimi's latest measured context size from `token_counting.*` rows since `beginTurn` (or `drainNew`), cached in memory. */
	get contextTokens() {
		return this.contextTokensValue;
	}
	/**
	* Wait until Kimi has no open wire turn, absorbing background notification cycles that started after the previous
	* ACP prompt settled. Returns false on timeout or cancellation; the caller decides how to report that state.
	*/
	async waitForIdle(options = {}) {
		if (!this.validSession || !this.initialized) return true;
		const timeoutMs = options.timeoutMs ?? 30 * 6e4;
		const intervalMs = options.intervalMs ?? 100;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			this.readNew();
			this.emitPendingUsage();
			if (!this.turnOpen) return true;
			if (options.signal?.aborted) return false;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
		}
	}
	/** Read newly appended wire rows and return settled steps not yet returned by an earlier call. */
	drainNew() {
		if (!this.validSession) return [];
		this.readNew();
		this.emitPendingUsage();
		const fresh = this.completed.slice(this.deliveredCount);
		this.deliveredCount = this.completed.length;
		return fresh;
	}
	/**
	* Poll until every `step.begin` observed in this turn has its `step.end` and no partial line is
	* buffered, or the bounded timeout expires. Never rejects; partial results stay available.
	*/
	async drain(options = {}) {
		if (!this.validSession) return;
		const timeoutMs = options.timeoutMs ?? 2e3;
		const intervalMs = options.intervalMs ?? 40;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			this.readNew();
			if (this.settled() || options.signal?.aborted) return;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return;
			await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
		}
	}
	/** Current turn's settled steps in completion order plus their exact turn totals when complete. */
	summary() {
		this.emitPendingUsage();
		this.finalizeUnusedSteps();
		const steps = [...this.completed];
		if (steps.length === 0) return {
			steps,
			complete: false
		};
		let lastUsage;
		for (let index = steps.length - 1; index >= 0; index--) if (steps[index].usage !== void 0) {
			lastUsage = steps[index].usage;
			break;
		}
		if (!steps.every((step) => step.usage !== void 0)) return {
			steps,
			complete: false,
			...lastUsage === void 0 ? {} : { lastUsage }
		};
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		let cacheWriteTokens = 0;
		for (const usage of steps) {
			const u = usage.usage;
			inputTokens += u.inputTokens;
			outputTokens += u.outputTokens;
			cacheReadTokens += u.cacheReadTokens ?? 0;
			cacheWriteTokens += u.cacheWriteTokens ?? 0;
		}
		return {
			steps,
			complete: true,
			turnUsage: {
				inputTokens,
				outputTokens,
				cacheReadTokens,
				cacheWriteTokens,
				totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
			},
			...lastUsage === void 0 ? {} : { lastUsage }
		};
	}
	settled() {
		return this.order.length > 0 && this.pending.length === 0 && this.order.every((uuid) => this.steps.has(uuid));
	}
	/**
	* Kimi writes `usage.record` as soon as the model request settles, while `step.end` is delayed until its tools
	* finish. Publish the settled request now so long tool/subagent calls do not hide usage and context; a later
	* `step.end` only closes the step and never bills it twice.
	*/
	emitPendingUsage() {
		for (const uuid of this.order) {
			if (this.steps.has(uuid) || this.emitted.has(uuid)) continue;
			const pending = this.pendingUsage.get(uuid);
			const startedAt = this.begins.get(uuid);
			if (pending === void 0 || startedAt === void 0) continue;
			const step = {
				startedAt,
				completedAt: Math.max(startedAt, pending.completedAt),
				usage: pending.usage
			};
			this.pendingUsage.delete(uuid);
			this.emitted.add(uuid);
			this.completed.push(step);
		}
	}
	/** Emit steps whose `step.end` carried no usage and had no later `usage.record` by the time the turn settles. */
	finalizeUnusedSteps() {
		for (const uuid of this.order) {
			if (this.emitted.has(uuid)) continue;
			const step = this.steps.get(uuid);
			if (step === void 0) continue;
			this.emitted.add(uuid);
			this.pendingUsage.delete(uuid);
			this.completed.push(step);
		}
	}
	resolveFile() {
		if (!this.validSession) return void 0;
		if (this.file !== void 0 && existsSync(this.file)) return this.file;
		this.file = void 0;
		const sessionsRoot = join(this.homeDir, "sessions");
		let entries = [];
		try {
			entries = readdirSync(sessionsRoot);
		} catch {
			return;
		}
		for (const entry of entries) {
			const candidate = join(sessionsRoot, entry, this.sessionId, "agents", "main", "wire.jsonl");
			if (existsSync(candidate)) {
				this.file = candidate;
				return candidate;
			}
		}
	}
	readNew() {
		const file = this.resolveFile();
		if (file === void 0) return;
		let size;
		try {
			size = statSync(file).size;
		} catch {
			return;
		}
		if (size < this.readOffset) {
			this.readOffset = 0;
			this.pending = Buffer.alloc(0);
		}
		if (size === this.readOffset) return;
		const length = size - this.readOffset;
		let chunk;
		try {
			const fd = openSync(file, "r");
			try {
				const buf = Buffer.allocUnsafe(length);
				const bytes = readSync(fd, buf, 0, length, this.readOffset);
				chunk = buf.subarray(0, bytes);
			} finally {
				closeSync(fd);
			}
		} catch {
			return;
		}
		this.readOffset += chunk.length;
		const combined = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
		let lastNewline = -1;
		for (let index = combined.length - 1; index >= 0; index--) if (combined[index] === 10) {
			lastNewline = index;
			break;
		}
		if (lastNewline < 0) {
			this.pending = Buffer.from(combined);
			return;
		}
		this.pending = Buffer.from(combined.subarray(lastNewline + 1));
		for (const line of combined.subarray(0, lastNewline + 1).toString("utf8").split("\n")) if (line.trim().length > 0) this.consume(line);
	}
	consume(line) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!record$1(parsed)) return;
		if (parsed.type === "turn.prompt") {
			this.turnOpen = true;
			return;
		}
		if (parsed.type === "turn.ended" || parsed.type === "prompt.completed") {
			this.turnOpen = false;
			return;
		}
		if (parsed.type === "token_counting.measured" || parsed.type === "token_counting.turn_recorded" || parsed.type === "token_counting.rebased") {
			if (count(parsed.tokens)) {
				this.measuredContext = true;
				this.contextTokensValue = parsed.tokens;
			}
			return;
		}
		if (parsed.type === "usage.record") {
			const usage = wireStepUsage(parsed.usage);
			if (usage === void 0) return;
			const at = count(parsed.time) ? parsed.time : Date.now();
			const recentUsed = this.completed.at(-1);
			if (recentUsed?.usage !== void 0 && sameUsage(recentUsed.usage, usage) && Math.abs(at - recentUsed.completedAt) <= 100) return;
			const endedMissing = [...this.order].reverse().find((uuid) => !this.emitted.has(uuid) && this.steps.get(uuid)?.usage === void 0 && this.steps.has(uuid) && (this.begins.get(uuid) ?? Number.POSITIVE_INFINITY) <= at);
			if (endedMissing !== void 0) {
				const updated = {
					...this.steps.get(endedMissing),
					usage
				};
				this.steps.set(endedMissing, updated);
				this.emitted.add(endedMissing);
				this.completed.push(updated);
				if (!this.measuredContext) this.contextTokensValue = promptSide(usage);
				return;
			}
			const open = this.order.find((uuid) => !this.steps.has(uuid) && !this.emitted.has(uuid) && !this.pendingUsage.has(uuid) && (this.begins.get(uuid) ?? Number.POSITIVE_INFINITY) <= at);
			if (open === void 0) return;
			this.pendingUsage.set(open, {
				usage,
				completedAt: at
			});
			if (!this.measuredContext) this.contextTokensValue = promptSide(usage);
			return;
		}
		if (parsed.type !== "context.append_loop_event" || !record$1(parsed.event)) return;
		const event = parsed.event;
		if (typeof event.uuid !== "string" || event.uuid.length === 0) return;
		const uuid = event.uuid;
		const time = count(parsed.time) ? parsed.time : void 0;
		if (event.type === "step.begin") {
			if (time === void 0 || this.begins.has(uuid) || this.steps.has(uuid)) return;
			this.begins.set(uuid, time);
			this.order.push(uuid);
			return;
		}
		if (event.type !== "step.end") return;
		const startedAt = this.begins.get(uuid);
		if (startedAt === void 0) return;
		const completedAt = time !== void 0 && time >= startedAt ? time : startedAt;
		const pending = this.pendingUsage.get(uuid);
		const usage = wireStepUsage(event.usage) ?? pending?.usage;
		this.pendingUsage.delete(uuid);
		const latency = event.llmFirstTokenLatencyMs;
		const firstTokenAt = typeof latency === "number" && Number.isFinite(latency) && latency >= 0 ? Math.min(completedAt, startedAt + Math.round(latency)) : void 0;
		const step = {
			startedAt,
			...firstTokenAt === void 0 ? {} : { firstTokenAt },
			completedAt,
			...usage === void 0 ? {} : { usage }
		};
		if (this.steps.has(uuid)) return;
		this.steps.set(uuid, step);
		if (usage !== void 0 && !this.measuredContext) this.contextTokensValue = promptSide(usage);
		if (usage !== void 0 && !this.emitted.has(uuid)) {
			this.completed.push(step);
			this.emitted.add(uuid);
		}
	}
};
function safeSize(file) {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}
//#endregion
//#region lib/types/conversation.js
/**
* One Session's persistent ACP conversation: a long-lived agent process, one ACP session created or resumed when the
* conversation opens, and one `session/prompt` per engine turn.
* @module
*/
/**
* Engine failure raised inside the ACP process. Defined here so the row does not import
* `dsh-harness` at runtime; installed hosts load that plugin by file path.
*/
var AcpEngineError = class extends HarnessError {
	/**
	* @param message - names the failed stage and the safe next step.
	* @param code - `HARNESS_*` failure code.
	* @param options - standard `cause` chaining.
	*/
	constructor(message, code, options) {
		super(message, code, options);
		this.name = "AcpEngineError";
	}
};
/** JSON-RPC error code ACP agents return when a request needs authentication. */
const AUTH_REQUIRED_CODE = -32e3;
/** Longest engine error text carried into a failure message. */
const MAX_DETAIL_CHARS = 500;
/** Longest first-line failure summary carried in tool detail. */
const MAX_ERROR_SUMMARY_CHARS = 500;
const formSchema = z$1.object({
	type: z$1.literal("object").optional(),
	required: z$1.array(z$1.string()).nullish(),
	properties: z$1.record(z$1.string().min(1), z$1.object({
		type: z$1.enum([
			"string",
			"integer",
			"number",
			"boolean"
		]),
		title: z$1.string().nullish(),
		description: z$1.string().nullish(),
		enum: z$1.array(z$1.string().min(1)).nullish(),
		minimum: z$1.number().nullish(),
		maximum: z$1.number().nullish(),
		minLength: z$1.number().nullish(),
		maxLength: z$1.number().nullish(),
		format: z$1.null().optional(),
		pattern: z$1.null().optional(),
		oneOf: z$1.null().optional()
	}))
});
async function askForm(turn, message, schema) {
	const result = formSchema.safeParse(schema);
	if (!result.success || !turn.request.ask) return;
	const fields = Object.entries(result.data.properties);
	const required = new Set(result.data.required);
	if (!fields.length || fields.length > 32 || [...required].some((id) => !Object.hasOwn(result.data.properties, id))) return;
	const questions = fields.map(([id, field]) => {
		const options = field.type === "boolean" ? ["是", "否"] : field.enum;
		return {
			id,
			question: [
				message,
				field.title ?? id,
				field.description
			].filter(Boolean).join(" · "),
			...options?.length ? { options } : {}
		};
	});
	const answers = await turn.request.ask(questions);
	const content = /* @__PURE__ */ new Map();
	for (const [id, field] of fields) {
		const values = Object.hasOwn(answers, id) ? answers[id] : void 0;
		if (!values?.length && !required.has(id)) continue;
		if (!values || values.length !== 1 || typeof values[0] !== "string") return;
		const value = values[0];
		if (field.type === "string") {
			if (field.enum && !field.enum.includes(value) || [...value].length < (field.minLength ?? 0) || [...value].length > (field.maxLength ?? Infinity)) return;
			content.set(id, value);
		} else if (field.type === "boolean") {
			if (![
				"是",
				"否",
				"true",
				"false"
			].includes(value)) return;
			content.set(id, value === "是" || value === "true");
		} else {
			const number = Number(value);
			if (!value.trim() || !Number.isFinite(number) || field.type === "integer" && !Number.isSafeInteger(number) || number < (field.minimum ?? -Infinity) || number > (field.maximum ?? Infinity)) return;
			content.set(id, number);
		}
	}
	if (content.size) return Object.fromEntries(content);
}
function turnUsage(usage) {
	if (!usage) return;
	const { inputTokens, outputTokens, totalTokens } = usage;
	const read = usage.cachedReadTokens ?? 0;
	const write = usage.cachedWriteTokens ?? 0;
	const thought = usage.thoughtTokens ?? 0;
	if (![
		inputTokens,
		outputTokens,
		totalTokens,
		read,
		write,
		thought
	].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
	const extra = totalTokens - inputTokens - outputTokens;
	const cache = read + write;
	const separateCache = cache > 0 && (extra === cache || extra === cache + thought);
	const separateThought = extra - (separateCache ? cache : 0);
	if (separateThought !== 0 && separateThought !== thought) return;
	const input = inputTokens - (separateCache ? 0 : cache);
	const output = outputTokens + separateThought;
	if (input < 0 || thought > output) return;
	return {
		inputTokens: input,
		outputTokens: output,
		totalTokens,
		cacheReadTokens: read,
		cacheWriteTokens: write,
		...usage.thoughtTokens == null ? {} : { reasoningTokens: thought }
	};
}
function metaRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* Distinguish one model call from a multi-call turn aggregate. The aggregate sums every call's prompt and
* must never be published as the latest context reading. Besides Grok's `_meta.modelCalls > 1`, ZCode's
* `turnResult` (`_meta.zcode.usage`) and MiniMax Code's `_meta["minimax-code/turn"]` always sum the whole turn.
* @param response - settled `session/prompt` response.
* @returns the provider reading and whether it aggregates several model calls.
*/
function promptUsageReading(response) {
	if (response.usage != null) {
		const meta = response._meta;
		const zcode = metaRecord(meta) ? meta.zcode : void 0;
		const calls = (metaRecord(meta) && metaRecord(meta.usage) ? meta.usage : void 0)?.modelCalls ?? (metaRecord(meta) ? meta.modelCalls : void 0);
		const aggregated = metaRecord(zcode) && metaRecord(zcode.usage) || metaRecord(meta) && metaRecord(meta["minimax-code/turn"]) || typeof calls === "number" && Number.isSafeInteger(calls) && calls > 1;
		return {
			usage: response.usage,
			aggregated
		};
	}
	const meta = response._meta;
	if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return void 0;
	const nested = Reflect.get(meta, "usage");
	const raw = typeof nested === "object" && nested !== null && !Array.isArray(nested) ? nested : meta;
	if (typeof raw !== "object" || raw === null) return void 0;
	const number = (key) => {
		const value = Reflect.get(raw, key);
		return typeof value === "number" ? value : void 0;
	};
	const inputTokens = number("inputTokens");
	const outputTokens = number("outputTokens");
	const totalTokens = number("totalTokens");
	if (inputTokens === void 0 || outputTokens === void 0 || totalTokens === void 0) return void 0;
	const read = number("cachedReadTokens") ?? number("cached_read_tokens");
	const write = number("cachedWriteTokens") ?? number("cacheCreationTokens") ?? number("cached_write_tokens");
	const thought = number("thoughtTokens") ?? number("reasoningTokens");
	const modelCalls = number("modelCalls");
	return {
		aggregated: modelCalls !== void 0 && Number.isSafeInteger(modelCalls) && modelCalls > 1,
		usage: {
			inputTokens,
			outputTokens,
			totalTokens,
			...read === void 0 ? {} : { cachedReadTokens: read },
			...write === void 0 ? {} : { cachedWriteTokens: write },
			...thought === void 0 ? {} : { thoughtTokens: thought }
		}
	};
}
/** Some agents expose effort as a model variant instead of a separate configuration option. */
function variantFor(options, modelOption, effortOption, request) {
	if (request.reasoningEffort === void 0 || options?.some((option) => option.id === effortOption)) return void 0;
	const selector = options?.find((option) => option.id === modelOption);
	if (selector?.type !== "select") return void 0;
	const variant = `${request.model}-${request.reasoningEffort}`;
	return selector.options.some((item) => "options" in item ? item.options.some((entry) => entry.value === variant) : item.value === variant) ? variant : void 0;
}
/** Flatten the selectable string values of a select config option. */
function selectValues(option) {
	if (option?.type !== "select") return void 0;
	return option.options.flatMap((item) => "options" in item ? item.options.map((entry) => entry.value) : [item.value]);
}
/** Whether the snapshot advertises a config option with this id. */
function advertises(options, id) {
	return Array.isArray(options) && options.some((option) => option.id === id);
}
/** Check that an advertised option is a select and offers the exact target value. */
function advertisedIssue(options, id, value, isCatalogModel) {
	if (!Array.isArray(options)) return `advertised configOptions are missing; cannot verify option "${id}"`;
	const option = options.find((item) => item.id === id);
	if (option === void 0) return `option "${id}" was not advertised`;
	if (option.type !== "select") return `option "${id}" is not a select`;
	const values = selectValues(option);
	if (values === void 0 || !values.includes(value)) {
		if (values !== void 0 && isCatalogModel?.(value) === true) return void 0;
		return `option "${id}" does not offer "${value}"`;
	}
}
/** Check a CLI response's full snapshot echoes the exact target option value. */
function echoIssue(options, id, value) {
	if (!Array.isArray(options)) return `setting "${id}" returned no complete configOptions`;
	const option = options.find((item) => item.id === id);
	if (option === void 0) return `setting "${id}" returned configOptions without that option`;
	if (option.type !== "select") return `setting "${id}" returned a non-select option`;
	if (option.currentValue !== value) return `setting "${id}" returned currentValue "${String(option.currentValue)}", expected "${value}"`;
}
/** Bounded engine-provided text for a failure message. */
function detailOf(error) {
	const message = error instanceof Error ? error.message : String(error);
	return message.length <= MAX_DETAIL_CHARS ? message : `${message.slice(0, MAX_DETAIL_CHARS - 1)}…`;
}
/** Whether Kimi rejected a prompt because a notification/background turn still owns the session. */
function busyTurnError(error) {
	return /another turn is already in progress/iu.test(detailOf(error));
}
/** Exit facts as a short phrase. */
function exitText(outcome) {
	if (outcome === void 0) return "ended its protocol stream";
	return outcome.signal === null ? `exited with code ${String(outcome.exitCode)}` : `was terminated by ${outcome.signal}`;
}
/** Whether an ACP request failed because the agent needs authentication. */
function needsAuthentication(error) {
	if (typeof error !== "object" || error === null) return false;
	return Reflect.get(error, "code") === AUTH_REQUIRED_CODE;
}
/**
* Build the process argv: `args` with the model arguments inserted, placeholders replaced.
* @param spec - engine process settings.
* @param model - the Session's engine model id.
* @param effort - the Session's effort, when chosen; effort arguments are omitted otherwise.
* @returns the executable followed by its arguments.
*/
function conversationArgv(spec, model, effort) {
	const args = [...spec.args];
	if (spec.modelArgs !== void 0) {
		const inserted = [...spec.modelArgs.model.map((part) => part.replaceAll("{model}", model)), ...effort === void 0 ? [] : spec.modelArgs.effort.map((part) => part.replaceAll("{effort}", effort))];
		args.splice(spec.modelArgs.insertAt, 0, ...inserted);
	}
	return [spec.command, ...args];
}
/**
* Map an ACP stop reason to the turn outcome.
* @param reason - stop reason of `session/prompt`.
* @param displayName - engine name for the failure message.
* @returns the terminal outcome; an unknown future reason is a failure, never a completion.
*/
function stopOutcome(reason, displayName) {
	switch (reason) {
		case "end_turn":
		case "refusal": return { kind: "completed" };
		case "max_tokens": return { kind: "max-tokens" };
		case "cancelled": return { kind: "cancelled" };
		case "max_turn_requests": return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${displayName} reached its request limit for one turn.`
		};
		default: return {
			kind: "failed",
			code: "HARNESS_ENGINE_TURN_FAILED",
			message: `${displayName} ended the turn with stop reason "${String(reason)}".`
		};
	}
}
/** Per-turn tool call trackers; a finished turn drops both in-flight and terminal entries. */
const toolCallTrackers = /* @__PURE__ */ new WeakMap();
/** The tracker of one active turn. */
function toolCallTrackerOf(request) {
	let tracker = toolCallTrackers.get(request);
	if (tracker === void 0) {
		tracker = {
			calls: /* @__PURE__ */ new Map(),
			terminal: /* @__PURE__ */ new Set()
		};
		toolCallTrackers.set(request, tracker);
	}
	return tracker;
}
/**
* Drop the accumulated and terminal tool call facts of a turn whose prompt settled.
* @param request - the finished turn.
*/
function clearToolCallState(request) {
	toolCallTrackers.delete(request);
}
/** Whether a tool call already reached completed or failed during this turn; later updates for it are ignored. */
function isToolCallTerminal(request, toolCallId) {
	return toolCallTrackers.get(request)?.terminal.has(toolCallId) === true;
}
/** Per-turn narrative segmentation; a settled turn drops its tracker with the tool call state. */
const narratives = /* @__PURE__ */ new WeakMap();
/** The narrative segmentation of one active turn, created on first prose. */
function narrativeOf(request) {
	let narrative = narratives.get(request);
	if (narrative === void 0) {
		narrative = new AcpTurnNarrative();
		narratives.set(request, narrative);
	}
	return narrative;
}
/**
* Flush any prose that straggled in after settlement as answer text — turn output is never dropped — and
* drop the turn's narrative segmentation.
* @param request - the finished turn.
*/
function clearNarrativeState(request) {
	emitNarrative(request, narrativeOf(request).settle());
	narratives.delete(request);
}
/**
* Project one narrative segment onto the host contract. The trailing answer always stays a native `text`
* block (`phase:'answer'`) — genuine final-answer prose is never collapsed. Commentary — a message run the
* protocol interrupted with a tool event or a new message — is re-emitted as `reasoning`: ZCode-class agents
* stream thinking-like working notes through the message channel, and those notes must collapse into the
* reasoning block instead of rendering as answer body text (user decision 1A, superseding the old
* "never re-emit commentary as reasoning" rule for this adapter). {@link AcpTurnNarrative} still classifies
* the channels by protocol order; only this projection changed. The host's RoundWriter continues same-type
* blocks, so adjacent thought and commentary segments merge into one coherent reasoning block.
* @param segment - one classified prose segment.
* @returns the host event.
*/
function narrativeEvent(segment) {
	if (segment.channel === "answer") return {
		kind: "text",
		text: segment.text,
		phase: "answer"
	};
	return {
		kind: "reasoning",
		text: segment.text
	};
}
/** Emit classified prose segments onto the turn in order. */
function emitNarrative(request, segments) {
	for (const segment of segments) request.emit(narrativeEvent(segment));
}
/** Wrapper keys under which structured engine output nests its exit facts. */
const OUTPUT_WRAPPERS = [
	"result",
	"metadata",
	"meta",
	"_meta",
	"details",
	"structuredContent",
	"structured_content"
];
/** Find the first value `pick` accepts in structured raw output, including JSON-encoded strings and common wrapper objects. */
function structuredOutputValue(rawOutput, pick) {
	const visit = (value, depth) => {
		if (depth > 2 || typeof value !== "object" || value === null) return void 0;
		if (Array.isArray(value)) {
			for (const item of value) {
				const found = visit(item, depth + 1);
				if (found !== void 0) return found;
			}
			return;
		}
		const record = value;
		const direct = pick(record);
		if (direct !== void 0) return direct;
		for (const key of OUTPUT_WRAPPERS) {
			const found = visit(record[key], depth + 1);
			if (found !== void 0) return found;
		}
	};
	if (typeof rawOutput === "string") {
		const trimmed = rawOutput.trim();
		if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return void 0;
		try {
			return visit(JSON.parse(trimmed), 0);
		} catch {
			return;
		}
	}
	return visit(rawOutput, 0);
}
/** Explicit numeric `exitCode`/`exit_code` in structured raw output, never inferred from text. */
function exitCodeOf(rawOutput) {
	return structuredOutputValue(rawOutput, (record) => {
		for (const key of ["exitCode", "exit_code"]) {
			const value = record[key];
			if (typeof value === "number" && Number.isFinite(value)) return value;
		}
	});
}
/** Explicit `signal` in structured raw output. */
function signalOf(rawOutput) {
	return structuredOutputValue(rawOutput, (record) => typeof record.signal === "string" && record.signal.trim().length > 0 ? record.signal : void 0);
}
/** First non-empty trimmed line, bounded for a summary. */
function firstSummaryLine(text) {
	const line = text.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
	if (line === void 0) return void 0;
	return line.length <= MAX_ERROR_SUMMARY_CHARS ? line : `${line.slice(0, MAX_ERROR_SUMMARY_CHARS - 1)}…`;
}
/** A short stand-in for non-text tool content, so binary payloads never reach the card. */
function contentPlaceholder(block) {
	const described = (label, detail) => typeof detail === "string" && detail.length > 0 ? `[${label}: ${detail}]` : `[${label}]`;
	switch (block.type) {
		case "image":
		case "audio": return described(block.type, block.mimeType);
		case "resource_link": return described("resource_link", block.name ?? block.uri);
		case "resource": {
			const resource = block.resource;
			const details = typeof resource === "object" && resource !== null ? resource : void 0;
			return described("resource", details?.uri ?? details?.mimeType);
		}
		default: return typeof block.type === "string" && block.type.length > 0 ? `[${block.type}]` : void 0;
	}
}
/** Convert ACP content blocks into result text, native diffs, and referenced terminal ids. */
function contentFacts(content) {
	if (content === void 0) return {};
	const texts = [];
	const diffs = [];
	const terminalIds = [];
	for (const item of content) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item;
		if (entry.type === "content") {
			const block = entry.content;
			if (typeof block !== "object" || block === null) continue;
			const inner = block;
			if (inner.type === "text") {
				if (typeof inner.text === "string" && inner.text.length > 0) texts.push(inner.text);
			} else {
				const placeholder = contentPlaceholder(inner);
				if (placeholder !== void 0) texts.push(placeholder);
			}
		} else if (entry.type === "diff") {
			if (typeof entry.path !== "string" || entry.path.length === 0) continue;
			diffs.push({
				path: entry.path,
				oldText: typeof entry.oldText === "string" ? entry.oldText : null,
				newText: typeof entry.newText === "string" ? entry.newText : ""
			});
		} else if (entry.type === "terminal") {
			if (typeof entry.terminalId === "string" && entry.terminalId.length > 0 && !terminalIds.includes(entry.terminalId)) terminalIds.push(entry.terminalId);
		}
	}
	return {
		...texts.length > 0 ? { output: texts.join("\n") } : {},
		...diffs.length > 0 ? { diffs } : {},
		...terminalIds.length > 0 ? { terminalIds } : {}
	};
}
/** First-line failure summary from result text or structured raw output. */
function failureSummary(output, rawOutput) {
	if (output !== void 0) {
		const line = firstSummaryLine(output);
		if (line !== void 0) return line;
	}
	if (typeof rawOutput === "string") return firstSummaryLine(rawOutput);
	if (rawOutput === void 0 || rawOutput === null) return void 0;
	if (typeof rawOutput === "object" && !Array.isArray(rawOutput)) {
		const record = rawOutput;
		for (const key of [
			"error",
			"message",
			"stderr",
			"output",
			"text",
			"reason",
			"detail"
		]) {
			const candidate = record[key];
			const nested = key === "error" && typeof candidate === "object" && candidate !== null ? Reflect.get(candidate, "message") : void 0;
			const text = typeof candidate === "string" ? candidate : typeof nested === "string" ? nested : void 0;
			const line = text === void 0 ? void 0 : firstSummaryLine(text);
			if (line !== void 0) return line;
		}
	}
	try {
		const serialized = JSON.stringify(rawOutput);
		return serialized === void 0 ? void 0 : firstSummaryLine(serialized);
	} catch {
		return;
	}
}
/** Apply explicit fields of one ACP tool call or update onto its accumulated state; omitted fields keep their prior value. */
function accumulateToolCall(state, update) {
	if (typeof update.title === "string" && update.title.length > 0) state.title = update.title;
	if (typeof update.kind === "string" && update.kind.length > 0) state.kind = update.kind;
	if (typeof update.name === "string" && update.name.trim().length > 0) state.name = update.name;
	if (update.status !== void 0 && update.status !== null) state.status = update.status;
	if (update.rawInput !== void 0) state.rawInput = update.rawInput;
	if (update.rawOutput !== void 0) state.rawOutput = update.rawOutput;
	if (Array.isArray(update.content)) state.content = update.content;
	if (Array.isArray(update.locations)) state.locations = update.locations;
}
/** Build the current complete detail snapshot from accumulated call state, omitting absent facts. */
function toolDetailOf(state, status) {
	const content = contentFacts(state.content);
	const rawOutput = state.rawOutput === null ? void 0 : state.rawOutput;
	const detail = {};
	if (state.name !== void 0) detail.name = state.name;
	if (state.rawInput !== void 0 && state.rawInput !== null) detail.input = state.rawInput;
	if (content.output !== void 0) detail.output = content.output;
	if (rawOutput !== void 0) {
		detail.rawOutput = rawOutput;
		const exitCode = exitCodeOf(rawOutput);
		if (exitCode !== void 0) detail.exitCode = exitCode;
		const signal = signalOf(rawOutput);
		if (signal !== void 0) detail.signal = signal;
	}
	if (content.diffs !== void 0) detail.diffs = content.diffs;
	if (state.locations !== void 0) {
		const locations = [];
		for (const location of state.locations) {
			if (typeof location?.path !== "string" || location.path.length === 0) continue;
			locations.push({
				path: location.path,
				...typeof location.line === "number" && Number.isFinite(location.line) ? { line: location.line } : {}
			});
		}
		if (locations.length > 0) detail.locations = locations;
	}
	const base = state.title ?? state.kind;
	const terminal = content.terminalIds === void 0 ? void 0 : `终端 ${content.terminalIds.join(", ")}`;
	const description = base !== void 0 && terminal !== void 0 ? `${base} · ${terminal}` : base ?? terminal;
	if (description !== void 0) detail.description = description;
	if (status === "failed") {
		const error = failureSummary(content.output, rawOutput);
		if (error !== void 0) detail.error = error;
	}
	return Object.keys(detail).length > 0 ? detail : void 0;
}
/**
* Forward one session update of the active turn as an engine event.
*
* Prose is classified by protocol order, never by content: message chunks buffer into the turn's one open
* message run (`AcpTurnNarrative`) and become the answer only when the turn settles with the run still open.
* Thoughts stream as reasoning immediately; narration flushed ahead of a tool event keeps the protocol order
* and is itself emitted as reasoning (collapsed, per user decision 1A), so only the trailing answer renders
* as body text.
* @param update - the ACP session update.
* @param request - the active turn.
*/
function forwardUpdate(update, request) {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			if (update.content.type === "text") emitNarrative(request, narrativeOf(request).message(update.content.text, update.messageId));
			return;
		case "agent_thought_chunk":
			if (update.content.type === "text") emitNarrative(request, narrativeOf(request).thought(update.content.text));
			return;
		case "tool_call": {
			const tracker = toolCallTrackerOf(request);
			if (tracker.terminal.has(update.toolCallId)) return;
			const state = tracker.calls.get(update.toolCallId) ?? {};
			accumulateToolCall(state, update);
			const status = update.status ?? "pending";
			state.status = status;
			const detail = toolDetailOf(state, status);
			emitNarrative(request, narrativeOf(request).toolInterrupt());
			request.emit({
				kind: "tool",
				callId: update.toolCallId,
				title: update.title,
				...update.kind === void 0 ? {} : { toolKind: update.kind },
				status,
				...detail === void 0 ? {} : { detail }
			});
			if (status === "completed" || status === "failed") {
				tracker.calls.delete(update.toolCallId);
				tracker.terminal.add(update.toolCallId);
			} else tracker.calls.set(update.toolCallId, state);
			return;
		}
		case "tool_call_update": {
			const tracker = toolCallTrackerOf(request);
			if (tracker.terminal.has(update.toolCallId)) return;
			if (!(update.status != null || update.title != null || update.name != null || update.kind != null || update.content !== void 0 && update.content !== null || update.locations !== void 0 && update.locations !== null || update.rawInput !== void 0 || update.rawOutput !== void 0)) return;
			const state = tracker.calls.get(update.toolCallId) ?? {};
			accumulateToolCall(state, update);
			const status = update.status ?? state.status ?? "in_progress";
			state.status = status;
			const detail = toolDetailOf(state, status);
			emitNarrative(request, narrativeOf(request).toolInterrupt());
			request.emit({
				kind: "tool",
				callId: update.toolCallId,
				title: update.title ?? "",
				...update.kind === void 0 || update.kind === null ? {} : { toolKind: update.kind },
				status,
				...detail === void 0 ? {} : { detail }
			});
			if (status === "completed" || status === "failed") {
				tracker.calls.delete(update.toolCallId);
				tracker.terminal.add(update.toolCallId);
			} else tracker.calls.set(update.toolCallId, state);
			return;
		}
		default: return;
	}
}
/**
* Open a Session's ACP conversation: start the agent process, initialize, create or resume the ACP session, and
* apply the model. A failure releases the process before rejecting.
* @param spec - engine process and protocol settings.
* @param request - Session, model, directory, environment, recorded conversation, and cancellation.
* @returns the live conversation.
*/
async function openAcpConversation(spec, request) {
	request.signal.throwIfAborted();
	let child;
	try {
		child = spec.spawn({
			argv: conversationArgv(spec, request.model, request.reasoningEffort),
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
		throw new AcpEngineError(`${spec.displayName} could not start: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
	}
	/* v8 ignore next 3 -- piped dispositions expose both streams by the subprocess contract. */
	if (child.stdin === void 0 || child.stdout === void 0) throw new AcpEngineError(`${spec.displayName} started without protocol streams`, "HARNESS_ENGINE_START_FAILED");
	let outcome;
	const exited = child.done.then((value) => {
		outcome = value;
	}, (error) => {
		spec.warn(`${spec.displayName} process failed`, error);
	});
	let sessionId;
	let loading = false;
	let active;
	const executions = /* @__PURE__ */ new Set();
	let plan;
	let planId;
	let supportsCompact = false;
	let controlling = false;
	let modes = [];
	let mode;
	let modeConfig;
	let advertisedOptions;
	let modelReceipt;
	const recordModelReceipt = (receipt) => {
		modelReceipt = receipt;
		try {
			spec.onModelReceipt?.(receipt);
		} catch (error) {
			spec.warn(`${spec.displayName} model receipt observer failed`, error);
		}
	};
	let sessionCost = request.resume ? void 0 : 0;
	const subagents = new AcpSubagents();
	const receiveModes = (options, legacy) => {
		const selector = options?.find((option) => option.category === "mode" && option.type === "select");
		if (selector?.type === "select") {
			mode = selector.currentValue;
			modes = selector.options.flatMap((item) => "options" in item ? item.options.map((entry) => entry.value) : [item.value]);
			modeConfig = selector.id;
		} else if (legacy) {
			mode = legacy.currentModeId;
			modes = legacy.availableModes.map((item) => item.id);
			modeConfig = void 0;
		}
	};
	let occupancy;
	let lastPromptUsed;
	let wireStats;
	/** Whether the agent advertised image content in `session/prompt`. */
	let acceptsImages = false;
	const answer = async (params) => {
		const turn = active;
		if (turn === void 0 || turn.request.signal.aborted || params.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
		const call = params.toolCall;
		const decision = await turn.request.decide({
			toolName: call.name ?? call.kind ?? "tool",
			title: call.title ?? call.toolCallId
		});
		if (turn !== active || turn.request.signal.aborted) return { outcome: { outcome: "cancelled" } };
		const preferred = decision === "allow" ? "allow_once" : "reject_once";
		const option = params.options.find((candidate) => candidate.kind === preferred);
		return option === void 0 ? { outcome: { outcome: "cancelled" } } : { outcome: {
			outcome: "selected",
			optionId: option.optionId
		} };
	};
	const connection = client({ name: "deepseek-harness" }).onNotification(methods.client.session.update, ({ params }) => {
		const turn = active;
		if (loading || params.sessionId !== sessionId) return Promise.resolve();
		const update = params.update;
		if (update.sessionUpdate === "available_commands_update") supportsCompact = update.availableCommands.some((command) => command.name === "compact" || command.name === "/compact");
		if (update.sessionUpdate === "plan_removed" && update.planId === planId) plan = void 0;
		if (update.sessionUpdate === "plan" || update.sessionUpdate === "plan_update") {
			const value = update.sessionUpdate === "plan" ? update : update.plan;
			planId = "planId" in value ? value.planId : void 0;
			plan = "entries" in value ? value.entries.map((entry) => {
				return (entry.status === "completed" ? "已完成" : entry.status === "in_progress" ? "进行中" : "待处理") + " · " + entry.content;
			}) : value.type === "markdown" ? [value.content] : void 0;
		}
		if (update.sessionUpdate === "current_mode_update") mode = update.currentModeId;
		if (update.sessionUpdate === "config_option_update") {
			advertisedOptions = update.configOptions;
			receiveModes(update.configOptions);
		}
		if (update.sessionUpdate === "usage_update") {
			if (Number.isSafeInteger(update.used) && update.used >= 0) {
				const size = Number.isSafeInteger(update.size) && update.size > 0 && update.size !== spec.placeholderContextWindow ? update.size : occupancy?.size;
				occupancy = {
					used: update.used,
					size
				};
			}
			const cost = update.cost;
			if (cost?.currency === "USD" && Number.isFinite(cost.amount) && cost.amount >= 0) {
				if (turn && sessionCost !== void 0 && cost.amount >= sessionCost) turn.costUsd = (turn.costUsd ?? 0) + (cost.amount - sessionCost);
				sessionCost = cost.amount;
			}
			return Promise.resolve();
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (turn !== void 0 && isToolCallTerminal(turn.request, update.toolCallId)) return Promise.resolve();
			if (update.status === "completed" || update.status === "failed") executions.delete(update.toolCallId);
			else if (turn !== void 0 && update.kind === "execute") executions.add(update.toolCallId);
			subagents.observe(update);
		}
		if (turn !== void 0) forwardUpdate(update, turn.request);
		return Promise.resolve();
	}).onRequest(methods.client.session.requestPermission, ({ params }) => answer(params)).onRequest(methods.client.elicitation.create, async ({ params }) => {
		const turn = active;
		if (!turn || turn.request.signal.aborted || params.mode !== "form" || !("sessionId" in params) || sessionId !== params.sessionId || !("requestedSchema" in params)) return { action: "decline" };
		const content = await askForm(turn, params.message, params.requestedSchema).catch(() => void 0);
		return content && turn === active && !turn.request.signal.aborted ? {
			action: "accept",
			content
		} : { action: "decline" };
	}).connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
	const agent = connection.agent;
	let disposal;
	const close = () => disposal ??= (async () => {
		subagents.settle();
		connection.close();
		child.stdin?.end();
		let quiescent = false;
		try {
			quiescent = await child.waitForExit(AbortSignal.timeout(spec.disposeEofGraceMs));
		} catch (error) {
			spec.warn(`${spec.displayName} exit observation failed`, error);
		}
		if (!quiescent) {
			child.terminate();
			await child.waitForExit();
		}
	})();
	const closed = Promise.race([exited, connection.closed.then(() => void 0, () => void 0)]);
	/** Bound one startup request by the startup timeout, the caller's cancellation, and process exit. */
	const during = async (operation, stage) => {
		const bound = AbortSignal.any([request.signal, AbortSignal.timeout(spec.startTimeoutMs)]);
		const stopped = Promise.withResolvers();
		const onAbort = () => {
			stopped.reject(bound.reason);
		};
		bound.addEventListener("abort", onAbort, { once: true });
		if (bound.aborted) onAbort();
		const ended = closed.then(() => {
			throw new Error(`${spec.displayName} ${exitText(outcome)}`);
		});
		stopped.promise.catch(() => {});
		ended.catch(() => {});
		try {
			return await Promise.race([
				operation,
				stopped.promise,
				ended
			]);
		} catch (error) {
			if (error instanceof AcpEngineError) throw error;
			request.signal.throwIfAborted();
			if (bound.aborted) throw new AcpEngineError(`${spec.displayName} did not finish ${stage} within ${spec.startTimeoutMs} ms.`, "HARNESS_ENGINE_START_FAILED", { cause: error });
			throw new AcpEngineError(`${spec.displayName} failed during ${stage}: ${detailOf(error)}`, "HARNESS_ENGINE_START_FAILED", { cause: error });
		} finally {
			bound.removeEventListener("abort", onAbort);
		}
	};
	/** Run one session request, authenticating once when the agent requires it. */
	const authenticated = async (operation, stage) => {
		try {
			return await during(operation(), stage);
		} catch (error) {
			if (!needsAuthentication(error instanceof AcpEngineError ? error.cause : error)) throw error;
			const method = spec.authenticate;
			if (method === void 0) throw new AcpEngineError(`${spec.displayName} requires sign-in; sign in with its CLI, then send the message again.`, "HARNESS_ENGINE_AUTH_REQUIRED", { cause: error });
			try {
				await during(agent.request(methods.agent.authenticate, { methodId: method.methodId }), "authentication");
			} catch (authError) {
				throw new AcpEngineError(`${spec.displayName} sign-in with method "${method.methodId}" failed; sign in with its CLI, then send the message again.`, "HARNESS_ENGINE_AUTH_REQUIRED", { cause: authError });
			}
			return during(operation(), stage);
		}
	};
	/** Forward an ACP `models` catalog without letting an observer break the conversation. */
	const reportModels = (result) => {
		if (result === null || typeof result !== "object") return;
		const models = Reflect.get(result, "models");
		if (models === void 0) return;
		try {
			spec.onModels?.(models);
		} catch (error) {
			spec.warn(`${spec.displayName} model catalog observer failed`, error);
		}
	};
	const resumeSession = async (initialized, id) => {
		const capabilities = initialized.agentCapabilities;
		const failures = [];
		for (const method of spec.resume) {
			if (method === "resume" && (capabilities?.sessionCapabilities?.resume ?? null) === null) continue;
			if (method === "load" && capabilities?.loadSession !== true) continue;
			try {
				if (method === "resume") {
					const result = await authenticated(() => agent.request(methods.agent.session.resume, {
						sessionId: id,
						cwd: request.cwd,
						mcpServers
					}), "session resume");
					advertisedOptions = result.configOptions ?? null;
					receiveModes(result.configOptions, result.modes);
					reportModels(result);
					return result.configOptions;
				} else {
					loading = true;
					try {
						const result = await authenticated(() => agent.request(methods.agent.session.load, {
							sessionId: id,
							cwd: request.cwd,
							mcpServers
						}), "session load");
						advertisedOptions = result?.configOptions ?? null;
						receiveModes(result?.configOptions, result?.modes);
						reportModels(result);
						return result?.configOptions;
					} finally {
						loading = false;
					}
				}
			} catch (error) {
				if (error instanceof AcpEngineError && error.code === "HARNESS_ENGINE_AUTH_REQUIRED") throw error;
				request.signal.throwIfAborted();
				failures.push(error);
			}
		}
		throw new AcpEngineError(failures.length === 0 ? `${spec.displayName} supports none of the configured resume methods (${spec.resume.join(", ")}); this session's conversation cannot continue. Start a new session.` : `${spec.displayName} could not resume this session's conversation: ${detailOf(failures.at(-1))}. Start a new session.`, "HARNESS_ENGINE_SESSION_LOST", { cause: failures.at(-1) });
	};
	const mcpServers = (request.mcpServers ?? []).map((server) => {
		const url = new URL(server.url);
		const headers = Object.entries(server.headers ?? {}).map(([name, value]) => ({
			name,
			value
		}));
		if (headers.some((h) => h.name.toLowerCase() === "authorization")) url.searchParams.delete("token");
		return {
			type: "http",
			name: server.name,
			url: url.href,
			headers
		};
	});
	try {
		const initialized = await during(agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: { elicitation: { form: {} } }
		}), "initialization");
		acceptsImages = initialized.agentCapabilities?.promptCapabilities?.image === true;
		if (request.resume === void 0) {
			const created = await authenticated(() => agent.request(methods.agent.session.new, {
				cwd: request.cwd,
				mcpServers
			}), "session creation");
			const id = Reflect.get(created, "sessionId");
			if (typeof id !== "string" || id.length === 0) throw new AcpEngineError(`${spec.displayName} created a session without an id.`, "HARNESS_ENGINE_START_FAILED");
			sessionId = id;
			advertisedOptions = created.configOptions ?? null;
			receiveModes(created.configOptions, created.modes);
			reportModels(created);
		} else {
			await resumeSession(initialized, request.resume.externalSessionId);
			sessionId = request.resume.externalSessionId;
		}
		const selectionError = (detail) => {
			throw new AcpEngineError(`${spec.displayName} model selection failed: ${detail}`, "HARNESS_ENGINE_START_FAILED");
		};
		const advertised = advertisedOptions;
		const selector = spec.discoverModel ? advertised?.find((o) => o.category === "model" || o.id === "model") : void 0;
		const options = spec.configOptions ?? (selector ? {
			model: selector.id,
			effort: void 0
		} : void 0);
		const current = sessionId;
		const modelViaArgv = spec.modelArgs !== void 0 && spec.modelArgs.model.length > 0;
		const effortViaArgv = spec.modelArgs !== void 0 && spec.modelArgs.effort.length > 0 && request.reasoningEffort !== void 0;
		const variant = options?.model === void 0 ? void 0 : variantFor(advertised, options.model, options.effort, request);
		let modelPlan;
		let effortPlan;
		if (options?.model !== void 0) {
			const value = variant ?? request.model;
			const issue = advertisedIssue(advertised, options.model, value, spec.isCatalogModel);
			if (issue !== void 0) selectionError(`model: ${issue}`);
			modelPlan = {
				id: options.model,
				value
			};
		} else if (spec.discoverModel) selectionError("no model selector (category \"model\" or id \"model\") was advertised");
		else if (!modelViaArgv) selectionError("no model selector or model arguments are configured");
		if (request.reasoningEffort !== void 0 && variant === void 0) {
			if (options?.effort !== void 0) if (modelPlan === void 0 && !advertises(advertised, options.effort)) spec.warn(`${spec.displayName} ignored the requested effort "${request.reasoningEffort}"`, `no "${options.effort}" option advertised`);
			else {
				if (modelPlan === void 0) {
					const issue = advertisedIssue(advertised, options.effort, request.reasoningEffort);
					if (issue !== void 0) selectionError(`effort: ${issue}`);
				}
				effortPlan = {
					id: options.effort,
					value: request.reasoningEffort
				};
			}
			else if (!effortViaArgv) selectionError(`no effort selector or matching model variant was advertised for "${request.reasoningEffort}"`);
		}
		let acceptedPlan = {
			transport: modelPlan === void 0 ? "argv" : "config",
			...modelPlan === void 0 ? { modelValue: request.model } : {
				modelOptionId: modelPlan.id,
				modelValue: modelPlan.value
			},
			...effortPlan === void 0 ? {} : {
				effortOptionId: effortPlan.id,
				effortValue: effortPlan.value
			}
		};
		const baseReceipt = {
			provider: request.provider,
			requested: {
				model: request.model,
				...request.reasoningEffort === void 0 ? {} : { reasoningEffort: request.reasoningEffort }
			},
			accepted: acceptedPlan,
			completed: null,
			upstreamConfirmed: false
		};
		recordModelReceipt(baseReceipt);
		let completedPlan = null;
		if (modelPlan !== void 0) {
			const result = await during(agent.request(methods.agent.session.setConfigOption, {
				sessionId: current,
				configId: modelPlan.id,
				value: modelPlan.value
			}), `model selection (${modelPlan.value})`);
			const modelIssue = echoIssue(result.configOptions, modelPlan.id, modelPlan.value);
			if (modelIssue !== void 0) selectionError(`model: ${modelIssue}`);
			advertisedOptions = result.configOptions;
			receiveModes(result.configOptions);
			if (effortPlan !== void 0) {
				const effortId = effortPlan.id;
				if (!advertises(advertisedOptions, effortId)) {
					effortPlan = void 0;
					acceptedPlan = {
						transport: "config",
						modelOptionId: modelPlan.id,
						modelValue: modelPlan.value
					};
					spec.warn(`${spec.displayName} ignored the requested effort "${request.reasoningEffort}"`, `no "${effortId}" option advertised for ${modelPlan.value}`);
				} else {
					const offeredEffortIssue = advertisedIssue(advertisedOptions, effortPlan.id, effortPlan.value);
					if (offeredEffortIssue !== void 0) selectionError(`effort: ${offeredEffortIssue}`);
					const effortResult = await during(agent.request(methods.agent.session.setConfigOption, {
						sessionId: current,
						configId: effortPlan.id,
						value: effortPlan.value
					}), `effort selection (${effortPlan.value})`);
					const modelAfterEffort = echoIssue(effortResult.configOptions, modelPlan.id, modelPlan.value);
					if (modelAfterEffort !== void 0) selectionError(`model after effort: ${modelAfterEffort}`);
					const effortIssue = echoIssue(effortResult.configOptions, effortPlan.id, effortPlan.value);
					if (effortIssue !== void 0) selectionError(`effort: ${effortIssue}`);
					advertisedOptions = effortResult.configOptions;
					receiveModes(effortResult.configOptions);
				}
			}
			completedPlan = {
				...acceptedPlan,
				transport: "config"
			};
		} else if (effortPlan !== void 0) {
			const result = await during(agent.request(methods.agent.session.setConfigOption, {
				sessionId: current,
				configId: effortPlan.id,
				value: effortPlan.value
			}), `effort selection (${effortPlan.value})`);
			const effortIssue = echoIssue(result.configOptions, effortPlan.id, effortPlan.value);
			if (effortIssue !== void 0) selectionError(`effort: ${effortIssue}`);
			advertisedOptions = result.configOptions;
			receiveModes(result.configOptions);
			completedPlan = {
				...acceptedPlan,
				transport: "argv"
			};
		}
		if (completedPlan !== null) recordModelReceipt({
			...baseReceipt,
			accepted: acceptedPlan,
			completed: completedPlan
		});
		if (spec.modelsFromAcpConfigOptions === true && Array.isArray(advertisedOptions)) try {
			spec.onModels?.({ configOptions: advertisedOptions });
		} catch (error) {
			spec.warn(`${spec.displayName} model catalog observer failed`, error);
		}
	} catch (error) {
		try {
			await close();
		} catch (closeError) {
			spec.warn(`${spec.displayName} startup cleanup failed`, closeError);
		}
		throw error;
	}
	let pendingInstructions = request.resume === void 0 ? request.instructions : void 0;
	const externalSessionId = sessionId;
	const control = async (action) => {
		if (active || disposal || controlling) throw new Error("会话正在处理其他请求");
		controlling = true;
		const timer = setTimeout(() => {
			close();
		}, spec.startTimeoutMs);
		try {
			await Promise.race([action(), closed.then(() => {
				throw new Error("引擎连接已断开");
			})]);
		} finally {
			clearTimeout(timer);
			controlling = false;
		}
	};
	const compact = () => control(async () => {
		const tracker = spec.wireStats === true && sessionId !== void 0 ? wireStats ??= new KimiWireStats(spec.wireStatsHomeDir ?? KimiWireStats.defaultHomeDir(), sessionId) : void 0;
		tracker?.beginTurn();
		try {
			if ((await agent.request(methods.agent.session.prompt, {
				sessionId: externalSessionId,
				prompt: [{
					type: "text",
					text: "/compact"
				}]
			})).stopReason !== "end_turn") throw new Error("会话压缩未完成");
			if (tracker !== void 0) try {
				const deadline = Date.now() + 800;
				tracker.drainNew();
				while (tracker.contextTokens === void 0 && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 40));
					tracker.drainNew();
				}
				const usage = tracker.summary().lastUsage;
				if (usage !== void 0) lastPromptUsed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
			} catch (error) {
				spec.warn(`${spec.displayName} compact wire statistics collection failed`, error);
			}
		} finally {
			tracker?.endTurn();
		}
	});
	const setMode = async (value) => {
		if (active || disposal || !modes.includes(value)) throw new Error("当前无法切换到此模式");
		if (modeConfig !== void 0) {
			const result = await agent.request(methods.agent.session.setConfigOption, {
				sessionId: externalSessionId,
				configId: modeConfig,
				value
			});
			mode = value;
			if (Array.isArray(result.configOptions)) advertisedOptions = result.configOptions;
			receiveModes(result.configOptions);
		} else {
			await agent.request(methods.agent.session.setMode, {
				sessionId: externalSessionId,
				modeId: value
			});
			mode = value;
		}
	};
	return Object.defineProperties({
		externalSessionId,
		get plan() {
			return plan;
		},
		get mode() {
			return mode;
		},
		get modes() {
			return modes;
		},
		get childCount() {
			return executions.size;
		},
		get subagents() {
			return subagents.snapshot();
		},
		observeSubagentSessions: (listener) => subagents.subscribe(listener),
		get contextUsed() {
			return wireStats?.contextTokens ?? occupancy?.used ?? lastPromptUsed;
		},
		get contextWindow() {
			return occupancy?.size;
		},
		get modelReceipt() {
			return modelReceipt;
		},
		closed,
		close,
		turn: async (turn) => {
			if (active || controlling) return {
				kind: "failed",
				code: "HARNESS_ENGINE_TURN_FAILED",
				message: "会话正在处理其他请求，请稍后再试"
			};
			if (disposal !== void 0 || connection.signal.aborted) return {
				kind: "failed",
				code: "HARNESS_ENGINE_TURN_FAILED",
				message: `${spec.displayName} ${exitText(outcome)} before the turn started.`
			};
			if (turn.signal.aborted) return { kind: "cancelled" };
			const cancelled = Promise.withResolvers();
			let timer;
			let wireTimer;
			let trackerActive = false;
			let listening = false;
			const onAbort = () => {
				agent.notify(methods.agent.session.cancel, { sessionId: externalSessionId }).catch((error) => {
					spec.warn(`${spec.displayName} cancel notification failed`, error);
				});
				timer = setTimeout(() => {
					cancelled.resolve("cancel-timeout");
				}, spec.cancelGraceMs);
			};
			try {
				const tracker = spec.wireStats === true && sessionId !== void 0 ? wireStats ??= new KimiWireStats(spec.wireStatsHomeDir ?? KimiWireStats.defaultHomeDir(), sessionId) : void 0;
				if (tracker !== void 0) {
					const idle = await tracker.waitForIdle({
						timeoutMs: spec.wireBackgroundWaitMs ?? 30 * 6e4,
						intervalMs: spec.wireBackgroundPollMs ?? 100,
						signal: turn.signal
					});
					if (turn.signal.aborted) return { kind: "cancelled" };
					if (!idle) return {
						kind: "failed",
						code: "HARNESS_ENGINE_TURN_FAILED",
						message: `${spec.displayName} is still processing a background task; wait for it to finish, then send the message again.`
					};
				}
				tracker?.beginTurn();
				trackerActive = tracker !== void 0;
				active = { request: turn };
				const blocks = [];
				const brief = pendingInstructions;
				if (brief !== void 0) blocks.push({
					type: "text",
					text: brief
				});
				for (const part of turn.content ?? [...turn.text, ...turn.images]) {
					if (typeof part === "string") {
						blocks.push({
							type: "text",
							text: part
						});
						continue;
					}
					const image = part;
					if (!acceptsImages) {
						spec.warn(`${spec.displayName} did not advertise image input; ${image.name ?? "an image"} was sent as text`, /* @__PURE__ */ new Error("promptCapabilities.image is false"));
						blocks.push({
							type: "text",
							text: `[image omitted because this agent accepts text only: ${image.name ?? `${image.width}x${image.height} ${image.mediaType}`}]`
						});
						continue;
					}
					blocks.push({
						type: "image",
						mimeType: image.mediaType,
						data: Buffer.from(image.data).toString("base64")
					});
				}
				const requestPrompt = () => agent.request(methods.agent.session.prompt, {
					sessionId: externalSessionId,
					prompt: blocks
				});
				const prompt = (async () => {
					for (let attempt = 0;; attempt += 1) try {
						return await requestPrompt();
					} catch (error) {
						if (attempt >= 2 || tracker === void 0 || turn.signal.aborted || !busyTurnError(error)) throw error;
						const previous = active;
						active = void 0;
						let idle = false;
						try {
							idle = await tracker.waitForIdle({
								timeoutMs: spec.wireBackgroundWaitMs ?? 30 * 6e4,
								intervalMs: spec.wireBackgroundPollMs ?? 100,
								signal: turn.signal
							});
						} finally {
							if (!turn.signal.aborted) active = previous;
						}
						if (!idle || turn.signal.aborted) throw error;
					}
				})();
				if (brief !== void 0) pendingInstructions = void 0;
				turn.delivered();
				turn.signal.addEventListener("abort", onAbort, { once: true });
				listening = true;
				if (turn.signal.aborted) onAbort();
				const emitWireSteps = (steps) => {
					for (const step of steps) {
						turn.emit({
							kind: "step",
							...step
						});
						if (step.usage !== void 0) lastPromptUsed = step.usage.inputTokens + (step.usage.cacheReadTokens ?? 0) + (step.usage.cacheWriteTokens ?? 0);
					}
				};
				if (tracker !== void 0) wireTimer = setInterval(() => {
					if (active === void 0 || turn.signal.aborted) return;
					try {
						emitWireSteps(tracker.drainNew());
					} catch (error) {
						spec.warn(`${spec.displayName} live wire statistics failed`, error);
					}
				}, spec.wirePollIntervalMs ?? 500);
				const settled = await Promise.race([
					prompt.then((response) => ({
						kind: "response",
						response
					}), (error) => ({
						kind: "error",
						error
					})),
					closed.then(() => ({ kind: "closed" })),
					cancelled.promise.then(() => ({ kind: "cancel-timeout" }))
				]);
				emitNarrative(turn, narrativeOf(turn).settle());
				switch (settled.kind) {
					case "response": {
						if (!turn.signal.aborted && tracker !== void 0) try {
							await tracker.drain({ signal: turn.signal });
							const summary = tracker.summary();
							emitWireSteps(tracker.drainNew());
							if (summary.steps.length > 0) {
								const lastUsage = summary.lastUsage;
								if (lastUsage !== void 0) lastPromptUsed = lastUsage.inputTokens + (lastUsage.cacheReadTokens ?? 0) + (lastUsage.cacheWriteTokens ?? 0);
								const cost = active?.costUsd === void 0 ? {} : { costUsd: active.costUsd };
								turn.emit({
									kind: "usage",
									...lastUsage === void 0 ? {} : { usage: lastUsage },
									...summary.turnUsage === void 0 ? {} : {
										turnUsage: summary.turnUsage,
										turnTotals: {
											input: summary.turnUsage.inputTokens + (summary.turnUsage.cacheReadTokens ?? 0) + (summary.turnUsage.cacheWriteTokens ?? 0),
											output: summary.turnUsage.outputTokens
										}
									},
									...cost
								});
								return turn.signal.aborted ? { kind: "cancelled" } : stopOutcome(settled.response.stopReason, spec.displayName);
							}
						} catch (error) {
							spec.warn(`${spec.displayName} wire statistics collection failed`, error);
						}
						const reading = promptUsageReading(settled.response);
						const usage = reading === void 0 ? void 0 : turnUsage(reading.usage);
						if (usage && !turn.signal.aborted) {
							const cost = active.costUsd === void 0 ? {} : { costUsd: active.costUsd };
							const size = occupancy?.size;
							const sessionWindow = request.agent?.session?.requestContext?.()?.contextWindow;
							const knownWindow = size !== void 0 && Number.isSafeInteger(size) && size > 0 ? size : sessionWindow !== void 0 && Number.isSafeInteger(sessionWindow) && sessionWindow > 0 ? sessionWindow : void 0;
							const promptSide = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
							if (reading?.aggregated || spec.cumulativePromptUsage === true || knownWindow !== void 0 && promptSide > knownWindow) {
								lastPromptUsed = void 0;
								turn.emit({
									kind: "usage",
									turnUsage: usage,
									turnTotals: {
										input: promptSide,
										output: usage.outputTokens
									},
									...cost
								});
							} else {
								lastPromptUsed = promptSide;
								turn.emit({
									kind: "usage",
									usage,
									...cost
								});
							}
						}
						return turn.signal.aborted ? { kind: "cancelled" } : stopOutcome(settled.response.stopReason, spec.displayName);
					}
					case "error":
						if (turn.signal.aborted) return { kind: "cancelled" };
						return {
							kind: "failed",
							code: "HARNESS_ENGINE_TURN_FAILED",
							message: `${spec.displayName} failed the turn: ${detailOf(settled.error)}`
						};
					case "closed":
						if (turn.signal.aborted) return { kind: "cancelled" };
						return {
							kind: "failed",
							code: "HARNESS_ENGINE_TURN_FAILED",
							message: `${spec.displayName} ${exitText(outcome)} during the turn.`
						};
					case "cancel-timeout":
						await close();
						return { kind: "cancelled" };
					default: throw new Error(`harness-engine-acp: unknown turn settlement ${JSON.stringify(settled)}`);
				}
			} finally {
				active = void 0;
				executions.clear();
				clearToolCallState(turn);
				clearNarrativeState(turn);
				if (timer !== void 0) clearTimeout(timer);
				if (wireTimer !== void 0) clearInterval(wireTimer);
				if (trackerActive) wireStats?.endTurn();
				if (listening) turn.signal.removeEventListener("abort", onAbort);
			}
		}
	}, {
		setMode: { get: () => modes.length ? (value) => control(() => setMode(value)) : void 0 },
		compact: { get: () => supportsCompact ? compact : void 0 }
	});
}
//#endregion
//#region lib/types/model-catalog.js
/**
* Read the Antigravity/agy effective model catalog from its local config JSON.
* Only model metadata leaves this module: credentials elsewhere in the same document
* are never returned, cached, logged, or included in derived rows.
* @module
*/
/** Known effort suffixes used by agy model variants. */
const EFFORT_SUFFIXES = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
]);
/** ACP agents also advertise an orchestrator built-in; the four CC Switch families are the catalog contract. */
const ACP_BUILTIN_MODEL_IDS = new Set(["gemini-pro-orchestrator"]);
const MAX_CACHED_CATALOGS = 8;
const DEFAULT_AGY_CONFIG_DIR = ".gemini";
const AGY_ROOT_SUBDIRS = new Set([
	"antigravity-cli",
	"antigravity",
	"config"
]);
/** Derived catalogs by absolute path; raw configuration documents are never retained. */
const catalogs = /* @__PURE__ */ new Map();
function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value) {
	if (typeof value !== "string") return void 0;
	const trimmed = value.trim();
	return trimmed.length === 0 ? void 0 : trimmed;
}
function positiveInteger(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : void 0;
}
function variantParts(raw) {
	const cut = raw.lastIndexOf("-");
	if (cut > 0) {
		const suffix = raw.slice(cut + 1).toLowerCase();
		if (EFFORT_SUFFIXES.has(suffix)) return {
			id: raw.slice(0, cut),
			effort: suffix
		};
	}
	return { id: raw };
}
function displayName(id) {
	return id.split(/[-_]+/u).filter(Boolean).map((part) => /^\d/u.test(part) ? part : part[0].toUpperCase() + part.slice(1)).join(" ");
}
/**
* Derive model families from a parsed agy config document.
* Variants such as `gemini-4-hydrogen-high` collapse into one family with efforts;
* `models.defaultModelId` selects the default family and its default effort.
* @param value - parsed `config.json`.
* @returns derived rows, or undefined when the document lists no usable model.
*/
function agyModelsFromConfig(value) {
	if (!record(value) || !record(value.models)) return void 0;
	const list = value.models.list;
	if (!Array.isArray(list)) return void 0;
	const defaultId = text(value.models.defaultModelId);
	const defaultVariant = defaultId === void 0 ? void 0 : variantParts(defaultId);
	const families = /* @__PURE__ */ new Map();
	for (const entry of list) {
		if (!record(entry)) continue;
		const rawId = text(entry.modelId);
		if (rawId === void 0) continue;
		const { id, effort } = variantParts(rawId);
		if (ACP_BUILTIN_MODEL_IDS.has(id)) continue;
		let family = families.get(id);
		if (family === void 0) {
			family = {
				id,
				efforts: [],
				supportsImages: false
			};
			families.set(id, family);
		}
		const window = positiveInteger(entry.maxTokens);
		if (window !== void 0) family.contextWindow = Math.max(family.contextWindow ?? 0, window);
		if (entry.supportsImages === true) family.supportsImages = true;
		if (effort !== void 0) {
			if (!family.efforts.includes(effort)) family.efforts.push(effort);
			if (defaultVariant?.id === id && defaultVariant.effort === effort) family.defaultEffort = effort;
		}
	}
	if (families.size === 0) return void 0;
	const defaultFamily = defaultVariant !== void 0 && families.has(defaultVariant.id) ? defaultVariant.id : families.values().next().value.id;
	return [...families.values()].map((family) => {
		const defaultEffort = family.id === defaultFamily ? family.defaultEffort ?? defaultVariant?.effort : defaultVariant?.effort;
		const supportedEffort = defaultEffort !== void 0 && family.efforts.includes(defaultEffort) ? defaultEffort : void 0;
		return {
			id: family.id,
			name: displayName(family.id),
			default: family.id === defaultFamily,
			...family.contextWindow === void 0 ? {} : { contextWindow: family.contextWindow },
			efforts: [...family.efforts],
			...supportedEffort === void 0 ? {} : { defaultEffort: supportedEffort },
			inputModalities: family.supportsImages ? ["text", "image"] : ["text"]
		};
	});
}
/**
* Read derived models from an agy config file. The cache stores only derived rows
* keyed by modification time and size; unreadable or partial files return undefined.
* @param file - absolute or relative path to agy's `config.json`.
* @returns derived rows, or undefined when the file is unavailable or has no models.
*/
function readAgyCatalogFile(file) {
	try {
		const stats = statSync(file);
		const cached = catalogs.get(file);
		if (cached !== void 0 && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.value;
		const value = agyModelsFromConfig(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/u, "")));
		if (catalogs.size >= MAX_CACHED_CATALOGS) {
			const oldest = catalogs.keys().next();
			if (oldest.done !== true) catalogs.delete(oldest.value);
		}
		catalogs.set(file, {
			mtimeMs: stats.mtimeMs,
			size: stats.size,
			value
		});
		return value;
	} catch {
		catalogs.delete(file);
		return;
	}
}
/**
* Forget the cached derived catalog of one file, or all files.
* @param file - absolute path whose cache is dropped; omission drops every entry.
*/
function invalidateAgyCatalog(file) {
	if (file === void 0) catalogs.clear();
	else catalogs.delete(file);
}
function expandHome(dir, home) {
	if (dir === "~") return home;
	if (dir.startsWith("~/") || dir.startsWith("~\\")) return dir.slice(2).split(/[\\/]+/u).filter(Boolean).reduce((path, part) => join(path, part), home);
	return dir;
}
/** CC Switch settings file holding the optional `agyConfigDir` override. */
function agySwitchSettingsFile(home = homedir()) {
	return join(home, ".cc-switch", "settings.json");
}
/**
* Normalize CC Switch's Antigravity root override like `agy_root_from_override`:
* trim, expand `~`, and move `antigravity-cli` / `antigravity` / `config` up to their parent.
* Relative paths stay unresolved: guessing them under the home directory would read the wrong file.
* @param dir - raw `agyConfigDir` setting value.
* @param home - home directory used for `~` expansion.
* @returns an absolute shared root, or undefined when the override is blank or relative.
*/
function normalizeAgyRootDir(dir, home = homedir()) {
	const trimmed = dir.trim();
	if (trimmed.length === 0) return void 0;
	const expanded = expandHome(trimmed, home);
	if (!isAbsolute(expanded)) return void 0;
	const normalized = normalize(expanded);
	if (!AGY_ROOT_SUBDIRS.has(basename(normalized))) return normalized;
	const parent = dirname(normalized);
	return parent === normalized ? normalized : parent;
}
/**
* Resolve the local agy config path without reading any credentials.
* An explicit `modelCatalogFile` wins; otherwise CC Switch's normalized `agyConfigDir`
* is authoritative (missing or relative override does not fall back). Only an absent override
* uses the default `~/.gemini/config/config.json`. Private CC Switch provider dirs are never scanned.
* @param configured - explicit `modelCatalogFile`, when configured.
* @param options - home directory override for deterministic discovery.
* @returns an existing config file path, or undefined when none is available.
*/
function resolveAgyCatalogFile(configured, options = {}) {
	if (configured !== void 0) return isAbsolute(configured) ? configured : resolve(configured);
	const home = options.home ?? homedir();
	let override;
	try {
		const parsed = JSON.parse(readFileSync(agySwitchSettingsFile(home), "utf8").replace(/^\uFEFF/u, ""));
		if (record(parsed)) override = text(parsed.agyConfigDir);
	} catch {}
	if (override !== void 0) {
		const root = normalizeAgyRootDir(override, home);
		if (root === void 0) return void 0;
		const candidate = join(root, "config", "config.json");
		return existsSync(candidate) ? candidate : void 0;
	}
	const fallback = join(home, DEFAULT_AGY_CONFIG_DIR, "config", "config.json");
	return existsSync(fallback) ? fallback : void 0;
}
/**
* Normalize a live ACP catalog into route rows. `value` is either the `models` object advertised by
* session/new / resume / load, or `{ configOptions }` captured after startup model selection from agents (such as ZCode)
* that publish their model directory only as a `configOptions` model selector.
* @param value - raw ACP `models` object or a `configOptions` snapshot wrapper.
* @param fallback - configured route rows used for policy and unchanged defaults.
* @param options - selector ids used when reading a `configOptions` snapshot.
* @returns normalized rows, or undefined when the agent advertised no usable model.
*/
function acpModelsFromSession(value, fallback, options = {}) {
	if (!record(value)) return void 0;
	if (Array.isArray(value.availableModels)) return acpModelsFromAvailable(value.availableModels, fallback, text(value.currentModelId));
	if (Array.isArray(value.configOptions)) return acpModelsFromConfigOptions(value.configOptions, fallback, options);
}
/**
* Read the ordered model membership from a ZCode `provider_config.json` document. Enabled provider rules list
* their models in `config.modelOrder` (display order) followed by `config.personalModelIds` (the selected set),
* which is the same additive shape cc-switch writes when its ZCode provider is saved. Disabled rules and rules
* without a provider id are ignored. Returns undefined when the document contains no enabled provider rule.
* @param value - parsed `provider_config.json` value.
* @returns provider/model membership ordered like the cc-switch model list, or undefined when not a provider config.
*/
function acpCatalogSelectionFromProviderConfig(value) {
	if (!record(value) || !record(value.config)) return void 0;
	const ruleContainer = record(value.config.providerConfigRules) ? value.config.providerConfigRules : void 0;
	if (ruleContainer === void 0 || !Array.isArray(ruleContainer.providerRules)) return void 0;
	const providers = [];
	const seenProviders = /* @__PURE__ */ new Set();
	for (const raw of ruleContainer.providerRules) {
		if (!record(raw) || raw.enabled === false) continue;
		const providerId = text(raw.providerId);
		if (providerId === void 0 || seenProviders.has(providerId)) continue;
		const config = record(raw.config) ? raw.config : void 0;
		const models = [];
		const seenModels = /* @__PURE__ */ new Set();
		for (const key of ["modelOrder", "personalModelIds"]) {
			const list = config?.[key];
			if (!Array.isArray(list)) continue;
			for (const entry of list) {
				const modelId = text(entry);
				if (modelId === void 0 || seenModels.has(modelId)) continue;
				seenModels.add(modelId);
				models.push(modelId);
			}
		}
		seenProviders.add(providerId);
		providers.push({
			providerId,
			models
		});
	}
	return providers.length > 0 ? { providers } : void 0;
}
/**
* Keep only the live ACP rows configured for the selected providers, in configured order. Rows are matched by the
* exact `providerId\modelId` value the adapter accepts. Names become the configured model ids (as cc-switch lists
* them); the first selected row is the default. Returns undefined when none of the configured models is advertised.
* @param rows - rows derived from the ACP live snapshot.
* @param selection - ordered provider/model membership from `acpCatalogSelectionFromProviderConfig`.
* @returns selected rows with the first marked default, or undefined when the intersection is empty.
*/
function acpModelsForSelection(rows, selection) {
	const advertised = new Map(rows.map((row) => [row.id, row]));
	const selected = [];
	const seen = /* @__PURE__ */ new Set();
	for (const provider of selection.providers) for (const modelId of provider.models) {
		const id = provider.providerId + "\\" + modelId;
		if (seen.has(id)) continue;
		const row = advertised.get(id);
		if (row === void 0) continue;
		seen.add(id);
		selected.push({
			...row,
			name: modelId,
			default: false
		});
	}
	if (selected.length === 0) return void 0;
	return selected.map((row, index) => ({
		...row,
		default: index === 0
	}));
}
/**
* Normalize an ACP catalog from session/new or session/load into route rows.
* MiniMax's extension carries per-model context and effort metadata under `_meta['minimax-code/model']`;
* when it advertises `custom_provider:*` entries (CC Switch configured providers), only those rows are returned so
* built-in MiniMax models do not pollute the CC Switch-configured list. Unknown models inherit effort, effort default,
* context, and modality policy from the route's static rows.
* @param availableModels - advertised `availableModels` rows.
* @param fallback - configured route rows used for policy and unchanged defaults.
* @param current - advertised `currentModelId`.
* @returns normalized rows, or undefined when the agent advertised no usable model.
*/
function acpModelsFromAvailable(availableModels, fallback, current) {
	const policy = fallback.find((model) => model.default === true) ?? fallback[0];
	const parsed = [];
	const seen = /* @__PURE__ */ new Set();
	for (const raw of availableModels) {
		if (!record(raw)) continue;
		const id = text(raw.modelId);
		if (id === void 0 || seen.has(id)) continue;
		seen.add(id);
		const known = fallback.find((model) => model.id === id);
		const meta = record(raw._meta) && record(raw._meta["minimax-code/model"]) ? raw._meta["minimax-code/model"] : void 0;
		const thinking = meta !== void 0 && record(meta.thinking) ? meta.thinking : void 0;
		const providerId = text(meta?.providerId);
		const customProvider = providerId?.startsWith("custom_provider:") === true;
		const advertisedEfforts = Array.isArray(thinking?.effortOptions) ? thinking.effortOptions.filter((entry) => typeof entry === "string" && entry.trim() !== "") : [];
		const inheritedEfforts = customProvider ? [] : known?.efforts ?? policy?.efforts ?? [];
		const efforts = [...new Set(advertisedEfforts.length > 0 ? advertisedEfforts : inheritedEfforts)];
		const preferredEffort = text(thinking?.defaultEffort) ?? known?.defaultEffort ?? policy?.defaultEffort;
		const defaultEffort = preferredEffort !== void 0 && efforts.includes(preferredEffort) ? preferredEffort : void 0;
		const contextWindow = positiveInteger(meta?.contextLimit) ?? known?.contextWindow ?? policy?.contextWindow;
		const inputModalities = [...known?.inputModalities ?? policy?.inputModalities ?? ["text"]];
		parsed.push({
			row: {
				id,
				name: text(raw.name) ?? known?.name ?? id,
				...contextWindow === void 0 ? {} : { contextWindow },
				efforts,
				...defaultEffort === void 0 ? {} : { defaultEffort },
				inputModalities
			},
			...providerId === void 0 ? {} : { providerId }
		});
	}
	const customRows = parsed.filter((entry) => entry.providerId?.startsWith("custom_provider:") === true);
	const rows = (customRows.length > 0 ? customRows : parsed).map((entry) => entry.row);
	if (rows.length === 0) return void 0;
	const previousDefault = fallback.find((model) => model.default === true)?.id;
	const suffixOf = (id) => id.slice(id.lastIndexOf("/") + 1).replace(/#.*$/u, "");
	let defaultId;
	if (current !== void 0 && rows.some((row) => row.id === current)) defaultId = current;
	else if (previousDefault !== void 0 && rows.some((row) => row.id === previousDefault)) defaultId = previousDefault;
	else defaultId = rows.find((row) => suffixOf(row.id) === suffixOf(current ?? previousDefault ?? ""))?.id;
	defaultId ??= rows[0].id;
	return rows.map((row) => ({
		...row,
		default: row.id === defaultId
	}));
}
/** Flatten a select config option's choices, including ACP grouped option lists, preserving advertised order. */
function selectChoices(option) {
	if (!record(option) || option.type !== "select" || !Array.isArray(option.options)) return [];
	const choices = [];
	const append = (item) => {
		if (!record(item)) return;
		const value = text(item.value);
		if (value === void 0) return;
		choices.push({
			value,
			name: text(item.name) ?? value
		});
	};
	for (const item of option.options) {
		if (record(item) && Array.isArray(item.options)) {
			for (const nested of item.options) append(nested);
			continue;
		}
		append(item);
	}
	return choices;
}
/**
* Read effort values from a thought_level selector. Kimi Code can carry a previous on/off toggle's `on` value into
* a concrete effort selector right after switching models (e.g. `[low, high, max, on]`); drop that transient boolean
* when concrete levels exist, while keeping genuine on/off-only toggles intact.
*/
function effortValues(option) {
	const values = [...new Set(selectChoices(option).map((choice) => choice.value))];
	if (values.every((value) => value === "on" || value === "off")) return values;
	return values.filter((value) => value !== "on");
}
/**
* Extract the reasoning efforts an ACP `configOptions` snapshot observed for its currently selected model. These
* adapters only report thought levels for the selected row, so engines probe each configured model once and merge the
* observed vocabularies back into the rest of the filtered catalog.
* @param value - raw ACP snapshot (must carry a `configOptions` array).
* @param options - selector ids used when reading a `configOptions` snapshot.
* @returns the selected model id with its observed efforts (an empty list when no effort choices are advertised), or
* undefined when the snapshot has no selected model to attribute an observation to.
*/
function acpObservedReasoning(value, options = {}) {
	if (!record(value) || !Array.isArray(value.configOptions)) return void 0;
	const declared = value.configOptions.filter(record);
	const modelOption = declared.find((option) => option.category === "model") ?? declared.find((option) => option.id === "model");
	const id = modelOption === void 0 ? void 0 : text(modelOption.currentValue);
	if (id === void 0) return void 0;
	const effortOption = options.effortOptionId === void 0 ? declared.find((option) => option.category === "thought_level") : declared.find((option) => option.id === options.effortOptionId);
	const efforts = effortValues(effortOption);
	if (efforts.length === 0) return {
		id,
		efforts: []
	};
	const observedDefault = text(effortOption?.currentValue);
	const defaultEffort = observedDefault !== void 0 && efforts.includes(observedDefault) ? observedDefault : void 0;
	return {
		id,
		efforts,
		...defaultEffort === void 0 ? {} : { defaultEffort }
	};
}
/**
* Apply reasoning vocabularies learned from earlier probes to matching catalog rows. The current probe's row already
* carries its own observed vocabulary; rows for the other configured models receive what their own probes reported.
* @param rows - live rows from the current ACP snapshot.
* @param observed - learned reasoning choices keyed by full `providerId\modelId` id.
* @returns rows with matching learned efforts and default effort applied.
*/
function acpModelsWithObservedReasoning(rows, observed) {
	return rows.map((row) => {
		const learned = observed.get(row.id);
		if (learned === void 0) return row;
		const { defaultEffort: _discarded, ...rest } = row;
		return {
			...rest,
			efforts: [...learned.efforts],
			...learned.defaultEffort === void 0 ? {} : { defaultEffort: learned.defaultEffort }
		};
	});
}
/**
* Derive route rows from an ACP `configOptions` snapshot. Some adapters (ZCode 0.91.0) never publish
* `models.availableModels`: the complete directory appears only in the model selector echoed after the session has been
* materialized. Only the currently selected model has observed effort choices; other unknown rows declare no effort so
* DSH never sends a level the model does not accept. Static rows still supply names, context, modality, and effort policy.
*/
function acpModelsFromConfigOptions(options, fallback, catalogOptions) {
	const declared = options.filter(record);
	const modelOption = declared.find((option) => option.category === "model") ?? declared.find((option) => option.id === "model");
	const choices = selectChoices(modelOption);
	if (choices.length === 0) return void 0;
	const policy = fallback.find((model) => model.default === true) ?? fallback[0];
	const current = modelOption === void 0 ? void 0 : text(modelOption.currentValue);
	const effortOption = catalogOptions.effortOptionId === void 0 ? declared.find((option) => option.category === "thought_level") : declared.find((option) => option.id === catalogOptions.effortOptionId);
	const observedEfforts = effortValues(effortOption);
	const observedDefault = text(effortOption?.currentValue);
	const rows = [];
	const seen = /* @__PURE__ */ new Set();
	for (const choice of choices) {
		if (seen.has(choice.value)) continue;
		seen.add(choice.value);
		const known = fallback.find((model) => model.id === choice.value);
		const observed = choice.value === current && observedEfforts.length > 0;
		const efforts = observed ? observedEfforts : [...known?.efforts ?? []];
		const preferredEffort = observed && observedDefault !== void 0 && efforts.includes(observedDefault) ? observedDefault : known?.defaultEffort;
		const defaultEffort = preferredEffort !== void 0 && efforts.includes(preferredEffort) ? preferredEffort : void 0;
		const contextWindow = known?.contextWindow ?? policy?.contextWindow;
		rows.push({
			id: choice.value,
			name: choice.name,
			default: false,
			...contextWindow === void 0 ? {} : { contextWindow },
			efforts,
			...defaultEffort === void 0 ? {} : { defaultEffort },
			inputModalities: [...known?.inputModalities ?? policy?.inputModalities ?? ["text"]]
		});
	}
	const previousDefault = policy?.id;
	let defaultId;
	if (current !== void 0 && rows.some((row) => row.id === current)) defaultId = current;
	else if (previousDefault !== void 0 && rows.some((row) => row.id === previousDefault)) defaultId = previousDefault;
	defaultId ??= rows[0].id;
	return rows.map((row) => ({
		...row,
		default: row.id === defaultId
	}));
}
//#endregion
//#region lib/types/index.js
/**
* Generic ACP engine for the harness: each Session bound to this engine's preset keeps one long-lived ACP agent
* process and one ACP session, and every model step of the Session is one `session/prompt` turn. One plugin row
* configures one engine, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`).
* @module dsh-harness-engine-acp
*/
const name = "harness-engine-acp";
const inject = ["harness", "subprocess"];
/** Deprecated gateway model excluded unless a config explicitly overrides the list. */
const DEFAULT_UNAVAILABLE_MODELS = ["gemini-4-argon"];
/** ZCode CLI initializes contextWindow to this value before it resolves model metadata. */
const ZCODE_INITIAL_CONTEXT_WINDOW = 2e5;
const permissionMode = z.union([
	"allow",
	"ask",
	"reject"
]);
const Model = z.object({
	id: z.string().min(1).required().description("Model id the engine accepts."),
	name: z.string().min(1).description("Name shown in model selectors; omission shows the id."),
	default: z.boolean().default(false).description("Whether a blank session that switches to this engine records this model."),
	contextWindow: z.natural().min(1).description("Combined request and response context in tokens."),
	efforts: z.array(z.string().min(1)).default([]).description("Selectable reasoning efforts, from least to greatest."),
	defaultEffort: z.string().min(1).description("Effort used when a session selects none."),
	inputModalities: z.array(z.union(["text", "image"])).default(["text"]).description("Input modalities the model accepts.")
});
const Route = z.object({
	displayName: z.string().min(1).required().description("Provider group name in model selectors."),
	env: z.dict(z.string()).default({}).description("Literal environment entries for the engine process."),
	credentialEnv: z.dict(z.string()).default({}).description("Environment entries resolved from credential references, keyed by variable name."),
	models: z.array(Model).required().description("Models of the route.")
});
const Config = z.object({
	engine: z.string().min(1).required().description("Engine identity recorded in session bindings."),
	displayName: z.string().min(1).required().description("Display name in lock and failure messages."),
	preset: z.string().min(1).required().description("Agent preset whose sessions this engine serves."),
	command: z.string().min(1).required().description("Executable started for each session's conversation."),
	modelCatalogFile: z.string().min(1).description("Antigravity config.json with models.list; explicit path. When omitted, antigravity discovers it from CC Switch agyConfigDir or ~/.gemini; route models are the fallback."),
	modelsFromAcp: z.boolean().default(false).description("Read the live route model catalog from the ACP session/new models.availableModels response; route models are the fallback."),
	modelsFromAcpConfigOptions: z.boolean().default(false).description("Read the live route model catalog from the startup ACP configOptions model selector snapshot; route models are the fallback."),
	wireStats: z.boolean().default(false).description("Read per-step usage and timings from the Kimi CLI wire.jsonl log for engines whose ACP server omits usage; emits step and turnUsage events and feeds context occupancy."),
	cumulativePromptUsage: z.boolean().default(false).description("Treat session/prompt response.usage as whole-turn billing totals rather than single-request context occupancy (for agents such as ZCode and MiniMax Code)."),
	modelCatalogSelectionFile: z.string().min(1).description("ZCode provider_config.json whose enabled provider rules (modelOrder, then personalModelIds) restrict and order the live ACP catalog; unlisted rows are not advertised."),
	modelCatalogWatchFile: z.string().min(1).description("Local file whose changes trigger a new ACP model catalog probe; ~ expands to the home directory."),
	unavailableModels: z.array(z.string().min(1)).default([...DEFAULT_UNAVAILABLE_MODELS]).description("Model ids excluded from the derived and static catalog. Defaults to gemini-4-argon; pass an empty array to restore it. Keep at least one model per route."),
	args: z.array(z.string()).default([]).description("Arguments of the executable."),
	modelArgs: z.union([z.object({
		insertAt: z.natural().required(),
		model: z.array(z.string()).required(),
		effort: z.array(z.string()).default([])
	}), z.const(void 0)]).description("Model and effort arguments inserted into args; {model} and {effort} are replaced."),
	configOptions: z.union([z.object({
		model: z.string().min(1),
		effort: z.string().min(1)
	}), z.const(void 0)]).description("ACP session configuration options that receive the model id and the effort."),
	authenticate: z.union([z.object({ methodId: z.string().min(1).required() }), z.const(void 0)]).description("Authentication method used when the agent answers auth_required."),
	resume: z.array(z.union(["resume", "load"])).default(["resume", "load"]).description("Resumption methods tried in order."),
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
	idleTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(30 * 6e4).description("Idle time after which a session's agent process is released."),
	approvalTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).description("Time after which an unanswered permission request is denied."),
	startTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e4).description("Bound for each startup request."),
	cancelGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(1e4).description("Wait for the agent to end a cancelled prompt."),
	disposeEofGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(6e3).description("Grace after stdin EOF before termination."),
	disposeGraceMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(3e3).description("Grace between termination tiers.")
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
		get models() {
			return listedModels(read(route));
		}
	}]));
}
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
/** Map derived agy families onto route rows, retaining configured names and effort defaults. */
function withPolicy(derived, fallback) {
	const policy = fallback.find((model) => model.default === true) ?? fallback[0];
	return derived.map((row) => {
		const known = fallback.find((entry) => entry.id === row.id);
		const efforts = [...row.efforts.length > 0 ? row.efforts : known?.efforts ?? policy?.efforts ?? []];
		const preferredEffort = row.defaultEffort ?? known?.defaultEffort ?? policy?.defaultEffort;
		const defaultEffort = preferredEffort !== void 0 && efforts.includes(preferredEffort) ? preferredEffort : void 0;
		const contextWindow = row.contextWindow ?? known?.contextWindow ?? policy?.contextWindow;
		const inputModalities = row.inputModalities.length > 0 ? [...row.inputModalities] : known?.inputModalities ?? policy?.inputModalities ?? ["text"];
		return {
			id: row.id,
			name: known?.name ?? row.name,
			default: row.default,
			...contextWindow === void 0 ? {} : { contextWindow },
			...efforts.length === 0 ? {} : { efforts },
			...defaultEffort === void 0 ? {} : { defaultEffort },
			inputModalities
		};
	});
}
/**
* The model a blank Session records when it switches to this engine: the first model marked `default`, else the
* first model of the first route.
*/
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
	throw new Error(`harness-engine-acp "${engine}": routes must list at least one model`);
}
/**
* Register the configured ACP engine on `ctx.harness` for this plugin's lifetime.
* @param ctx - plugin context providing the harness and subprocess services.
* @param config - validated engine settings.
*/
function apply(ctx, config) {
	const resolved = config;
	const permission = resolved.permission;
	const explicitCatalog = resolved.modelCatalogFile !== void 0;
	const autoCatalog = !explicitCatalog && resolved.engine === "antigravity";
	let catalogFile = explicitCatalog ? resolveAgyCatalogFile(resolved.modelCatalogFile) : autoCatalog ? resolveAgyCatalogFile(void 0) : void 0;
	const refreshCatalogFile = () => {
		if (!autoCatalog) return false;
		let next;
		try {
			next = resolveAgyCatalogFile(void 0);
		} catch {
			next = void 0;
		}
		if (next === catalogFile) return false;
		invalidateAgyCatalog(catalogFile);
		invalidateAgyCatalog(next);
		catalogFile = next;
		return true;
	};
	let reportedFallback = false;
	const unavailable = new Set((resolved.unavailableModels ?? DEFAULT_UNAVAILABLE_MODELS).map((id) => id.trim()).filter((id) => id.length > 0));
	const visible = (models) => unavailable.size === 0 ? models : models.filter((model) => !unavailable.has(model.id));
	let liveModels;
	const read = (route) => {
		if (liveModels !== void 0) return visible(liveModels);
		refreshCatalogFile();
		if (catalogFile === void 0) return visible(route.models);
		const derived = readAgyCatalogFile(catalogFile);
		if (derived === void 0) {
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
		...resolved.modelArgs === void 0 ? {} : { modelArgs: {
			insertAt: resolved.modelArgs.insertAt,
			model: resolved.modelArgs.model,
			effort: resolved.modelArgs.effort ?? []
		} },
		...resolved.configOptions === void 0 ? {} : { configOptions: resolved.configOptions },
		...resolved.modelsFromAcpConfigOptions === true ? { modelsFromAcpConfigOptions: true } : {},
		...resolved.wireStats === true ? { wireStats: true } : {},
		...resolved.cumulativePromptUsage === true ? { cumulativePromptUsage: true } : {},
		...resolved.modelsFromAcp === true || resolved.modelsFromAcpConfigOptions === true ? { isCatalogModel: (value) => liveModels !== void 0 && visible(liveModels).some((model) => model.id === value) } : {},
		...resolved.authenticate === void 0 ? {} : { authenticate: resolved.authenticate },
		resume: resolved.resume,
		startTimeoutMs: resolved.startTimeoutMs,
		cancelGraceMs: resolved.cancelGraceMs,
		disposeEofGraceMs: resolved.disposeEofGraceMs,
		disposeGraceMs: resolved.disposeGraceMs,
		spawn: (request) => ctx.subprocess.spawn(request),
		warn: (message, error) => {
			ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${message}: %o`, error);
		},
		onModelReceipt: (receipt) => {
			ctx.logger.info(`harness-engine-acp "${resolved.engine}": model selection ${receipt.completed === null ? "accepted" : "completed"} %o`, receipt);
		}
	};
	const routes = harnessRoutes(resolved.routes, read);
	ctx.harness.registerEngine({
		id: resolved.engine,
		launch: {
			command: resolved.command,
			args: resolved.args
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
		open: (request) => {
			const context = resolved.engine === "zcode" ? request.agent.session.requestContext() : void 0;
			const knownWindow = (resolved.engine === "zcode" ? routes[request.provider]?.models.find((model) => model.id === request.model)?.contextWindow : void 0) ?? (context?.provider === request.provider && context.model === request.model ? context.contextWindow : void 0);
			if (resolved.engine === "zcode" && knownWindow !== void 0 && knownWindow !== ZCODE_INITIAL_CONTEXT_WINDOW) return openAcpConversation({
				...spec,
				placeholderContextWindow: ZCODE_INITIAL_CONTEXT_WINDOW
			}, request);
			return openAcpConversation(spec, request);
		}
	});
	if (catalogFile !== void 0 || autoCatalog) watchCatalog(ctx, resolved.engine, () => catalogFile, refreshCatalogFile, autoCatalog, routes);
	if (resolved.modelsFromAcp === true || resolved.modelsFromAcpConfigOptions === true) {
		const entry = Object.entries(resolved.routes)[0];
		if (entry !== void 0) {
			const [providerName, primary] = entry;
			const selectionFile = resolved.modelCatalogSelectionFile === void 0 ? void 0 : expandCatalogPath(resolved.modelCatalogSelectionFile);
			const watchFile = resolved.modelCatalogWatchFile !== void 0 ? expandCatalogPath(resolved.modelCatalogWatchFile) : selectionFile;
			let reportedSelectionIssue = false;
			let polledSource;
			const readSource = () => {
				if (selectionFile === void 0) return void 0;
				try {
					return readFileSync(selectionFile, "utf8");
				} catch {
					return;
				}
			};
			const readSelection = () => {
				if (selectionFile === void 0) return void 0;
				let selection;
				try {
					const source = readFileSync(selectionFile, "utf8");
					polledSource = source;
					selection = acpCatalogSelectionFromProviderConfig(JSON.parse(source));
				} catch (error) {
					polledSource = readSource();
					if (!reportedSelectionIssue) {
						reportedSelectionIssue = true;
						const errorCode = typeof error?.code === "string" ? error.code : error instanceof Error ? error.name : "unknown";
						ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not read model selection ${selectionFile}: ${errorCode}`);
					}
					return;
				}
				if (selection === void 0) {
					if (!reportedSelectionIssue) {
						reportedSelectionIssue = true;
						ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${selectionFile} has no enabled provider model rules; keeping the current catalog`);
					}
					return;
				}
				return selection;
			};
			let lastCatalogKey = modelCatalogKey(primary.models);
			const observedReasoning = /* @__PURE__ */ new Map();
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
					const service = ctx.get("agentDefaultModel");
					const current = service?.currentSelection?.();
					if (current === void 0 || current.provider !== providerName || typeof current.model !== "string") return;
					const listed = liveModels?.find((model) => model.id === current.model);
					const effort = typeof current.reasoningEffort === "string" ? current.reasoningEffort : void 0;
					if (listed !== void 0 && (effort === void 0 || (listed.efforts ?? []).includes(effort))) return;
					const chosen = listed ?? liveModels?.find((model) => model.default === true) ?? liveModels?.[0];
					if (chosen === void 0 || typeof service?.saveSelection !== "function") return;
					repairingDefault = true;
					Promise.resolve(service.saveSelection({
						provider: providerName,
						model: chosen.id,
						...chosen.defaultEffort === void 0 ? {} : { reasoningEffort: chosen.defaultEffort }
					})).then(() => {
						repairingDefault = false;
						if (disposed) return;
						for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
						if (repairPending) {
							repairPending = false;
							repairStaleDefault();
						}
					}, (error) => {
						repairingDefault = false;
						repairPending = false;
						if (!disposed) ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not repair stale default model: %o`, error);
					});
				} catch (error) {
					repairingDefault = false;
					repairPending = false;
					ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not inspect the default model: %o`, error);
				}
			};
			const publish = (input) => {
				let derived = input;
				if (selectionFile !== void 0) {
					const selection = readSelection();
					if (selection === void 0) return;
					if (selection.providers.reduce((count, provider) => count + provider.models.length, 0) === 0) {
						if (!reportedSelectionIssue) {
							reportedSelectionIssue = true;
							ctx.logger.warn(`harness-engine-acp "${resolved.engine}": ${selectionFile} has no configured models; keeping the current catalog`);
						}
						return;
					}
					const selected = acpModelsForSelection(acpModelsWithObservedReasoning(derived, observedReasoning), selection);
					if (selected === void 0) {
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
				if (next === lastCatalogKey) return;
				lastCatalogKey = next;
				for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
			};
			const ingest = (raw) => {
				if (disposed) return;
				const catalogOptions = resolved.configOptions?.effort === void 0 ? {} : { effortOptionId: resolved.configOptions.effort };
				const derived = acpModelsFromSession(raw, primary.models, catalogOptions);
				if (derived === void 0) return;
				if (selectionFile !== void 0) {
					const observed = acpObservedReasoning(raw, catalogOptions);
					if (observed !== void 0) observedReasoning.set(observed.id, observed);
				}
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
				if (disposed) return;
				if (probing) {
					pending = true;
					return;
				}
				probing = true;
				pending = false;
				const controller = new AbortController();
				activeProbe = controller;
				const cycleSelection = readSelection();
				const configuredSeeds = (cycleSelection?.providers ?? []).flatMap((provider) => provider.models.map((modelId) => provider.providerId + "\\" + modelId));
				const seeds = [...new Set([
					...configuredSeeds,
					...(liveModels ?? []).map((model) => model.id),
					...primary.models.map((model) => model.id),
					"probe"
				])];
				const configuredIds = new Set(configuredSeeds);
				const probeSpec = {
					...spec,
					isCatalogModel: (value) => configuredIds.has(value) || spec.isCatalogModel?.(value) === true,
					onModels: (raw) => {
						ingest(raw);
						if (raw !== null && typeof raw === "object" && Array.isArray(Reflect.get(raw, "availableModels"))) controller.abort();
					}
				};
				stagedDerived = void 0;
				stageSelectionKey = cycleSelection === void 0 ? void 0 : JSON.stringify(cycleSelection);
				discovering = selectionFile !== void 0;
				const runSeed = async (seed) => {
					const request = {
						provider: providerName,
						model: seed,
						cwd: process.cwd(),
						env: { ...primary.env },
						signal: controller.signal
					};
					try {
						await (await openAcpConversation(probeSpec, request)).close();
						return controller.signal.aborted ? "aborted" : "ok";
					} catch (error) {
						if (controller.signal.aborted) return "aborted";
						const message = error instanceof Error ? error.message : String(error);
						if (message.includes(" model selection failed: ") || message.includes(" failed during model selection")) return "model-selection";
						ctx.logger.warn(`harness-engine-acp "${resolved.engine}": live model probe failed: %o`, error);
						return "error";
					}
				};
				const run = async () => {
					if (configuredSeeds.length > 0) {
						let learnedAny = false;
						for (const seed of configuredSeeds) {
							const attempt = await runSeed(seed);
							if (attempt === "aborted") return;
							if (attempt === "ok") learnedAny = true;
						}
						if (learnedAny) return;
					}
					for (const seed of seeds) {
						if (configuredIds.has(seed)) continue;
						const attempt = await runSeed(seed);
						if (attempt === "ok" || attempt === "aborted" || attempt === "error") return;
					}
				};
				run().finally(() => {
					if (activeProbe === controller) activeProbe = void 0;
					probing = false;
					discovering = false;
					const interrupted = pending;
					const staged = stagedDerived;
					stagedDerived = void 0;
					if (!disposed && !interrupted && staged !== void 0) if (selectionFile === void 0) publish(staged);
					else {
						const latest = readSelection();
						if ((latest === void 0 ? void 0 : JSON.stringify(latest)) !== stageSelectionKey) pending = true;
						else if (latest !== void 0) publish(staged);
					}
					stageSelectionKey = void 0;
					if (!disposed) repairStaleDefault();
					if (pending) {
						pending = false;
						probe();
					}
				});
			};
			const schedule = () => {
				if (timer !== void 0) clearTimeout(timer);
				timer = setTimeout(() => {
					timer = void 0;
					probe();
				}, 300);
			};
			let watchRetry;
			let watchRetried = false;
			let watchWarningReported = false;
			const startWatching = () => {
				if (disposed || watcher !== void 0 || watchFile === void 0) return;
				if (watchRetry !== void 0) {
					clearTimeout(watchRetry);
					watchRetry = void 0;
				}
				const watchDir = dirname(watchFile);
				if (!existsSync(watchDir)) {
					watchRetried = true;
					watchRetry = setTimeout(startWatching, 1e3);
					watchRetry.unref?.();
					return;
				}
				try {
					watcher = watch(watchDir, { persistent: false }, (_event, filename) => {
						if (filename != null && basename(filename.toString()) !== basename(watchFile)) return;
						schedule();
					});
					watchWarningReported = false;
					watcher.on("error", (error) => {
						if (!watchWarningReported) {
							watchWarningReported = true;
							ctx.logger.warn(`harness-engine-acp "${resolved.engine}": stopped watching ${watchFile}: %o`, error);
						}
						try {
							watcher?.close();
						} catch {}
						watcher = void 0;
						if (!disposed) {
							watchRetried = true;
							watchRetry = setTimeout(startWatching, 1e3);
							watchRetry.unref?.();
						}
					});
					if (watchRetried) {
						watchRetried = false;
						schedule();
					}
				} catch (error) {
					watcher = void 0;
					if (!watchWarningReported) {
						watchWarningReported = true;
						ctx.logger.warn(`harness-engine-acp "${resolved.engine}": not watching ${watchFile}: %o`, error);
					}
					watchRetried = true;
					watchRetry = setTimeout(startWatching, 1e3);
					watchRetry.unref?.();
				}
			};
			if (watchFile !== void 0) startWatching();
			let sourcePoll;
			if (selectionFile !== void 0) {
				sourcePoll = setInterval(() => {
					if (disposed) return;
					const next = readSource();
					if (next === polledSource) return;
					polledSource = next;
					schedule();
				}, 1e3);
				sourcePoll.unref?.();
			}
			ctx.effect(() => () => {
				disposed = true;
				pending = false;
				discovering = false;
				stagedDerived = void 0;
				stageSelectionKey = void 0;
				repairPending = false;
				if (timer !== void 0) clearTimeout(timer);
				if (watchRetry !== void 0) clearTimeout(watchRetry);
				if (sourcePoll !== void 0) clearInterval(sourcePoll);
				sourcePoll = void 0;
				watchRetry = void 0;
				try {
					watcher?.close();
				} catch {}
				watcher = void 0;
				activeProbe?.abort();
			}, `harness-engine-acp "${resolved.engine}": live model watch`);
			probe();
		}
	}
	if (typeof ctx.harness.registerAcpFactory === "function") ctx.effect(() => ctx.harness.registerAcpFactory(({ id, name, command, args, model }) => {
		const custom = {
			displayName: name,
			command,
			args,
			discoverModel: true,
			resume: ["resume", "load"],
			startTimeoutMs: spec.startTimeoutMs,
			cancelGraceMs: spec.cancelGraceMs,
			disposeEofGraceMs: spec.disposeEofGraceMs,
			disposeGraceMs: spec.disposeGraceMs,
			spawn: spec.spawn,
			warn: (message, error) => {
				ctx.logger.warn(`harness-engine-acp "${id}": ${message}: %o`, error);
			}
		};
		return {
			id,
			displayName: name,
			preset: "harness-" + id,
			launch: {
				command,
				args
			},
			routes: harnessRoutes({ [id]: {
				displayName: name,
				models: [{ id: model }]
			} }, (route) => route.models),
			defaultModel: {
				provider: id,
				model
			},
			permission: {
				presets: {},
				fallback: "ask"
			},
			idleTimeoutMs: resolved.idleTimeoutMs,
			open: (request) => openAcpConversation(custom, request)
		};
	}), "harness-engine-acp factory");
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
		} catch {}
		fileWatcher = void 0;
		fileDir = void 0;
		fileBase = void 0;
	}
	function schedule() {
		if (timer !== void 0) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = void 0;
			invalidateAgyCatalog();
			refresh();
			attachFileWatcher();
			const next = catalogKey(routes);
			if (next === previous) return;
			previous = next;
			for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
		}, 200);
	}
	function attachFileWatcher() {
		const file = fileOf();
		if (file === void 0) {
			closeFileWatcher();
			return;
		}
		const dir = dirname(file);
		const base = basename(file);
		if (fileWatcher !== void 0 && dir === fileDir && base === fileBase) return;
		closeFileWatcher();
		try {
			const watcher = watch(dir, { persistent: false }, (_event, filename) => {
				if (filename != null && basename(filename.toString()) !== base) return;
				schedule();
			});
			watcher.on("error", (error) => {
				ctx.logger.warn(`harness-engine-acp "${engine}": stopped watching ${file}: %o`, error);
				if (fileWatcher === watcher) closeFileWatcher();
			});
			fileWatcher = watcher;
			fileDir = dir;
			fileBase = base;
		} catch (error) {
			const detail = error instanceof Error ? error.message : "watch failed";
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
					if (filename != null && basename(filename.toString()) !== settingsBase) return;
					schedule();
				});
				settingsWatcher.on("error", (error) => {
					ctx.logger.warn(`harness-engine-acp "${engine}": stopped watching CC Switch settings: %o`, error);
					try {
						settingsWatcher?.close();
					} catch {}
					settingsWatcher = void 0;
				});
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : "watch failed";
			ctx.logger.warn(`harness-engine-acp "${engine}": not watching CC Switch settings: ${detail}`);
		}
	}
	ctx.effect(() => () => {
		if (timer !== void 0) clearTimeout(timer);
		closeFileWatcher();
		try {
			settingsWatcher?.close();
		} catch {}
		settingsWatcher = void 0;
	}, `harness-engine-acp "${engine}": catalog watch`);
}
/** Expand a leading `~` in a configured watch path. */
function expandCatalogPath(file) {
	if (file === "~") return homedir();
	if (file.startsWith("~/") || file.startsWith("~\\")) return join(homedir(), file.slice(2));
	return file;
}
function toModelConfig(model) {
	return {
		id: model.id,
		name: model.name,
		default: model.default,
		...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
		efforts: [...model.efforts],
		...model.defaultEffort === void 0 ? {} : { defaultEffort: model.defaultEffort },
		inputModalities: [...model.inputModalities]
	};
}
function modelCatalogKey(models) {
	return models.map((model) => `${model.id}\t${model.name}\t${model.default === true ? "default" : "other"}\t${model.contextWindow ?? ""}\t${model.defaultEffort ?? ""}\t${(model.efforts ?? []).join(",")}\t${(model.inputModalities ?? ["text"]).join(",")}`).join("\n");
}
function catalogKey(routes) {
	return Object.entries(routes).map(([provider, route]) => `${provider}\n${route.models.map((model) => `${model.id}\t${model.name}\t${model.contextWindow ?? ""}\t${model.defaultEffort ?? ""}\t${(model.efforts ?? []).join(",")}\t${(model.inputModalities ?? ["text"]).join(",")}`).join("\n")}`).join("\n");
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map