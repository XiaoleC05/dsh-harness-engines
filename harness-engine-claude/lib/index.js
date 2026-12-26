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
	const args = [...spec.args];
	if (!args.includes("--forward-subagent-text")) args.push("--forward-subagent-text");
	args.push("--model", model);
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
const PRIVATE_AGENT_TOOLS = new Set(["Agent", "Task"]);
const AGENT_INPUT_KEYS = [
	"name",
	"subagent_type",
	"agent_type",
	"model",
	"run_in_background",
	"resume",
	"max_turns",
	"mode",
	"isolation",
	"team_name",
	"cwd",
	"effort"
];
const RAW_OUTPUT_CLIP = 2e3;
const RAW_OUTPUT_TOTAL = 4e3;
const RAW_OUTPUT_ITEMS = 40;
const RAW_OUTPUT_DEPTH = 5;
const DIFF_CLIP = 12e3;
const DIFF_LIMIT = 20;
const ERROR_CLIP = 500;
const DESCRIPTION_CLIP = 500;
/** Adapter-side bound for a child's prompt or final reply; the child log clips further. */
const CHILD_TEXT_CLIP = 64e3;
function clipped(text, max) {
	return text.length <= max ? text : `${text.slice(0, max)}…[已截断 ${text.length - max} 字符]`;
}
function firstLine(text, max) {
	if (text === void 0) return void 0;
	const line = text.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
	return line === void 0 ? void 0 : clipped(line, max);
}
function numericField(source, keys) {
	if (source === void 0) return void 0;
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
}
function countField(source, keys) {
	const value = numericField(source, keys);
	return value !== void 0 && Number.isSafeInteger(value) && value >= 0 ? value : void 0;
}
function exitCodeOf(raw) {
	if (raw === void 0) return void 0;
	return numericField(raw, [
		"exitCode",
		"exit_code",
		"returnCode",
		"return_code"
	]) ?? numericField(objectOf(raw.result), [
		"exitCode",
		"exit_code",
		"returnCode",
		"return_code"
	]);
}
/** Copy engine payload into bounded, JSON-safe data for rawOutput snapshots. */
function compactRaw(value, depth = 0, budget = { chars: 0 }) {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
	if (typeof value === "string") {
		const remaining = Math.max(0, RAW_OUTPUT_TOTAL - budget.chars);
		const text = clipped(value, Math.min(RAW_OUTPUT_CLIP, remaining));
		budget.chars += text.length;
		return text;
	}
	if (typeof value !== "object" || budget.chars >= RAW_OUTPUT_TOTAL) return void 0;
	if (depth >= RAW_OUTPUT_DEPTH) return "[嵌套过深]";
	try {
		if (Array.isArray(value)) {
			const out = [];
			for (const item of value.slice(0, RAW_OUTPUT_ITEMS)) {
				if (budget.chars >= RAW_OUTPUT_TOTAL) break;
				const clean = compactRaw(item, depth + 1, budget);
				if (clean !== void 0) out.push(clean);
			}
			if (value.length > RAW_OUTPUT_ITEMS) out.push(`…[其余 ${value.length - RAW_OUTPUT_ITEMS} 项已省略]`);
			return out;
		}
		const source = value;
		const out = {};
		for (const key of Object.keys(source).slice(0, RAW_OUTPUT_ITEMS)) {
			if (PRIVATE_RAW_KEYS.has(key)) continue;
			if (budget.chars >= RAW_OUTPUT_TOTAL) {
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
			const clean = compactRaw(item, depth + 1, budget);
			if (clean !== void 0) out[clipped(key, 100)] = clean;
		}
		return out;
	} catch {
		return "[无法序列化]";
	}
}
function pickRaw(source, keys) {
	const out = {};
	const budget = { chars: 0 };
	for (const key of keys) {
		if (!Object.hasOwn(source, key)) continue;
		let value;
		try {
			value = source[key];
		} catch {
			continue;
		}
		if (value === void 0 || typeof value === "function" || typeof value === "symbol") continue;
		const clean = compactRaw(value, 0, budget);
		if (clean !== void 0) out[clipped(key, 100)] = clean;
	}
	return Object.keys(out).length > 0 ? out : void 0;
}
const PRIVATE_RAW_KEYS = new Set([
	"prompt",
	"description",
	"summary",
	"result",
	"originalFile",
	"outputFile",
	"data"
]);
/** Keep only safe routing metadata of a subagent tool input; task prompts and descriptions never leave. */
function safeAgentInput(value) {
	const source = objectOf(value) ?? {};
	const out = {};
	for (const key of AGENT_INPUT_KEYS) {
		const item = source[key];
		if (typeof item === "string") {
			const safe = key === "name" ? agentName(item) : clipped(item, 500);
			if (safe !== void 0) out[key] = safe;
		} else if (typeof item === "boolean" || typeof item === "number") out[key] = item;
	}
	return out;
}
/** Bounded, non-private metadata of a subagent tool result. */
function agentRawOutput(raw) {
	const out = {};
	for (const key of [
		"status",
		"agentId",
		"isAsync",
		"totalDurationMs",
		"totalTokens",
		"totalToolUseCount"
	]) {
		const value = raw[key];
		if (typeof value === "string") out[key] = clipped(value, 200);
		else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
		else if (typeof value === "boolean") out[key] = value;
	}
	const usage = objectOf(raw.usage);
	if (usage !== void 0) {
		const picked = pickRaw(usage, [
			"total_tokens",
			"totalTokens",
			"duration_ms",
			"durationMs",
			"tool_uses",
			"toolUses"
		]);
		if (picked !== void 0) out.usage = picked;
	}
	return Object.keys(out).length > 0 ? out : void 0;
}
/** Readable result text from a string or an array of text/image/resource blocks; image bytes are never copied. */
function toolResultText(content) {
	const parts = [];
	const imageMediaTypes = [];
	const pushBlock = (block) => {
		if (typeof block === "string") {
			if (block) parts.push(block);
			return;
		}
		const item = objectOf(block);
		if (item === void 0) return;
		if (item.type === "text" && typeof item.text === "string") {
			if (item.text) parts.push(item.text);
			return;
		}
		if (item.type === "image") {
			const source = objectOf(item.source);
			const media = textOf(source?.media_type) ?? textOf(source?.mediaType) ?? "image";
			imageMediaTypes.push(media);
			parts.push(`[图片: ${media}]`);
			return;
		}
		if (item.type === "resource" || item.type === "resource_link") {
			const uri = textOf(objectOf(item.resource)?.uri) ?? textOf(item.uri);
			if (uri !== void 0) parts.push(`[资源: ${uri}]`);
			return;
		}
		if (typeof item.type === "string") parts.push(`[${clipped(item.type, 40)}]`);
	};
	if (typeof content === "string") {
		if (content) parts.push(content);
	} else if (Array.isArray(content)) for (const block of content) pushBlock(block);
	else {
		const item = objectOf(content);
		if (item?.type === "text" && typeof item.text === "string" && item.text) parts.push(item.text);
	}
	return {
		text: parts.join("\n"),
		imageMediaTypes
	};
}
function fallbackOutput(raw) {
	if (raw === void 0) return void 0;
	const pieces = [];
	for (const key of ["stdout", "stderr"]) {
		const value = textOf(raw[key]);
		if (value !== void 0) pieces.push(value);
	}
	if (pieces.length > 0) return pieces.join("\n");
	for (const key of ["result", "output"]) {
		const value = textOf(raw[key]);
		if (value !== void 0) return value;
	}
	return textOf(objectOf(raw.file)?.content);
}
function filePathOf(raw, input) {
	const file = objectOf(raw?.file);
	return textOf(raw?.filePath) ?? textOf(raw?.file_path) ?? textOf(file?.filePath) ?? textOf(file?.file_path) ?? textOf(input?.file_path) ?? textOf(input?.filePath) ?? textOf(input?.path);
}
function readRawOutput(raw) {
	const out = {};
	if (typeof raw.type === "string") out.type = clipped(raw.type, 40);
	if (typeof raw.isImage === "boolean") out.isImage = raw.isImage;
	const file = objectOf(raw.file);
	if (file !== void 0) {
		const meta = {};
		for (const key of [
			"filePath",
			"numLines",
			"startLine",
			"totalLines",
			"endLine"
		]) {
			const value = file[key];
			if (typeof value === "string") meta[key] = clipped(value, 500);
			else if (typeof value === "number" && Number.isFinite(value)) meta[key] = value;
		}
		if (Object.keys(meta).length > 0) out.file = meta;
	}
	return Object.keys(out).length > 0 ? out : void 0;
}
/** Compact structured result per tool; large or private fields are omitted rather than duplicated. */
function rawOutputOf(name, raw) {
	if (raw === void 0) return void 0;
	switch (name) {
		case "Bash":
		case "PowerShell": return pickRaw(raw, [
			"stdout",
			"stderr",
			"interrupted",
			"isImage",
			"backgroundTaskId",
			"exitCode",
			"exit_code",
			"returnCode",
			"signal"
		]);
		case "Read": return readRawOutput(raw);
		case "Edit":
		case "MultiEdit":
		case "NotebookEdit": return pickRaw(raw, [
			"filePath",
			"file_path",
			"userModified",
			"replaceAll",
			"type"
		]);
		case "Write": return pickRaw(raw, [
			"type",
			"filePath",
			"file_path"
		]);
		case "Grep":
		case "Glob": return pickRaw(raw, [
			"filenames",
			"numFiles",
			"numLines",
			"durationMs",
			"mode"
		]);
		case "WebFetch": return pickRaw(raw, [
			"bytes",
			"code",
			"codeText",
			"durationMs",
			"url"
		]);
		default: return pickRaw(raw, Object.keys(raw).filter((key) => !PRIVATE_RAW_KEYS.has(key)));
	}
}
/** Rebuild the old and new text of a Claude structuredPatch, dropping hunk structure and newline notes. */
function reconstructPatch(value) {
	if (!Array.isArray(value)) return void 0;
	let oldText = "";
	let newText = "";
	let changed = false;
	const limit = DIFF_CLIP * 2;
	for (const hunk of value.slice(0, 40)) {
		const lines = objectOf(hunk)?.lines;
		if (!Array.isArray(lines)) continue;
		for (const line of lines) {
			if (typeof line !== "string") continue;
			if (line.startsWith("\\")) continue;
			if (line.startsWith("+")) {
				newText += `${line.slice(1)}\n`;
				changed = true;
			} else if (line.startsWith("-")) {
				oldText += `${line.slice(1)}\n`;
				changed = true;
			} else if (line.startsWith(" ")) {
				const body = `${line.slice(1)}\n`;
				oldText += body;
				newText += body;
			} else if (line === "") {
				oldText += "\n";
				newText += "\n";
			}
			if (oldText.length + newText.length > limit) break;
		}
		if (oldText.length + newText.length > limit) break;
	}
	if (!changed) return void 0;
	return {
		oldText: oldText.length > 0 ? clipped(oldText, DIFF_CLIP) : null,
		newText: clipped(newText, DIFF_CLIP)
	};
}
function diffOf(name, input, raw) {
	const path = filePathOf(raw, input) ?? "";
	if (name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") {
		if (name === "MultiEdit" && Array.isArray(input?.edits)) {
			const diffs = [];
			for (const edit of input.edits.slice(0, DIFF_LIMIT)) {
				const entry = objectOf(edit);
				const oldText = textOf(entry?.old_string);
				const newText = typeof entry?.new_string === "string" ? entry.new_string : void 0;
				if (oldText === void 0 || newText === void 0) continue;
				diffs.push({
					path,
					oldText: clipped(oldText, DIFF_CLIP),
					newText: clipped(newText, DIFF_CLIP)
				});
			}
			if (diffs.length > 0) return diffs;
		}
		const patched = reconstructPatch(raw?.structuredPatch);
		if (patched !== void 0) return [{
			path,
			...patched
		}];
		const oldText = textOf(raw?.oldString) ?? textOf(input?.old_string);
		const newText = typeof raw?.newString === "string" ? raw.newString : typeof input?.new_string === "string" ? input.new_string : void 0;
		if (oldText !== void 0 && newText !== void 0) return [{
			path,
			oldText: clipped(oldText, DIFF_CLIP),
			newText: clipped(newText, DIFF_CLIP)
		}];
		return;
	}
	if (name === "Write") {
		const patched = reconstructPatch(raw?.structuredPatch);
		if (patched !== void 0 && patched.newText.length > 0) return [{
			path,
			...patched
		}];
		const newText = typeof raw?.content === "string" ? raw.content : typeof input?.content === "string" ? input.content : void 0;
		if (newText === void 0) return void 0;
		return [{
			path,
			oldText: typeof raw?.originalFile === "string" ? clipped(raw.originalFile, DIFF_CLIP) : null,
			newText: clipped(newText, DIFF_CLIP)
		}];
	}
	const patched = reconstructPatch(raw?.structuredPatch);
	return patched === void 0 ? void 0 : [{
		path,
		...patched
	}];
}
function locationsOf(name, input, raw) {
	const filenames = raw?.filenames;
	if (Array.isArray(filenames)) {
		const paths = filenames.filter((value) => typeof value === "string" && value.length > 0).slice(0, 40);
		if (paths.length > 0) return paths.map((entry) => ({ path: clipped(entry, 500) }));
	}
	const path = name === "Read" || name === "Edit" || name === "MultiEdit" || name === "Write" || name === "NotebookEdit" ? filePathOf(raw, input) : void 0;
	if (path === void 0) return void 0;
	let line;
	if (name === "Read") {
		for (const value of [
			objectOf(raw?.file)?.startLine,
			raw?.startLine,
			raw?.start_line,
			raw?.line
		]) if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			line = Math.trunc(value);
			break;
		}
	}
	return [{
		path: clipped(path, 500),
		...line === void 0 ? {} : { line }
	}];
}
/** Engine tool name to a card category; only terminal-style tools fall back to execute. */
function toolKindOf(name) {
	if (name.startsWith("mcp__")) return "mcp";
	switch (name) {
		case "Read": return "read";
		case "Edit":
		case "Write":
		case "MultiEdit":
		case "NotebookEdit": return "edit";
		case "Grep":
		case "Glob": return "search";
		case "WebFetch":
		case "WebSearch": return "web";
		case "Agent":
		case "Task": return "tool";
		default: return "execute";
	}
}
function toolStart(name, rawInput) {
	const agent = PRIVATE_AGENT_TOOLS.has(name);
	const input = agent ? safeAgentInput(rawInput) : rawInput === void 0 ? {} : rawInput;
	const description = agent ? void 0 : textOf(objectOf(input)?.description);
	const clippedDescription = description === void 0 ? void 0 : clipped(description, DESCRIPTION_CLIP);
	return {
		tool: {
			title: name,
			toolKind: toolKindOf(name),
			name,
			input,
			...clippedDescription === void 0 ? {} : { description: clippedDescription }
		},
		detail: {
			name,
			input,
			...clippedDescription === void 0 ? {} : { description: clippedDescription }
		}
	};
}
/** Combine the accumulated tool_use snapshot with one tool_result; name and input are always repeated. */
function toolResultDetail(tool, block, raw) {
	const failed = block.is_error === true;
	const detail = {
		name: tool.name,
		input: tool.input
	};
	if (tool.description !== void 0) detail.description = tool.description;
	if (PRIVATE_AGENT_TOOLS.has(tool.name)) {
		if (failed) detail.error = "子代理执行失败";
		const agentRaw = raw === void 0 ? void 0 : agentRawOutput(raw);
		if (agentRaw !== void 0) detail.rawOutput = agentRaw;
		return detail;
	}
	const content = toolResultText(block.content);
	const rawOutput = rawOutputOf(tool.name, raw);
	if (rawOutput !== void 0) detail.rawOutput = rawOutput;
	const output = content.text.length > 0 ? content.text : fallbackOutput(raw);
	if (output !== void 0 && output.length > 0) detail.output = output;
	const exitCode = exitCodeOf(raw);
	if (exitCode !== void 0) detail.exitCode = exitCode;
	const signal = textOf(raw?.signal) ?? textOf(raw?.signalName);
	if (signal !== void 0) detail.signal = clipped(signal, 80);
	const input = objectOf(tool.input);
	if (!failed) {
		const diffs = diffOf(tool.name, input, raw);
		if (diffs !== void 0 && diffs.length > 0) detail.diffs = diffs;
	}
	const locations = locationsOf(tool.name, input, raw);
	if (locations !== void 0 && locations.length > 0) detail.locations = locations;
	if (failed) {
		const structuredError = textOf(raw?.error) ?? textOf(raw?.message) ?? textOf(raw?.stderr);
		detail.error = firstLine(content.text, ERROR_CLIP) ?? firstLine(structuredError, ERROR_CLIP) ?? "工具执行失败";
	}
	return detail;
}
function sameJson(left, right) {
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}
function activityLabel(value) {
	const text = textOf(value)?.trim();
	return text && /^[\p{L}\p{N}_.:/-]{1,64}$/u.test(text) ? text : void 0;
}
function modelName(value) {
	const text = textOf(value)?.trim();
	return text && /^[\p{L}\p{N}_.:/@[\]-]{1,120}$/u.test(text) ? text : void 0;
}
const RECENT_LIMIT = 8;
function agentName(value) {
	const name = textOf(value)?.trim();
	return name && /^[\p{L}\p{N}_.: -]{1,64}$/u.test(name) ? name : void 0;
}
function finished(status) {
	return status === "completed" || status === "failed" || status === "stopped";
}
/** Claude reports a tool use before assigning a task id. The tracker owns the subagent identity:
* status metadata feeds the parent panel, while prompts, reasoning, words, and tool activity of a
* child travel only to its read-only child session, never into parent events, cards, or logs. */
var ClaudeSubagents = class {
	sink;
	tasks = /* @__PURE__ */ new Map();
	constructor(sink) {
		this.sink = sink;
	}
	snapshot() {
		const active = [];
		const recent = [];
		for (const [id, task] of this.tasks) {
			const settled = finished(task.status);
			let durationMs;
			if (settled) {
				const derived = task.finishedAt === void 0 ? void 0 : task.finishedAt - task.startedAt;
				const value = task.reportedDurationMs ?? derived;
				if (value !== void 0 && Number.isFinite(value) && value >= 0) durationMs = value;
			}
			const entry = {
				id,
				...task.name === void 0 ? {} : { name: task.name },
				status: task.status,
				...task.role === void 0 ? {} : { role: task.role },
				...task.model === void 0 ? {} : { model: task.model },
				startedAt: task.startedAt,
				...task.finishedAt === void 0 ? {} : { finishedAt: task.finishedAt },
				...durationMs === void 0 ? {} : { durationMs },
				...task.tokens === void 0 ? {} : { tokens: task.tokens },
				...task.parentId === void 0 ? {} : { parentId: task.parentId },
				...task.status === "running" && task.lastActivity !== void 0 ? { lastActivity: task.lastActivity } : {},
				...task.reportedBackground === void 0 ? {} : { background: task.reportedBackground }
			};
			(settled ? recent : active).push(entry);
		}
		return [...active, ...recent];
	}
	finish(id, task, status) {
		if (finished(task.status)) return;
		task.status = status;
		task.finishedAt = Date.now();
		delete task.lastActivity;
		delete task.pendingTerminal;
		this.fire(task, id, {
			kind: "end",
			subagentId: id,
			status,
			finishedAt: task.finishedAt,
			...task.tokens === void 0 ? {} : { tokens: task.tokens }
		});
		this.tasks.delete(id);
		this.tasks.set(id, task);
		if (this.tasks.size > RECENT_LIMIT) {
			const recent = [...this.tasks].filter(([, value]) => finished(value.status));
			if (recent.length > RECENT_LIMIT) this.tasks.delete(recent[0][0]);
		}
	}
	/** Emit a fallback final answer once per flight, and never beside text the child already forwarded. */
	answer(id, task, text) {
		if (text.length === 0 || task.forwardedText === true || task.answered === true) return;
		task.answered = true;
		this.fire(task, id, {
			kind: "text",
			subagentId: id,
			text: clipped(text, CHILD_TEXT_CLIP),
			phase: "answer"
		});
	}
	endTurn() {
		for (const [id, task] of [...this.tasks]) {
			if (finished(task.status)) continue;
			if (task.pendingTerminal !== void 0) {
				this.finish(id, task, task.pendingTerminal);
				continue;
			}
			const unconfirmed = task.status === "starting" && id === task.call;
			if (!task.background || unconfirmed) this.finish(id, task, "stopped");
		}
	}
	/** Close every still-active flight when the process is released or gone: proven terminals keep their status. */
	close() {
		for (const [id, task] of [...this.tasks]) {
			if (finished(task.status)) continue;
			this.finish(id, task, task.pendingTerminal ?? "stopped");
		}
	}
	byCall(call) {
		for (const entry of this.tasks) if (entry[1].call === call) return entry;
	}
	/** The task keyed by an engine task id, or still by its launching tool call. */
	locate(call) {
		const direct = this.tasks.get(call);
		if (direct !== void 0) return [call, direct];
		return this.byCall(call);
	}
	/** Emit one child event, announcing `start` and the held prompt before the first content. */
	fire(task, id, event) {
		if (!task.announced) {
			task.announced = true;
			this.sink({
				kind: "start",
				subagentId: id,
				startedAt: task.startedAt,
				...task.name === void 0 ? {} : { name: task.name },
				...task.role === void 0 ? {} : { role: task.role },
				...task.model === void 0 ? {} : { model: task.model }
			});
		}
		if (event.kind !== "prompt" && task.pendingPrompt !== void 0) {
			const prompt = task.pendingPrompt;
			delete task.pendingPrompt;
			this.sink({
				kind: "prompt",
				subagentId: id,
				text: prompt
			});
		}
		this.sink(event);
	}
	/** Read only safe metadata fields (role, model, usage, activity label) from a lifecycle message. */
	meta(task, message) {
		const role = agentName(message.subagent_type) ?? agentName(message.agentType) ?? agentName(message.agent_type);
		if (role !== void 0) task.role = role;
		const model = modelName(message.model);
		if (model !== void 0) task.model = model;
		const parent = textOf(message.parent_agent_id) ?? textOf(message.parent_task_id) ?? textOf(message.parentId) ?? textOf(message.parent_id);
		if (parent !== void 0 && parent !== task.call) task.parentId = clipped(parent, 120);
		const activity = activityLabel(message.last_tool_name) ?? activityLabel(message.lastToolName) ?? activityLabel(message.last_activity) ?? activityLabel(message.lastActivity);
		if (activity !== void 0) task.lastActivity = activity;
	}
	usage(task, source) {
		if (source === void 0) return;
		const usage = objectOf(source.usage);
		const tokens = countField(usage, [
			"total_tokens",
			"totalTokens",
			"tokens",
			"total"
		]) ?? countField(source, [
			"total_tokens",
			"totalTokens",
			"tokens"
		]);
		if (tokens !== void 0) task.tokens = tokens;
		const duration = numericField(usage, [
			"duration_ms",
			"durationMs",
			"duration"
		]) ?? numericField(source, [
			"duration_ms",
			"durationMs",
			"totalDurationMs"
		]);
		if (duration !== void 0 && duration >= 0) task.reportedDurationMs = duration;
	}
	/** One of the child's own messages (`parent_tool_use_id` set): words, reasoning, and tool calls
	* flow only to its read-only child session; the serving model and activity label stay as the
	* parent-visible metadata. Nothing from the sidechain reaches the parent body. */
	sidechain(call, message) {
		if (call === void 0) return;
		const located = this.locate(call);
		if (located === void 0) return;
		const [id, task] = located;
		if (finished(task.status)) return;
		const assistant = objectOf(message.message);
		const model = modelName(assistant?.model);
		if (model !== void 0) task.model = model;
		const content = assistant?.content;
		if (!Array.isArray(content)) return;
		for (const block of content) {
			const item = objectOf(block);
			if (item === void 0) continue;
			if (item.type === "text") {
				const text = textOf(item.text);
				if (text !== void 0) {
					task.forwardedText = true;
					this.fire(task, id, {
						kind: "text",
						subagentId: id,
						text: clipped(text, CHILD_TEXT_CLIP)
					});
				}
			} else if (item.type === "thinking" || item.type === "reasoning") {
				const text = textOf(item.thinking) ?? textOf(item.text);
				if (text !== void 0) this.fire(task, id, {
					kind: "reasoning",
					subagentId: id,
					text: clipped(text, CHILD_TEXT_CLIP)
				});
			} else if (item.type === "tool_use") {
				const callId = textOf(item.id);
				if (callId === void 0) continue;
				const name = textOf(item.name) ?? "tool";
				const activity = activityLabel(name);
				if (activity !== void 0) task.lastActivity = activity;
				const { tool, detail } = toolStart(name, item.input);
				task.childTools.set(callId, tool);
				this.fire(task, id, {
					kind: "tool",
					subagentId: id,
					callId,
					status: "in_progress",
					title: tool.title,
					toolKind: tool.toolKind,
					detail
				});
			}
		}
	}
	/** One of the child's own tool results; only a call whose tool_use was seen settles a card. */
	sidechainResult(call, message) {
		if (call === void 0) return;
		const located = this.locate(call);
		if (located === void 0) return;
		const [id, task] = located;
		if (finished(task.status)) return;
		const content = objectOf(message.message)?.content;
		if (!Array.isArray(content)) return;
		const blocks = content.map((block) => objectOf(block)).filter((item) => item?.type === "tool_result" && typeof item.tool_use_id === "string");
		const structured = blocks.length === 1 ? objectOf(message.tool_use_result) : void 0;
		for (const item of blocks) {
			const callId = item.tool_use_id;
			const tool = task.childTools.get(callId);
			if (tool === void 0) continue;
			task.childTools.delete(callId);
			const failed = item.is_error === true;
			this.fire(task, id, {
				kind: "tool",
				subagentId: id,
				callId,
				status: failed ? "failed" : "completed",
				title: tool.title,
				toolKind: tool.toolKind,
				detail: toolResultDetail(tool, item, structured)
			});
		}
	}
	start(call, input) {
		const name = agentName(input?.name) ?? agentName(input?.subagent_type);
		const role = agentName(input?.subagent_type) ?? agentName(input?.agent_type);
		const model = modelName(input?.model);
		const reported = typeof input?.run_in_background === "boolean" ? input.run_in_background : void 0;
		const existing = this.byCall(call);
		if (existing && !finished(existing[1].status)) {
			if (name) existing[1].name = name;
			if (existing[1].role === void 0 && role !== void 0) existing[1].role = role;
			if (existing[1].model === void 0 && model !== void 0) existing[1].model = model;
			if (reported !== void 0) {
				existing[1].background = reported;
				existing[1].reportedBackground = reported;
			}
			return;
		}
		const prompt = clipped(textOf(input?.prompt) ?? textOf(input?.description) ?? "", CHILD_TEXT_CLIP);
		this.tasks.set(call, {
			call,
			name,
			background: reported === true,
			status: "starting",
			startedAt: Date.now(),
			childTools: /* @__PURE__ */ new Map(),
			...prompt.length > 0 ? { pendingPrompt: prompt } : {},
			...role === void 0 ? {} : { role },
			...model === void 0 ? {} : { model },
			...reported === void 0 ? {} : { reportedBackground: reported }
		});
	}
	/** Settle one child's launching call. `answer` is the child's final report text, when settled. */
	result(call, failed, result, answer = "") {
		const entry = this.locate(call);
		if (!entry || finished(entry[1].status)) return;
		const [id, task] = entry;
		this.usage(task, result);
		task.launchResolved = true;
		if (failed) {
			this.finish(id, task, "failed");
			return;
		}
		if (result?.status === "async_launched") {
			task.background = true;
			task.reportedBackground = true;
			task.status = "running";
			const agentId = textOf(result.agentId);
			if (id === call && agentId) {
				this.tasks.delete(id);
				this.tasks.set(agentId, task);
			}
			return;
		}
		if (task.pendingTerminal !== void 0 || result?.status === "completed" || !task.background) {
			const status = task.pendingTerminal ?? "completed";
			if (status === "completed") this.answer(id, task, answer);
			this.finish(id, task, status);
			return;
		}
		if (task.status === "starting") task.status = "running";
	}
	system(id, message) {
		const call = textOf(message.tool_use_id);
		const prior = call === void 0 ? void 0 : this.byCall(call);
		const existing = this.tasks.get(id);
		const known = existing ?? prior?.[1];
		if (message.ambient === true || message.skip_transcript === true) {
			if (prior) this.tasks.delete(prior[0]);
			this.tasks.delete(id);
			return;
		}
		if (message.subtype === "task_started" || message.subtype === "task_progress") {
			const name = agentName(message.subagent_type);
			if (message.task_type !== "local_agent" && (message.task_type !== void 0 || !known && !name)) return;
			if (message.subtype === "task_progress" && (!known || finished(known.status))) return;
			let entry;
			if (message.subtype === "task_started") {
				const launching = prior !== void 0 && prior[1] !== existing && !finished(prior[1].status) ? prior[1] : void 0;
				if (launching !== void 0) {
					entry = launching;
					if (existing !== void 0) {
						if (!finished(existing.status)) this.finish(id, existing, "stopped");
						if (entry.name === void 0 && existing.name !== void 0) entry.name = existing.name;
						if (entry.role === void 0 && existing.role !== void 0) entry.role = existing.role;
						if (entry.model === void 0 && existing.model !== void 0) entry.model = existing.model;
						if (entry.parentId === void 0 && existing.parentId !== void 0) entry.parentId = existing.parentId;
					}
				} else if (existing !== void 0 && !finished(existing.status)) entry = existing;
				else {
					entry = {
						call: void 0,
						name: void 0,
						background: true,
						status: "running",
						startedAt: Date.now(),
						childTools: /* @__PURE__ */ new Map()
					};
					const identity = existing ?? prior?.[1];
					if (identity !== void 0) {
						if (identity.name !== void 0) entry.name = identity.name;
						if (identity.role !== void 0) entry.role = identity.role;
						if (identity.model !== void 0) entry.model = identity.model;
						if (identity.parentId !== void 0) entry.parentId = identity.parentId;
					}
				}
			} else entry = existing !== void 0 && !finished(existing.status) ? existing : prior[1];
			if (call !== void 0) entry.call = call;
			if (entry.name === void 0 && name !== void 0) entry.name = name;
			if (typeof message.is_backgrounded === "boolean") {
				entry.background = message.is_backgrounded;
				entry.reportedBackground = message.is_backgrounded;
			}
			entry.status = "running";
			this.meta(entry, message);
			this.usage(entry, message);
			if (prior !== void 0 && prior[0] !== id && prior[1] === entry) this.tasks.delete(prior[0]);
			this.tasks.set(id, entry);
			if (message.subtype === "task_started" && entry.pendingPrompt !== void 0) {
				const prompt = entry.pendingPrompt;
				delete entry.pendingPrompt;
				this.fire(entry, id, {
					kind: "prompt",
					subagentId: id,
					text: prompt
				});
			}
			return;
		}
		const task = existing ?? prior?.[1];
		if (!task || finished(task.status)) return;
		const patch = message.subtype === "task_updated" ? objectOf(message.patch) : void 0;
		const flag = typeof patch?.is_backgrounded === "boolean" ? patch.is_backgrounded : typeof message.is_backgrounded === "boolean" ? message.is_backgrounded : void 0;
		if (flag !== void 0) {
			task.background = flag;
			task.reportedBackground = flag;
		}
		this.meta(task, patch ?? {});
		this.meta(task, message);
		this.usage(task, patch);
		this.usage(task, message);
		const status = message.subtype === "task_notification" ? message.status : patch?.status;
		if (prior && prior[0] !== id && prior[1] === task) {
			this.tasks.delete(prior[0]);
			this.tasks.set(id, task);
		}
		if (status === "completed" && message.waiting_on_agents === true) task.status = "running";
		else if (status === "completed" || status === "failed" || status === "stopped") {
			const answer = status === "completed" ? textOf(message.result) ?? "" : "";
			if (answer.length > 0) {
				this.answer(id, task, answer);
				this.finish(id, task, status);
				return;
			}
			if (task.launchResolved === true) this.finish(id, task, status);
			else task.pendingTerminal = status;
		} else if (status === "killed") this.finish(id, task, "stopped");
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
			observeSubagentSessions: (listener) => session.observeSubagentSessions(listener),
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
	subagents = new ClaudeSubagents((event) => this.dispatchSubagentEvent(event));
	subagentListeners = /* @__PURE__ */ new Set();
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
	/**
	* Subscribe to the read-only transcript events of this conversation's subagents. The host writes
	* them only to each child Session's own durable log; a broken sink never breaks the engine stream.
	*/
	observeSubagentSessions(listener) {
		this.subagentListeners.add(listener);
		return () => {
			this.subagentListeners.delete(listener);
		};
	}
	dispatchSubagentEvent(event) {
		for (const listener of this.subagentListeners) try {
			listener(event);
		} catch {}
	}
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
			this.subagents.close();
			const turn = this.active;
			if (turn !== void 0) {
				this.settleNarrative(turn, false);
				turn.done.resolve(this.closedOutcome(turn.request));
			}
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
				protocolVersion: "1.0",
				forwardSubagentText: true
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
			if (this.active !== void 0) this.settleNarrative(this.active, false);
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
				tools: /* @__PURE__ */ new Map(),
				streamTools: /* @__PURE__ */ new Map(),
				held: []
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
			if (this.active !== void 0) this.settleNarrative(this.active, false);
			await this.close();
			return { kind: "cancelled" };
		} finally {
			if (this.active !== void 0) {
				this.settleNarrative(this.active, false);
				this.endRequest(this.active);
			}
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
			this.subagents.close();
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
	/**
	* Emit one completed internal request. A no-op outside an observed request, except a proven
	* tool_use boundary, which is emitted even when the request had no usage or first-token sample.
	*/
	endRequest(turn, completedAt = Date.now(), closed = false) {
		const meter = turn.meter;
		if (meter === void 0) {
			if (closed) turn.request.emit({
				kind: "step",
				completedAt,
				closed: true
			});
			return;
		}
		turn.meter = void 0;
		turn.closedMeterId = meter.messageId ?? "";
		if (meter.firstTokenAt === void 0 && meter.usage === void 0 && !closed) return;
		turn.request.emit({
			kind: "step",
			completedAt,
			...meter.startedAt === void 0 ? {} : { startedAt: meter.startedAt },
			...meter.firstTokenAt === void 0 ? {} : { firstTokenAt: meter.firstTokenAt },
			...meter.usage === void 0 ? {} : { usage: meter.usage },
			...closed ? { closed: true } : {}
		});
	}
	/** End a request proven complete by a tool_use response: every text, reasoning, and tool block was emitted. */
	closeStepBoundary(turn, state) {
		if (!state.toolUse || state.boundarySent === true) return;
		state.boundarySent = true;
		this.endRequest(turn, Date.now(), true);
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
		if (message.parent_tool_use_id != null && (type === "assistant" || type === "user")) {
			if (type === "assistant") this.subagents.sidechain(textOf(message.parent_tool_use_id), message);
			else this.subagents.sidechainResult(textOf(message.parent_tool_use_id), message);
			return;
		}
		const turn = this.active;
		if (turn === void 0) return;
		if (type === "stream_event") {
			if (message.parent_tool_use_id != null) return;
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
			else if (event?.type === "message_stop") {
				const state = turn.message;
				const toolBoundary = state?.stopReason === "tool_use" && turn.streamTools.size === 0;
				if (toolBoundary && state !== void 0) state.boundarySent = true;
				this.endRequest(turn, Date.now(), toolBoundary);
			} else if (event?.type === "content_block_start") {
				if (objectOf(event.content_block)?.type === "tool_use") this.markFirstToken(turn);
			} else if (event?.type === "content_block_delta") {
				const delta = objectOf(event.delta);
				if (delta?.type === "input_json_delta" && textOf(delta.partial_json) !== void 0) this.markFirstToken(turn);
			}
			this.onStream(turn, message.event);
			return;
		}
		if (type === "assistant") {
			const assistant = objectOf(message.message);
			if (assistant?.model !== "<synthetic>") {
				this.prepareAssistantRequest(turn, assistant);
				this.sampleUsage(turn, objectOf(assistant?.usage), textOf(assistant?.model));
			} else this.endRequest(turn);
			this.onAssistant(turn, message.message);
			return;
		}
		if (type === "user") {
			const content = objectOf(message.message)?.content;
			if (Array.isArray(content)) {
				const results = content.map((block) => objectOf(block)).filter((item) => item?.type === "tool_result" && typeof item.tool_use_id === "string");
				const structured = results.length === 1 ? objectOf(message.tool_use_result) : void 0;
				for (const item of results) {
					const callId = item.tool_use_id;
					const failed = item.is_error === true;
					const tool = turn.tools.get(callId);
					if (tool) {
						turn.request.emit({
							kind: "tool",
							title: tool.title,
							toolKind: tool.toolKind,
							callId,
							status: failed ? "failed" : "completed",
							detail: toolResultDetail(tool, item, structured)
						});
						turn.tools.delete(callId);
					}
					this.shellCalls.delete(callId);
					this.subagents.result(callId, failed, structured, failed ? "" : toolResultText(item.content).text);
				}
				this.releaseNarration(turn);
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
			turn.streamTools.clear();
			this.startMessage(turn, textOf(objectOf(record.message)?.id), "stream", true);
		}
		if (record?.type === "message_delta") {
			const stop = textOf(objectOf(record.delta)?.stop_reason);
			const state = turn.message;
			if (stop !== void 0 && state !== void 0) state.stopReason = stop;
			return;
		}
		if (record?.type === "message_stop") {
			this.finishStreamMessage(turn);
			return;
		}
		const streamIndex = typeof record?.index === "number" ? record.index : void 0;
		if (record?.type === "content_block_start" && streamIndex !== void 0) {
			const block = objectOf(record.content_block);
			if (block?.type === "tool_use") {
				this.markToolUse(turn, this.proseState(turn));
				turn.streamTools.set(streamIndex, {
					id: textOf(block.id),
					name: textOf(block.name) ?? "tool",
					initial: block.input,
					json: ""
				});
			}
			return;
		}
		const delta = objectOf(record?.delta);
		if (record?.type === "content_block_delta" && streamIndex !== void 0 && delta?.type === "input_json_delta") {
			const pending = turn.streamTools.get(streamIndex);
			const partial = delta.partial_json;
			if (pending !== void 0 && typeof partial === "string") pending.json += partial;
			return;
		}
		if (record?.type === "content_block_stop" && streamIndex !== void 0) {
			const pending = turn.streamTools.get(streamIndex);
			if (pending === void 0) return;
			turn.streamTools.delete(streamIndex);
			if (pending.id === void 0 || turn.tools.has(pending.id)) return;
			let input = pending.initial;
			if (pending.json.trim().length > 0) try {
				input = JSON.parse(pending.json);
			} catch {}
			this.recordToolUse(turn, pending.id, pending.name, input);
			return;
		}
		if (record?.type !== "content_block_delta" || delta === void 0) return;
		const index = typeof record?.index === "number" ? record.index : "*";
		if (delta.type === "text_delta") {
			const text = textOf(delta.text);
			if (text === void 0) return;
			this.markFirstToken(turn);
			turn.sawText = true;
			this.markStreamed(turn, "text", index);
			this.emitText(turn, this.proseState(turn), text);
			return;
		}
		if (delta.type === "thinking_delta") {
			const text = textOf(delta.thinking) ?? textOf(delta.text);
			if (text === void 0) return;
			this.markFirstToken(turn);
			this.markStreamed(turn, "reasoning", index);
			this.emitReasoning(turn, text);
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
	/** Open a new parent model message; unresolved prose of the previous one was not the trailing answer. */
	startMessage(turn, id, kind, streaming) {
		const previous = turn.message;
		if (previous !== void 0) {
			previous.streaming = false;
			if (previous.phase === void 0) this.resolveMessage(turn, previous, "commentary");
		}
		const next = {
			id,
			kind,
			streaming,
			sealed: false,
			toolUse: false,
			pending: []
		};
		turn.message = next;
		return next;
	}
	/** The model message currently receiving stream deltas, opened as a loose message when message_start was omitted. */
	proseState(turn) {
		const current = turn.message;
		if (current !== void 0 && (current.kind === "stream" || current.kind === "loose" && !current.sealed)) return current;
		return this.startMessage(turn, void 0, "loose", false);
	}
	/** Pick the model message an assistant snapshot belongs to; a standalone snapshot is one complete message. */
	snapshotState(turn, id, hasToolUse) {
		const current = turn.message;
		const attached = current !== void 0 && (current.kind === "stream" ? id === void 0 || current.id === void 0 || id === current.id : current.kind === "loose" && !current.sealed && (id === void 0 || current.id === void 0 || id === current.id));
		let state;
		if (attached) {
			state = current;
			if (state.id === void 0 && id !== void 0) state.id = id;
		} else {
			state = this.startMessage(turn, id, "snapshot", false);
			state.sealed = true;
		}
		if (hasToolUse) this.markToolUse(turn, state);
		else if (state.kind === "snapshot") this.resolveMessage(turn, state, "answer");
		return state;
	}
	/** A tool_use block in this message proves every text block it carries is progress narration. */
	markToolUse(turn, state) {
		state.toolUse = true;
		if (state.phase === void 0) this.resolveMessage(turn, state, "commentary");
	}
	/** Assign a proven phase to a message's pending text and release whatever is now in order. */
	resolveMessage(turn, state, phase) {
		if (state.phase !== void 0) return;
		state.phase = phase;
		for (const item of state.pending.splice(0)) {
			if (item.resolved) continue;
			item.resolved = true;
			item.phase = phase;
		}
		this.releaseNarration(turn);
	}
	/** A streamed model message ended: without tool_use and a non-final stop reason, its text is the answer. */
	finishStreamMessage(turn) {
		const state = turn.message;
		if (state === void 0 || state.kind !== "stream" || !state.streaming) return;
		state.streaming = false;
		if (state.phase !== void 0) return;
		const stop = state.stopReason;
		if (stop !== void 0 && stop !== "end_turn" && stop !== "stop_sequence") return;
		this.resolveMessage(turn, state, "answer");
	}
	/** Queue parent text until its message's phase is proven, then in order behind any unsettled tool call. */
	emitText(turn, state, text) {
		if (text.length === 0) return;
		const item = {
			kind: "text",
			text,
			blockers: new Set(turn.tools.keys()),
			resolved: false
		};
		turn.held.push(item);
		if (state.phase !== void 0) {
			item.resolved = true;
			item.phase = state.phase;
		} else state.pending.push(item);
		this.releaseNarration(turn);
	}
	/** Reasoning streams as received, or waits in order behind unsettled tools; it is never text or narration. */
	emitReasoning(turn, text) {
		if (text.length === 0) return;
		turn.held.push({
			kind: "reasoning",
			text,
			blockers: new Set(turn.tools.keys()),
			resolved: true
		});
		this.releaseNarration(turn);
	}
	/** Release held narration whose message phase is proven and whose tool calls have all settled, in held order. */
	releaseNarration(turn, all = false) {
		while (turn.held.length > 0) {
			const item = turn.held[0];
			if (!all && (!item.resolved || [...item.blockers].some((id) => turn.tools.has(id)))) return;
			turn.held.shift();
			turn.request.emit({
				kind: item.kind,
				text: item.text,
				...item.kind === "text" && item.phase !== void 0 ? { phase: item.phase } : {}
			});
		}
	}
	/**
	* Settle parent narrative before the terminal outcome. A completed turn proves its open trailing
	* text is the answer. A failed, cancelled, or closed turn releases everything already received in
	* order: proven phases stay, while text interrupted before its proof is emitted untagged.
	*/
	settleNarrative(turn, completed) {
		const state = turn.message;
		if (completed) {
			if (state !== void 0 && state.phase === void 0) this.resolveMessage(turn, state, "answer");
		} else if (state !== void 0) state.pending.length = 0;
		this.releaseNarration(turn, true);
	}
	onAssistant(turn, message) {
		const record = objectOf(message);
		const content = record?.content;
		if (!Array.isArray(content)) return;
		const hasToolUse = content.some((block) => objectOf(block)?.type === "tool_use");
		const state = this.snapshotState(turn, textOf(record?.id), hasToolUse);
		for (const block of content) {
			const item = objectOf(block);
			if (item === void 0) continue;
			if (item.type === "text") {
				if (this.consumeStreamed(turn, "text")) continue;
				const text = textOf(item.text);
				if (text !== void 0) {
					turn.sawText = true;
					this.emitText(turn, state, text);
				}
			} else if (item.type === "thinking" || item.type === "reasoning") {
				if (this.consumeStreamed(turn, "reasoning")) continue;
				const text = textOf(item.thinking) ?? textOf(item.text);
				if (text !== void 0) this.emitReasoning(turn, text);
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
				this.recordToolUse(turn, callId, name, item.input);
			}
		}
		if (state.kind === "loose") state.sealed = true;
		this.closeStepBoundary(turn, state);
	}
	/** Record one tool_use input and emit its in-progress snapshot; a repeated snapshot with the same input is not re-emitted. */
	recordToolUse(turn, callId, name, rawInput) {
		const { tool, detail } = toolStart(name, rawInput);
		const previous = turn.tools.get(callId);
		if (previous !== void 0 && sameJson(previous.input, tool.input)) return;
		turn.tools.set(callId, tool);
		turn.request.emit({
			kind: "tool",
			title: tool.title,
			toolKind: tool.toolKind,
			callId,
			status: "in_progress",
			detail
		});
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
			this.settleNarrative(turn, false);
			turn.done.resolve({ kind: "cancelled" });
			return;
		}
		const failed = message.is_error === true || typeof message.subtype === "string" && message.subtype.startsWith("error");
		this.settleNarrative(turn, !failed);
		if (!failed) {
			if (!turn.sawText) {
				const text = textOf(message.result);
				if (text !== void 0) turn.request.emit({
					kind: "text",
					text,
					phase: "answer"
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
		this.subagents.close();
		if (!this.protocolSettled) {
			this.protocolSettled = true;
			this.protocolReady.reject(error);
		}
		const turn = this.active;
		if (turn !== void 0) {
			this.settleNarrative(turn, false);
			turn.done.resolve({
				kind: "failed",
				code: "HARNESS_ENGINE_TURN_FAILED",
				message: `${this.spec.displayName} ${detailOf(error)}`
			});
		}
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
	"--forward-subagent-text",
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