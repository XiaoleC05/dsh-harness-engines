import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import z from "@deepseek-ai/schemastery";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
//#region lib/types/catalog.js
/** Local Pi catalog metadata. The CLI alone resolves provider credentials and request headers. */
const levels = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
function record(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
}
function text(value) {
	return typeof value === "string" && value.trim() && !/[\u0000-\u001f]/u.test(value) ? value.trim() : void 0;
}
/** Pi accepts comments in models.json. String literals can contain URLs or escaped quotes. */
function read(dir, file) {
	try {
		const source = readFileSync(join(dir, file), "utf8").replace(/^\uFEFF/u, "");
		const json = file === "models.json" ? source.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu, (match) => match.startsWith("/") ? " " : match) : source;
		return record(JSON.parse(json));
	} catch {
		return {};
	}
}
function thinking(row, previous) {
	if (row.reasoning === false) return [];
	if (row.reasoning !== true && !previous?.length) return [];
	const map = record(row.thinkingLevelMap);
	const base = previous?.length ? previous : levels.slice(0, 5);
	return levels.filter((level) => typeof map[level] === "string" || map[level] !== null && base.includes(level));
}
function piModel(id, row, prior) {
	const window = row.contextWindow;
	const contextWindow = typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : prior?.contextWindow ?? 128e3;
	const image = Array.isArray(row.input) ? row.input.includes("image") : prior?.inputModalities?.includes("image");
	const efforts = thinking(row, prior?.efforts);
	return {
		id,
		name: text(row.name) ?? prior?.name ?? id,
		contextWindow,
		inputModalities: image ? ["text", "image"] : ["text"],
		...efforts.length && { efforts },
		...prior?.defaultEffort && efforts.includes(prior.defaultEffort) && { defaultEffort: prior.defaultEffort }
	};
}
/** Resolve Pi provider names separately from the DSH route ids. Only registered DSH ids can change live. */
function readPiCatalog(dir, configured, registered) {
	const settings = read(dir, "settings.json");
	const providers = record(read(dir, "models.json").providers);
	const defaultProvider = text(settings.defaultProvider);
	const defaultModel = text(settings.defaultModel);
	const effort = text(settings.defaultThinkingLevel);
	const aliases = new Map(Object.entries(registered ?? {}).map(([key, provider]) => [key, provider]));
	if (!registered) {
		for (const [key, route] of Object.entries(configured)) aliases.set(key, route.provider ?? key);
		const known = new Set(aliases.values());
		for (const provider of [...Object.keys(providers), defaultProvider]) {
			if (!provider || known.has(provider) || !/^[\w.-]+$/u.test(provider)) continue;
			const key = `pi-${provider}`;
			if (!aliases.has(key)) aliases.set(key, provider);
			known.add(provider);
		}
	}
	const routes = Object.create(null);
	let selected;
	let marked;
	let first;
	for (const [key, provider] of aliases) {
		const route = Object.hasOwn(configured, key) ? configured[key] : void 0;
		const source = record(providers[provider]);
		const models = /* @__PURE__ */ new Map();
		for (const row of route?.models ?? []) {
			const { id, name, default: isDefault, ...fields } = row;
			models.set(id, {
				...fields,
				id,
				name: name ?? id
			});
			if (isDefault) marked ??= {
				provider: key,
				model: id
			};
		}
		if (defaultProvider === provider && defaultModel) {
			selected ??= {
				provider: key,
				model: defaultModel
			};
			if (!models.has(defaultModel)) models.set(defaultModel, {
				id: defaultModel,
				name: defaultModel
			});
		}
		for (const [id, patch] of Object.entries(record(source.modelOverrides))) if (text(id)) models.set(id, piModel(id, record(patch), models.get(id)));
		for (const candidate of Array.isArray(source.models) ? source.models : []) {
			const row = record(candidate);
			const id = text(row.id);
			if (id) models.set(id, piModel(id, row));
		}
		const list = Array.from(models.values(), (model) => effort && model.efforts?.includes(effort) ? {
			...model,
			defaultEffort: effort
		} : model);
		if (!list[0]) continue;
		first ??= {
			provider: key,
			model: list[0].id
		};
		routes[key] = {
			provider,
			models: list
		};
	}
	const selection = selected ?? marked ?? first;
	if (!selection) throw new Error("Pi needs a model in routes, settings.json or models.json");
	return {
		routes,
		selection
	};
}
//#endregion
//#region lib/types/conversation.js
/** Pi Coding Agent JSONL RPC. Each open conversation owns one persistent child process. */
function object(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function count(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function failure(error) {
	if (typeof error === "string" && /no api key|unauthorized|authentication|sign in|log.?in|401\b/i.test(error)) return {
		kind: "failed",
		code: "HARNESS_ENGINE_AUTH_REQUIRED",
		message: "Sign in to the selected provider in Pi and retry."
	};
	return {
		kind: "failed",
		code: "HARNESS_ENGINE_TURN_FAILED",
		message: "Pi could not complete this turn. Check the selected model and Pi configuration."
	};
}
function nonEmptyString(value) {
	return typeof value === "string" && value.length > 0 ? value : void 0;
}
function textBlocks(content) {
	if (!Array.isArray(content)) return void 0;
	const texts = [];
	for (const block of content) if (typeof block === "string") texts.push(block);
	else {
		const part = object(block);
		if (part?.type === "text" && typeof part.text === "string") texts.push(part.text);
	}
	return texts.length > 0 ? texts.join("\n") : void 0;
}
function structuredFields(result) {
	const fields = {};
	let found = false;
	for (const [key, value] of Object.entries(result)) {
		if (key === "content" || value === void 0) continue;
		fields[key] = value;
		found = true;
	}
	return found ? fields : void 0;
}
/** Read visible text and structured facts from a Pi tool result or partialResult. */
function resultFacts(value, partial) {
	if (typeof value === "string") return { output: value };
	const result = object(value);
	if (result === void 0) return value === void 0 || value === null ? {} : { rawOutput: value };
	const output = textBlocks(result.content);
	const details = object(result.details);
	const structured = object(result.structuredContent);
	const rawOutput = result.details !== void 0 ? result.details : partial ? void 0 : structuredFields(result);
	return {
		...output === void 0 ? {} : { output },
		...rawOutput === void 0 ? {} : { rawOutput },
		...details === void 0 ? {} : { details },
		...structured === void 0 ? {} : { structured },
		result
	};
}
function numberField(record, keys) {
	if (record === void 0) return void 0;
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
}
function patchPath(line) {
	let value = line.replace(/\t.*$/u, "").trim();
	if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) value = value.slice(1, -1);
	return value.length > 0 ? value : void 0;
}
/**
* Parse a standard unified patch into per-file hunk content. Pi's `edit` details carry a numbered
* display `diff` beside a unified `patch`; only hunks with `@@` headers produce diffs.
*/
function parseUnifiedPatch(text, fallbackPath) {
	const files = [];
	let current;
	let oldRemain = 0;
	let newRemain = 0;
	const start = () => {
		const file = {
			oldLines: [],
			newLines: [],
			hunks: 0
		};
		files.push(file);
		return file;
	};
	for (const line of text.split(/\r?\n/u)) {
		if (oldRemain > 0 || newRemain > 0) {
			if (line.startsWith("\\")) continue;
			const marker = line[0];
			if (marker === "-" && oldRemain > 0) {
				current.oldLines.push(line.slice(1));
				oldRemain--;
				continue;
			}
			if (marker === "+" && newRemain > 0) {
				current.newLines.push(line.slice(1));
				newRemain--;
				continue;
			}
			if ((marker === " " || line === "") && oldRemain > 0 && newRemain > 0) {
				const content = line.slice(1);
				current.oldLines.push(content);
				current.newLines.push(content);
				oldRemain--;
				newRemain--;
				continue;
			}
			oldRemain = 0;
			newRemain = 0;
		}
		if (line.startsWith("@@ ")) {
			const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
			if (header === null) continue;
			current ??= start();
			current.hunks++;
			oldRemain = header[2] === void 0 ? 1 : Number(header[2]);
			newRemain = header[4] === void 0 ? 1 : Number(header[4]);
		} else if (line.startsWith("diff --git ")) current = void 0;
		else if (line.startsWith("--- ")) {
			if (current === void 0 || current.oldPath !== void 0 || current.newPath !== void 0 || current.hunks > 0) current = start();
			current.oldPath = patchPath(line.slice(4));
		} else if (line.startsWith("+++ ")) {
			current ??= start();
			current.newPath = patchPath(line.slice(4));
		}
	}
	const diffs = [];
	for (const file of files) {
		if (file.hunks === 0) continue;
		let oldPath = file.oldPath;
		let newPath = file.newPath;
		if (oldPath?.startsWith("a/") && newPath?.startsWith("b/") && oldPath.slice(2) === newPath.slice(2)) {
			oldPath = oldPath.slice(2);
			newPath = newPath.slice(2);
		}
		const created = oldPath === "/dev/null";
		const deleted = newPath === "/dev/null";
		const path = deleted ? oldPath : newPath ?? oldPath ?? fallbackPath;
		if (path === void 0 || path === "" || path === "/dev/null") continue;
		diffs.push({
			path,
			oldText: created ? null : file.oldLines.join("\n"),
			newText: deleted ? "" : file.newLines.join("\n")
		});
	}
	return diffs;
}
function appendChange(diffs, value, fallbackPath) {
	const entry = object(value);
	if (entry === void 0) return;
	const path = nonEmptyString(entry.path) ?? fallbackPath;
	if (path !== void 0 && typeof entry.newText === "string") {
		diffs.push({
			path,
			oldText: typeof entry.oldText === "string" ? entry.oldText : null,
			newText: entry.newText
		});
		return;
	}
	for (const key of ["patch", "diff"]) {
		const patch = entry[key];
		if (typeof patch !== "string" || !patch) continue;
		const parsed = parseUnifiedPatch(patch, path);
		if (parsed.length > 0) {
			diffs.push(...parsed);
			return;
		}
	}
	if (Array.isArray(entry.changes)) for (const nested of entry.changes) appendChange(diffs, nested, path);
	if (Array.isArray(entry.diffs)) for (const nested of entry.diffs) appendChange(diffs, nested, path);
}
/** Extract only file changes Pi actually attached to `result.details`; unknown payloads yield none. */
function collectDiffs(details) {
	const diffs = [];
	const fallback = nonEmptyString(details.path);
	if (Array.isArray(details.diffs)) for (const item of details.diffs) appendChange(diffs, item, fallback);
	if (Array.isArray(details.changes)) for (const item of details.changes) appendChange(diffs, item, fallback);
	else {
		const changes = object(details.changes);
		if (changes !== void 0) for (const [path, item] of Object.entries(changes)) appendChange(diffs, item, path);
	}
	if (fallback !== void 0 && typeof details.newText === "string" && diffs.length === 0) diffs.push({
		path: fallback,
		oldText: typeof details.oldText === "string" ? details.oldText : null,
		newText: details.newText
	});
	for (const key of ["patch", "diff"]) {
		const patch = details[key];
		if (typeof patch !== "string" || !patch) continue;
		const parsed = parseUnifiedPatch(patch, fallback);
		if (parsed.length > 0) {
			diffs.push(...parsed);
			break;
		}
	}
	const unique = /* @__PURE__ */ new Map();
	for (const diff of diffs) unique.set(JSON.stringify([
		diff.path,
		diff.oldText,
		diff.newText
	]), diff);
	return unique.size > 0 ? [...unique.values()] : void 0;
}
function collectLocations(details, diffs) {
	const locations = [];
	if (Array.isArray(details.locations)) for (const value of details.locations) {
		const entry = object(value);
		const path = nonEmptyString(entry?.path);
		if (entry === void 0 || path === void 0) continue;
		const line = numberField(entry, ["line"]);
		locations.push({
			path,
			...line === void 0 ? {} : { line }
		});
	}
	const path = nonEmptyString(details.path);
	if (locations.length === 0 && path !== void 0) {
		const line = numberField(details, ["line", "firstChangedLine"]);
		locations.push({
			path,
			...line === void 0 ? {} : { line }
		});
	}
	if (locations.length === 0) {
		const first = diffs?.[0];
		const line = numberField(details, ["firstChangedLine"]);
		if (first !== void 0 && line !== void 0) locations.push({
			path: first.path,
			line
		});
	}
	return locations.length > 0 ? locations : void 0;
}
function summarizeError(text) {
	const line = text.split(/\r?\n/u).map((part) => part.trim()).find(Boolean);
	if (line === void 0) return void 0;
	return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}
function errorOf(facts) {
	for (const record of [
		facts.details,
		facts.structured,
		facts.result
	]) {
		if (record === void 0) continue;
		for (const key of ["error", "errorMessage"]) {
			const text = nonEmptyString(record[key]);
			const summary = text === void 0 ? void 0 : summarizeError(text);
			if (summary !== void 0) return summary;
		}
	}
	return facts.output === void 0 ? void 0 : summarizeError(facts.output);
}
function exitCodeOf(facts) {
	for (const record of [
		facts.details,
		facts.structured,
		facts.result
	]) {
		const value = numberField(record, ["exitCode", "exit_code"]);
		if (value !== void 0) return value;
	}
}
function signalOf(facts) {
	for (const record of [
		facts.details,
		facts.structured,
		facts.result
	]) {
		const signal = nonEmptyString(record?.signal);
		if (signal !== void 0) return signal;
	}
}
function toolNameOf(row) {
	return nonEmptyString(row.toolName);
}
/** Pi tool name to a card category, mirroring the other adapters; unknown names stay generic. */
function toolKindOf(name) {
	if (name.startsWith("mcp__")) return "mcp";
	switch (name) {
		case "read":
		case "find":
		case "ls": return "read";
		case "grep": return "search";
		case "edit":
		case "write": return "edit";
		case "bash": return "execute";
		default: return "tool";
	}
}
function startDetail(name, args) {
	return {
		name,
		...args === void 0 ? {} : { input: args }
	};
}
function updateDetail(call, row) {
	const facts = resultFacts(row.partialResult, true);
	const input = call.input !== void 0 ? call.input : row.args;
	return {
		name: call.name,
		...input === void 0 ? {} : { input },
		...facts.output === void 0 ? {} : { output: facts.output },
		...facts.rawOutput === void 0 ? {} : { rawOutput: facts.rawOutput }
	};
}
function endDetail(call, row, failed) {
	const name = call?.name ?? toolNameOf(row) ?? "tool";
	const input = call?.input !== void 0 ? call.input : row.args;
	const facts = resultFacts(row.result, false);
	const diffs = failed || facts.details === void 0 ? void 0 : collectDiffs(facts.details);
	const locations = facts.details === void 0 ? void 0 : collectLocations(facts.details, diffs);
	const exitCode = exitCodeOf(facts);
	const signal = signalOf(facts);
	const error = failed ? errorOf(facts) : void 0;
	return {
		name,
		...input === void 0 ? {} : { input },
		...facts.output === void 0 ? {} : { output: facts.output },
		...facts.rawOutput === void 0 ? {} : { rawOutput: facts.rawOutput },
		...exitCode === void 0 ? {} : { exitCode },
		...signal === void 0 ? {} : { signal },
		...diffs === void 0 ? {} : { diffs },
		...locations === void 0 ? {} : { locations },
		...error === void 0 ? {} : { error }
	};
}
function capabilitiesOf(request) {
	return request.capabilities;
}
/**
* Explicit skill paths for capability-aware sessions. Virtual or pathless entries cannot be passed
* to Pi's CLI and are skipped; enabled file-backed skills keep their original order.
* @param capabilities - skills selected by the Host.
* @returns non-empty paths to pass as repeated `--skill` arguments.
*/
function piSkillPaths(capabilities) {
	const paths = [];
	for (const skill of capabilities.skills ?? []) {
		if (skill.virtual === true) continue;
		if (typeof skill.path !== "string" || skill.path.trim() === "") continue;
		paths.push(skill.path);
	}
	return paths;
}
async function readPiMcpServers(dir) {
	const servers = /* @__PURE__ */ new Map();
	try {
		const entries = object(object(JSON.parse(await readFile(join(dir, "mcp.json"), "utf8")))?.mcpServers);
		if (entries === void 0) return servers;
		for (const [name, value] of Object.entries(entries)) {
			const entry = object(value);
			if (entry !== void 0) servers.set(name, entry);
		}
	} catch {}
	return servers;
}
function piMcpConfig(entry) {
	if (entry.enabled === false) return void 0;
	if (typeof entry.url === "string" && entry.url.length > 0) {
		const headers = object(entry.headers);
		return {
			url: entry.url,
			...headers === void 0 ? {} : { headers },
			exposure: "direct"
		};
	}
	if (typeof entry.command === "string" && entry.command.length > 0) {
		const config = { command: entry.command };
		if (Array.isArray(entry.args)) config.args = entry.args;
		const env = object(entry.env);
		if (env !== void 0) config.env = env;
		if (typeof entry.cwd === "string") config.cwd = entry.cwd;
		config.exposure = "direct";
		return config;
	}
}
/**
* Select native Pi MCP servers. The original agent directory supplies the base entries, the
* DSH-managed directory overrides same-named entries, and an omitted capability flag keeps a
* server. Only transports and fields accepted by `pi.registerMcpServer` are emitted.
* @param capabilities - selected native server names.
* @param nativeAgentDir - original Pi agent directory.
* @param agentDir - DSH-managed Pi agent directory whose entries win name collisions.
* @returns registration objects in source order.
*/
async function selectPiNativeMcpServers(capabilities, nativeAgentDir, agentDir) {
	const merged = await readPiMcpServers(nativeAgentDir);
	for (const [name, entry] of await readPiMcpServers(agentDir)) merged.set(name, entry);
	const selected = [];
	for (const [name, entry] of merged) {
		if (capabilities.nativeMcp?.[name] === false) continue;
		if (!/^[A-Za-z0-9_-]+$/u.test(name)) continue;
		const config = piMcpConfig(entry);
		if (config !== void 0) selected.push({
			name,
			config
		});
	}
	return selected;
}
function sessionExtension(server, name, native = []) {
	return `
export default function (pi) {
  const dsh = ${JSON.stringify(server ? {
		name,
		url: server.url,
		headers: server.headers
	} : null)}
  if (dsh) pi.registerMcpServer(dsh.name, { url: dsh.url, headers: dsh.headers, exposure: "direct" })
  const native = ${JSON.stringify(native)}
  for (const entry of native) pi.registerMcpServer(entry.name, entry.config)
  pi.on("tool_call", async (event, ctx) => {
    if (dsh && event.toolName.startsWith("mcp__" + dsh.name + "__")) return
    const input = event.input || {}
    const detail = input.command ?? input.path ?? input.pattern ?? event.toolName
    const allowed = await ctx.ui.confirm(event.toolName, String(detail), { signal: ctx.signal })
    if (!allowed || ctx.signal?.aborted) return { block: true, reason: "Denied by the session permission policy" }
  })
  pi.on("session_start", (_event, ctx) => ctx.ui.setStatus("dsh-permissions", "ready"))
}`;
}
/** Keep the potentially large instruction text off the process command line. */
async function openPiConversation(spec, request) {
	request.signal.throwIfAborted();
	const files = [];
	const temporary = async (suffix, text) => {
		const file = join(tmpdir(), `dsh-pi-${randomUUID()}.${suffix}`);
		await writeFile(file, text, {
			flag: "wx",
			mode: 384
		});
		files.push(file);
		return file;
	};
	const resume = request.resume?.externalSessionId;
	const capabilities = capabilitiesOf(request);
	const args = [
		spec.command,
		...spec.args,
		"--mode",
		"rpc",
		"--offline",
		"--no-approve",
		"--no-extensions",
		"--no-prompt-templates",
		"--no-skills",
		"--model",
		request.model
	];
	if (capabilities !== void 0) for (const path of piSkillPaths(capabilities)) args.push("--skill", path);
	const server = request.mcpServers?.find((entry) => entry.name === "dsh");
	const serverName = server ? "dsh_" + randomUUID().replaceAll("-", "").slice(0, 12) : "";
	const nativeAgentDir = resolve(spec.nativeAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	const agentDir = resolve(spec.agentDir ?? request.env.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
	const nativeMcp = capabilities === void 0 ? [] : await selectPiNativeMcpServers(capabilities, nativeAgentDir, agentDir);
	const hasMcp = server !== void 0 || nativeMcp.length > 0;
	if (hasMcp) args.push("--extension", "builtin:mcp");
	if (spec.provider) args.push("--provider", spec.provider);
	if (request.reasoningEffort) args.push("--thinking", request.reasoningEffort);
	if (resume !== void 0) {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(resume)) throw new HarnessError("Invalid recorded Pi session id.", "HARNESS_ENGINE_SESSION_LOST");
		args.push("--session", resume);
	}
	const mcpPatterns = [...server ? ["mcp__" + serverName + "__*"] : [], ...nativeMcp.map((entry) => "mcp__" + entry.name.replace(/[^A-Za-z0-9_]/gu, "_") + "__*")];
	const needsExtension = Boolean(spec.tools?.length || hasMcp);
	let session;
	try {
		if (needsExtension) args.push("--extension", await temporary("js", sessionExtension(server, serverName, nativeMcp)));
		if (spec.tools?.length) args.push("--tools", [...spec.tools, ...mcpPatterns].join(","));
		else args.push(hasMcp ? "--no-builtin-tools" : "--no-tools");
		if (request.instructions) args.push("--append-system-prompt", await temporary("md", request.instructions));
		request.signal.throwIfAborted();
		const child = spec.spawn({
			argv: args,
			cwd: request.cwd,
			env: request.env,
			stdio: {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit"
			},
			graceMs: spec.disposeGraceMs
		});
		if (!child.stdin || !child.stdout) {
			child.terminate();
			await child.done.catch(() => {});
			throw new Error("Missing Pi RPC streams");
		}
		session = new PiSession(spec, child, child.stdin, child.stdout, needsExtension);
		await session.open(request);
		return session;
	} catch (error) {
		await session?.close().catch((reason) => spec.warn("Pi startup cleanup failed", reason));
		request.signal.throwIfAborted();
		if (error instanceof HarnessError) throw error;
		throw new HarnessError(resume ? "Pi could not resume the recorded session. Verify its session directory." : "Pi did not start in RPC mode. Check the CLI path, provider and model.", resume ? "HARNESS_ENGINE_SESSION_LOST" : "HARNESS_ENGINE_START_FAILED", { cause: error });
	} finally {
		await Promise.all(files.map((file) => unlink(file).catch((error) => spec.warn("Pi temporary file cleanup failed", error))));
	}
}
/** Pi's RPC prompt has a single text field and an array of ordered images. */
function prompt(request) {
	const parts = request.content ?? [...request.text, ...request.images];
	const images = [];
	const text = [];
	const lastText = parts.findLastIndex((part) => typeof part === "string");
	for (const [index, part] of parts.entries()) if (typeof part === "string") text.push(part);
	else {
		images.push({
			type: "image",
			data: Buffer.from(part.data).toString("base64"),
			mimeType: part.mediaType
		});
		if (index < lastText) text.push(`[Image ${images.length}]`);
	}
	return {
		type: "prompt",
		message: text.join("\n"),
		...images.length && { images }
	};
}
/**
* Pi's RPC event stream (AgentSessionEvent, verified against the installed SDK) has no subagent,
* sub-session, or subtask records: the only nesting is `parentToolCallId` on tool_execution_*
* events of calls another tool made through `ctx.executeTool()`, which stay in this one
* conversation. So there is no readable child conversation to report and `subagents` stays
* unset — nested calls surface as ordinary tool calls instead of invented agent rows.
*/
var PiSession = class {
	spec;
	child;
	stdin;
	needsExtension;
	externalSessionId = "";
	contextUsed;
	contextWindow;
	closed;
	sessionId = "";
	active;
	disposal;
	commands = /* @__PURE__ */ new Set();
	toolCalls = /* @__PURE__ */ new Map();
	permissionsReady = false;
	pending = /* @__PURE__ */ new Map();
	buffer = "";
	ended = false;
	get childCount() {
		return this.commands.size;
	}
	constructor(spec, child, stdin, stdout, needsExtension = false) {
		this.spec = spec;
		this.child = child;
		this.stdin = stdin;
		this.needsExtension = needsExtension;
		this.closed = child.done.then(() => this.end(), (error) => {
			spec.warn("Pi process failed", error);
			this.end();
		});
		const fail = () => {
			this.end();
			child.terminate();
		};
		stdin.on("error", fail);
		stdout.on("error", fail);
		stdout.setEncoding("utf8");
		stdout.on("data", (chunk) => {
			this.buffer += chunk;
			let end;
			while ((end = this.buffer.indexOf("\n")) !== -1) {
				const line = this.buffer.slice(0, end);
				this.buffer = this.buffer.slice(end + 1);
				if (!line.trim()) continue;
				try {
					const row = object(JSON.parse(line));
					if (row) this.receive(row);
				} catch {
					fail();
					return;
				}
			}
		});
	}
	end() {
		this.ended = true;
		this.toolCalls.clear();
		for (const reply of this.pending.values()) reply.reject(/* @__PURE__ */ new Error("Pi RPC disconnected"));
		this.active?.done.resolve(failure(void 0));
	}
	write(message) {
		if (this.ended || !this.stdin.writable) throw new Error("Pi RPC is not writable");
		this.stdin.write(`${JSON.stringify(message)}\n`);
	}
	async query(type, signal, params = {}) {
		signal.throwIfAborted();
		const id = randomUUID();
		const reply = Promise.withResolvers();
		this.pending.set(id, reply);
		const abort = () => reply.reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		try {
			this.write({
				...params,
				type,
				id
			});
			return await reply.promise;
		} finally {
			this.pending.delete(id);
			signal.removeEventListener("abort", abort);
		}
	}
	async open(request) {
		const bound = AbortSignal.any([request.signal, AbortSignal.timeout(this.spec.startTimeoutMs)]);
		const state = await this.query("get_state", bound);
		const id = state?.sessionId;
		if (typeof id !== "string" || !id || request.resume && id !== request.resume.externalSessionId) throw new HarnessError("Pi did not open the expected session.", "HARNESS_ENGINE_SESSION_LOST");
		const model = object(state?.model);
		if (!model || this.spec.provider && model.provider !== this.spec.provider || model.id !== request.model && `${String(model.provider)}/${String(model.id)}` !== request.model) throw new HarnessError("Pi selected a different model. Check the configured provider and model ID.", "HARNESS_ENGINE_START_FAILED");
		if (this.needsExtension && !this.permissionsReady) throw new HarnessError("Pi 未加载会话扩展。请检查 Pi 版本和扩展权限。", "HARNESS_ENGINE_START_FAILED");
		this.sessionId = id;
		if (count(model.contextWindow) && model.contextWindow > 0) this.contextWindow = model.contextWindow;
		if (request.resume) {
			this.externalSessionId = id;
			await this.sampleContext(bound);
		}
	}
	async sampleContext(signal) {
		const usage = object((await this.query("get_session_stats", AbortSignal.any([signal, AbortSignal.timeout(1e3)])).catch(() => void 0))?.contextUsage);
		if (count(usage?.contextWindow) && usage.contextWindow > 0) this.contextWindow = usage.contextWindow;
	}
	async steer(text) {
		const turn = this.active;
		if (!turn?.accepted || this.ended) throw new Error("unsupported");
		await this.query("steer", AbortSignal.any([turn.request.signal, AbortSignal.timeout(5e3)]), { message: text });
	}
	async compact() {
		if (this.active || this.ended) throw new Error("unsupported");
		await this.query("compact", AbortSignal.timeout(this.spec.startTimeoutMs));
		this.contextUsed = void 0;
		await this.sampleContext(AbortSignal.timeout(2e3));
	}
	async turn(request) {
		if (request.signal.aborted) return { kind: "cancelled" };
		if (this.active || this.disposal || this.ended) return failure(void 0);
		const turn = {
			request,
			id: randomUUID(),
			done: Promise.withResolvers(),
			streamed: /* @__PURE__ */ new Set(),
			input: 0,
			output: 0,
			inputUncached: 0,
			cacheRead: 0,
			cacheWrite: 0,
			requestStartedAt: void 0,
			requestFirstTokenAt: void 0,
			costUsd: 0,
			usageSeen: false,
			usageComplete: true,
			outcome: { kind: "completed" },
			accepted: false
		};
		let timer;
		const interrupt = () => {
			timer = setTimeout(() => {
				this.child.terminate();
				turn.done.resolve({ kind: "cancelled" });
			}, this.spec.cancelGraceMs);
			try {
				this.write({ type: "abort" });
			} catch {
				this.child.terminate();
			}
		};
		try {
			this.toolCalls.clear();
			this.active = turn;
			request.signal.addEventListener("abort", interrupt, { once: true });
			this.write({
				...prompt(request),
				id: turn.id
			});
			const outcome = await turn.done.promise;
			if (turn.accepted && !this.ended && !request.signal.aborted) await this.sampleContext(request.signal);
			if (request.signal.aborted) {
				if (outcome.kind === "cancelled") await this.close();
				return { kind: "cancelled" };
			}
			return outcome;
		} finally {
			if (timer !== void 0) clearTimeout(timer);
			request.signal.removeEventListener("abort", interrupt);
			this.commands.clear();
			this.toolCalls.clear();
			this.active = void 0;
		}
	}
	close() {
		return this.disposal ??= (async () => {
			this.stdin.end();
			if (!await this.child.waitForExit(AbortSignal.timeout(this.spec.disposeEofGraceMs)).catch(() => false)) {
				this.child.terminate();
				await this.child.waitForExit();
			}
			await this.closed;
		})();
	}
	receive(row) {
		const turn = this.active;
		if (row.type === "response" && typeof row.id === "string") {
			if (turn && row.id === turn.id && row.command === "prompt") {
				if (row.success !== true) turn.done.resolve(failure(row.error));
				else if (!turn.accepted) {
					turn.accepted = true;
					this.externalSessionId = this.sessionId;
					turn.request.delivered();
					if (object(row.data)?.disposition === "handled") turn.done.resolve(turn.outcome);
				}
			} else {
				const pending = this.pending.get(row.id);
				if (row.success === true) pending?.resolve(object(row.data));
				else pending?.reject(/* @__PURE__ */ new Error("Pi rejected an RPC query"));
			}
			return;
		}
		if (row.type === "extension_ui_request") {
			if (row.method === "setStatus" && row.statusKey === "dsh-permissions" && row.statusText === "ready") this.permissionsReady = true;
			if (typeof row.id === "string" && [
				"select",
				"confirm",
				"editor",
				"input"
			].includes(String(row.method))) this.answer(row, turn).catch(() => this.child.terminate());
			return;
		}
		if (!turn) return;
		const message = object(row.message);
		if (row.type === "message_start" && message?.role === "assistant") {
			turn.streamed.clear();
			turn.requestStartedAt = Date.now();
			turn.requestFirstTokenAt = void 0;
		}
		if (row.type === "message_update") {
			const delta = object(row.assistantMessageEvent);
			if ((delta?.type === "toolcall_start" || delta?.type === "toolcall_delta") && turn.requestFirstTokenAt === void 0) turn.requestFirstTokenAt = Date.now();
			if ((delta?.type === "text_delta" || delta?.type === "thinking_delta") && typeof delta.delta === "string" && delta.delta) {
				if (turn.requestFirstTokenAt === void 0) turn.requestFirstTokenAt = Date.now();
				turn.streamed.add(count(delta.contentIndex) ? delta.contentIndex : 0);
				turn.request.emit({
					kind: delta.type === "thinking_delta" ? "reasoning" : "text",
					text: delta.delta
				});
			}
		}
		if (row.type === "message_end" && message?.role === "assistant") this.assistant(turn, message);
		if (typeof row.toolCallId === "string" && (row.type === "tool_execution_start" || row.type === "tool_execution_update" || row.type === "tool_execution_end")) {
			const callId = row.toolCallId;
			if (row.type === "tool_execution_start") {
				const name = toolNameOf(row) ?? "tool";
				const input = row.args;
				this.toolCalls.set(callId, input === void 0 ? { name } : {
					name,
					input
				});
				if (name === "bash") this.commands.add(callId);
				turn.request.emit({
					kind: "tool",
					callId,
					title: name,
					toolKind: toolKindOf(name),
					status: "in_progress",
					detail: startDetail(name, input)
				});
			} else if (row.type === "tool_execution_update") {
				const call = this.toolCalls.get(callId);
				if (call !== void 0 && row.partialResult !== void 0) turn.request.emit({
					kind: "tool",
					callId,
					title: call.name,
					toolKind: toolKindOf(call.name),
					status: "in_progress",
					detail: updateDetail(call, row)
				});
			} else {
				const call = this.toolCalls.get(callId);
				this.toolCalls.delete(callId);
				this.commands.delete(callId);
				const failed = Boolean(row.isError);
				const name = call?.name ?? toolNameOf(row) ?? "tool";
				turn.request.emit({
					kind: "tool",
					callId,
					title: name,
					toolKind: toolKindOf(name),
					status: failed ? "failed" : "completed",
					detail: endDetail(call, row, failed)
				});
			}
		}
		if (row.type === "agent_settled") {
			if (turn.usageComplete && turn.usageSeen) turn.request.emit({
				kind: "usage",
				turnUsage: {
					inputTokens: turn.inputUncached,
					outputTokens: turn.output,
					cacheReadTokens: turn.cacheRead,
					cacheWriteTokens: turn.cacheWrite,
					totalTokens: turn.inputUncached + turn.output + turn.cacheRead + turn.cacheWrite
				},
				...turn.costUsd !== void 0 && { costUsd: turn.costUsd }
			});
			turn.done.resolve(turn.outcome);
		}
	}
	assistant(turn, message) {
		if (Array.isArray(message.content)) for (const [index, block] of message.content.entries()) {
			const part = object(block);
			if (turn.streamed.has(index)) continue;
			if (part?.type === "text" && typeof part.text === "string") turn.request.emit({
				kind: "text",
				text: part.text
			});
			else if (part?.type === "thinking" && typeof part.thinking === "string" && part.thinking) turn.request.emit({
				kind: "reasoning",
				text: part.thinking
			});
		}
		turn.streamed.clear();
		const { input, output, cacheRead = 0, cacheWrite = 0, cost } = object(message.usage) ?? {};
		const completedAt = Date.now();
		let stepUsage;
		if (count(input) && count(output) && count(cacheRead) && count(cacheWrite)) {
			const totalTokens = input + output + cacheRead + cacheWrite;
			if (count(totalTokens)) {
				this.contextUsed = input + cacheRead + cacheWrite;
				turn.input += input + cacheRead + cacheWrite;
				turn.output += output;
				turn.inputUncached += input;
				turn.cacheRead += cacheRead;
				turn.cacheWrite += cacheWrite;
				const usd = object(cost)?.total;
				if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0 && turn.costUsd !== void 0) turn.costUsd += usd;
				else if (totalTokens) turn.costUsd = void 0;
				stepUsage = {
					inputTokens: input,
					outputTokens: output,
					cacheReadTokens: cacheRead,
					cacheWriteTokens: cacheWrite,
					totalTokens
				};
				turn.usageSeen = true;
			}
		}
		if (stepUsage === void 0) turn.usageComplete = false;
		turn.request.emit({
			kind: "step",
			completedAt,
			...turn.requestStartedAt === void 0 ? {} : { startedAt: turn.requestStartedAt },
			...turn.requestFirstTokenAt === void 0 ? {} : { firstTokenAt: turn.requestFirstTokenAt },
			...stepUsage === void 0 ? {} : { usage: stepUsage }
		});
		turn.requestStartedAt = void 0;
		turn.requestFirstTokenAt = void 0;
		if (stepUsage !== void 0) turn.request.emit({
			kind: "usage",
			usage: stepUsage,
			turnTotals: {
				input: turn.input,
				output: turn.output
			}
		});
		turn.outcome = message.stopReason === "error" ? failure(message.errorMessage) : message.stopReason === "length" ? { kind: "max-tokens" } : message.stopReason === "aborted" ? { kind: "cancelled" } : { kind: "completed" };
	}
	async answer(row, turn) {
		const response = {
			type: "extension_ui_response",
			id: row.id
		};
		if (turn && !turn.request.signal.aborted && row.method === "confirm" && typeof row.title === "string" && this.permissionsReady && this.spec.tools?.includes(row.title)) {
			const decision = await turn.request.decide({
				toolName: row.title,
				title: typeof row.message === "string" ? row.message : row.title
			}).catch(() => "deny");
			this.write({
				...response,
				confirmed: decision === "allow" && this.active === turn && !turn.request.signal.aborted
			});
		} else this.write({
			...response,
			cancelled: true
		});
	}
};
//#endregion
//#region lib/types/credential.js
/** Resolve one CC Switch Codex provider key on demand for Pi's `$NAME` interpolation. */
/** Fixed child-only variable referenced as `$DSH_PI_API_KEY` in models.json. */
const PI_CCSWITCH_VARIABLE = "DSH_PI_API_KEY";
/**
* Read the stored OpenAI-compatible key without copying it to another file or exposing it to the catalog.
* @param name - unique CC Switch Codex provider name.
* @param directory - CC Switch data directory; overridable in tests.
*/
async function readCcSwitchCredential(name, directory = join(homedir(), ".cc-switch")) {
	const file = join(directory, "cc-switch.db");
	if (name.length === 0 || !existsSync(file)) throw new Error("ccswitch-credential-unavailable");
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const rows = db.prepare("SELECT settings_config FROM providers WHERE app_type = 'codex' AND name = ? LIMIT 2").all(name);
		if (rows.length !== 1 || typeof rows[0]?.settings_config !== "string") throw new Error("ccswitch-credential-unavailable");
		const config = JSON.parse(rows[0].settings_config);
		const key = typeof config === "object" && config !== null ? Reflect.get(Reflect.get(config, "auth") ?? {}, "OPENAI_API_KEY") : void 0;
		if (typeof key !== "string" || key.trim().length === 0 || /[\u0000-\u001f\u007f]/u.test(key)) throw new Error("ccswitch-credential-unavailable");
		return key.trim();
	} catch {
		throw new Error("ccswitch-credential-unavailable");
	} finally {
		db.close();
	}
}
//#endregion
//#region lib/types/launch.js
/** Npm's Windows shim needs a shell. Launch its package entry with Node. */
function piLaunch(command, args, platform = process.platform, search = process.env.PATH ?? "") {
	if (platform !== "win32" || !/(^|[\\/])pi(?:\.cmd|\.ps1)?$/iu.test(command)) return {
		command,
		args
	};
	if (/(?:^|[\\/])pi$/iu.test(command) && !isAbsolute(command)) for (const dir of search.split(delimiter).filter(isAbsolute)) {
		const binary = join(dir, "pi.exe");
		if (existsSync(binary)) return {
			command: binary,
			args
		};
		const launch = nodeEntry(dir);
		if (launch) return {
			command: process.execPath,
			args: [launch, ...args]
		};
	}
	else {
		const launch = nodeEntry(dirname(resolve(command)));
		if (launch) return {
			command: process.execPath,
			args: [launch, ...args]
		};
	}
	return {
		command,
		args
	};
}
function nodeEntry(prefix) {
	for (const name of ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]) {
		const dir = resolve(prefix, "node_modules", name);
		try {
			const { bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			const relative = typeof bin === "string" ? bin : bin?.pi;
			if (typeof relative !== "string") continue;
			const script = resolve(dir, relative);
			if (script.startsWith(dir + sep) && statSync(script).isFile()) return script;
		} catch {}
	}
}
//#endregion
//#region lib/types/index.js
/** Persistent Pi Coding Agent conversations and locally configured provider routes. */
const name = "harness-engine-pi";
const inject = ["harness", "subprocess"];
const tools = [
	"read",
	"grep",
	"find",
	"ls",
	"edit",
	"write",
	"bash"
];
const permission = z.union([
	"allow",
	"ask",
	"reject"
]);
const duration = () => z.natural().min(1).max(MAX_TIMER_DELAY_MS);
const model = z.object({
	id: z.string().min(1).required(),
	name: z.string().min(1),
	default: z.boolean().default(false),
	contextWindow: z.natural().min(1),
	efforts: z.array(z.string().min(1)).default([]),
	defaultEffort: z.string().min(1),
	inputModalities: z.array(z.union(["text", "image"])).default(["text"])
});
const route = z.object({
	provider: z.string().min(1).description("Pi provider id as passed to --provider."),
	displayName: z.string().min(1).required(),
	env: z.dict(z.string()).default({}),
	credentialEnv: z.dict(z.string()).default({}),
	models: z.array(model).default([])
});
const Config = z.object({
	engine: z.string().min(1).default("pi"),
	displayName: z.string().min(1).default("Pi"),
	preset: z.string().min(1).default("harness-pi"),
	command: z.string().min(1).default("pi").description("Pi executable, or Node with the absolute path to Pi cli.js in args."),
	args: z.array(z.string()).default([]),
	agentDir: z.string().min(1).description("Pi agent directory containing settings.json and models.json."),
	tools: z.array(z.union(tools)).default([]).description("Pi tools gated by the session permission policy. Empty disables all tools."),
	routes: z.dict(route).default({}),
	ccswitchCredential: z.union([z.object({ name: z.string().min(1).max(256).required() }), z.const(void 0)]),
	auxiliaryRoute: z.union([z.object({
		provider: z.string().min(1).required(),
		model: z.string().min(1).required()
	}), z.const(void 0)]),
	permission: z.object({
		presets: z.dict(permission).default({
			"workspace-write": "ask",
			"danger-full-access": "allow"
		}),
		fallback: permission.default("reject")
	}).default({}),
	idleTimeoutMs: duration().default(30 * 6e4),
	approvalTimeoutMs: duration(),
	startTimeoutMs: duration().default(6e4),
	cancelGraceMs: duration().default(1e4),
	disposeEofGraceMs: duration().default(6e3),
	disposeGraceMs: duration().default(3e3)
});
/** Register one DSH provider per Pi provider and keep the model picker in sync with local changes. */
function apply(ctx, config) {
	const settings = config;
	const launch = piLaunch(settings.command, settings.args);
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const nativeAgentDir = resolve(originalAgentDir);
	const agentDir = resolve(settings.agentDir ?? originalAgentDir);
	let catalog = readPiCatalog(agentDir, settings.routes);
	const providers = Object.fromEntries(Object.entries(catalog.routes).map(([id, row]) => [id, row.provider]));
	const routes = Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
		const base = Object.hasOwn(settings.routes, id) ? settings.routes[id] : void 0;
		return [id, {
			displayName: base?.displayName ?? `${settings.displayName} · ${provider}`,
			env: {
				...base?.env,
				PI_CODING_AGENT_DIR: agentDir
			},
			credentialEnv: base?.credentialEnv ?? {},
			get models() {
				return catalog.routes[id]?.models ?? [];
			}
		}];
	}));
	const spec = {
		displayName: settings.displayName,
		...launch,
		tools: settings.tools,
		agentDir,
		nativeAgentDir,
		startTimeoutMs: settings.startTimeoutMs,
		cancelGraceMs: settings.cancelGraceMs,
		disposeEofGraceMs: settings.disposeEofGraceMs,
		disposeGraceMs: settings.disposeGraceMs,
		spawn: (request) => ctx.subprocess.spawn(request),
		warn: (message, error) => {
			ctx.logger.warn(`harness-engine-pi: ${message}: %o`, error);
		}
	};
	ctx.harness.registerEngine({
		id: settings.engine,
		displayName: settings.displayName,
		preset: settings.preset,
		launch,
		routes,
		get defaultModel() {
			return catalog.selection;
		},
		...settings.auxiliaryRoute && { auxiliaryRoute: settings.auxiliaryRoute },
		permission: {
			presets: settings.permission?.presets ?? {},
			fallback: settings.permission?.fallback ?? "reject"
		},
		idleTimeoutMs: settings.idleTimeoutMs,
		...settings.approvalTimeoutMs !== void 0 && { approvalTimeoutMs: settings.approvalTimeoutMs },
		open: async (request) => {
			let env = request.env;
			const source = settings.ccswitchCredential;
			if (source !== void 0) {
				let key;
				try {
					key = await readCcSwitchCredential(source.name);
				} catch {
					throw new HarnessError("Pi could not read the selected CC Switch credential. Check the provider in CC Switch.", "HARNESS_ENGINE_AUTH_REQUIRED");
				}
				env = {
					...env,
					[PI_CCSWITCH_VARIABLE]: key
				};
			}
			return openPiConversation({
				...spec,
				provider: providers[request.provider]
			}, {
				...request,
				env
			});
		}
	});
	watchCatalog(ctx, agentDir, () => {
		const next = readPiCatalog(agentDir, settings.routes, providers);
		if (JSON.stringify(catalog) === JSON.stringify(next)) return;
		catalog = next;
		for (const id of Object.keys(providers)) ctx.emit("llm/models-updated", id);
	});
}
function watchCatalog(ctx, dir, refresh) {
	let timer;
	let watcher;
	try {
		watcher = watch(dir, { persistent: false }, (_event, file) => {
			if (file !== null && file !== "settings.json" && file !== "models.json") return;
			clearTimeout(timer);
			timer = setTimeout(() => {
				try {
					refresh();
				} catch {
					ctx.logger.warn("Pi model catalog is temporarily empty. Keeping the last valid selection.");
				}
			}, 200);
		});
	} catch {
		ctx.logger.warn("The Pi agent directory is unavailable. Using the configured model list.");
		return;
	}
	const stop = () => {
		clearTimeout(timer);
		watcher.close();
	};
	watcher.on("error", stop);
	ctx.effect(() => stop, "Pi model catalog");
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map