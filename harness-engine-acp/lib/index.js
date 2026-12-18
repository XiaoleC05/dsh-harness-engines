import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { homedir } from "node:os";
import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { HarnessError } from "@deepseek-ai/dsh-error";
import { z as z$1 } from "zod";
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
/**
* Distinguish one model call from Grok's multi-call turn aggregate. The aggregate sums every call's prompt and
* must never be published as the latest context reading.
* @param response - settled `session/prompt` response.
* @returns the provider reading and whether it aggregates several model calls.
*/
function promptUsageReading(response) {
	if (response.usage != null) return {
		usage: response.usage,
		aggregated: false
	};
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
/** Check that an advertised option is a select and offers the exact target value. */
function advertisedIssue(options, id, value) {
	if (!Array.isArray(options)) return `advertised configOptions are missing; cannot verify option "${id}"`;
	const option = options.find((item) => item.id === id);
	if (option === void 0) return `option "${id}" was not advertised`;
	if (option.type !== "select") return `option "${id}" is not a select`;
	const values = selectValues(option);
	if (values === void 0 || !values.includes(value)) return `option "${id}" does not offer "${value}"`;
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
/**
* Forward one session update of the active turn as an engine event.
* @param update - the ACP session update.
* @param request - the active turn.
*/
function forwardUpdate(update, request) {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			if (update.content.type === "text") request.emit({
				kind: "text",
				text: update.content.text
			});
			return;
		case "agent_thought_chunk":
			if (update.content.type === "text") request.emit({
				kind: "reasoning",
				text: update.content.text
			});
			return;
		case "tool_call":
			request.emit({
				kind: "tool",
				callId: update.toolCallId,
				title: update.title,
				...update.kind === void 0 ? {} : { toolKind: update.kind },
				status: update.status ?? "pending"
			});
			return;
		case "tool_call_update":
			if ((update.status ?? void 0) === void 0 && (update.title ?? void 0) === void 0) return;
			request.emit({
				kind: "tool",
				callId: update.toolCallId,
				title: update.title ?? "",
				...update.kind === void 0 || update.kind === null ? {} : { toolKind: update.kind },
				status: update.status ?? "in_progress"
			});
			return;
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
			if (Number.isSafeInteger(update.used) && update.used >= 0 && Number.isSafeInteger(update.size) && update.size > 0) occupancy = {
				used: update.used,
				size: update.size
			};
			const cost = update.cost;
			if (cost?.currency === "USD" && Number.isFinite(cost.amount) && cost.amount >= 0) {
				if (turn && sessionCost !== void 0 && cost.amount >= sessionCost) turn.costUsd = (turn.costUsd ?? 0) + (cost.amount - sessionCost);
				sessionCost = cost.amount;
			}
			return Promise.resolve();
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (update.status === "completed" || update.status === "failed") executions.delete(update.toolCallId);
			else if (turn !== void 0 && update.kind === "execute") executions.add(update.toolCallId);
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
			const issue = advertisedIssue(advertised, options.model, value);
			if (issue !== void 0) selectionError(`model: ${issue}`);
			modelPlan = {
				id: options.model,
				value
			};
		} else if (spec.discoverModel) selectionError("no model selector (category \"model\" or id \"model\") was advertised");
		else if (!modelViaArgv) selectionError("no model selector or model arguments are configured");
		if (request.reasoningEffort !== void 0 && variant === void 0) {
			if (options?.effort !== void 0) {
				const issue = advertisedIssue(advertised, options.effort, request.reasoningEffort);
				if (issue !== void 0) selectionError(`effort: ${issue}`);
				effortPlan = {
					id: options.effort,
					value: request.reasoningEffort
				};
			} else if (!effortViaArgv) selectionError(`no effort selector or matching model variant was advertised for "${request.reasoningEffort}"`);
		}
		const acceptedPlan = {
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
			completed: completedPlan
		});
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
		if ((await agent.request(methods.agent.session.prompt, {
			sessionId: externalSessionId,
			prompt: [{
				type: "text",
				text: "/compact"
			}]
		})).stopReason !== "end_turn") throw new Error("会话压缩未完成");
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
		get contextUsed() {
			return occupancy?.used ?? lastPromptUsed;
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
				const prompt = agent.request(methods.agent.session.prompt, {
					sessionId: externalSessionId,
					prompt: blocks
				});
				if (brief !== void 0) pendingInstructions = void 0;
				turn.delivered();
				turn.signal.addEventListener("abort", onAbort, { once: true });
				listening = true;
				if (turn.signal.aborted) onAbort();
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
				switch (settled.kind) {
					case "response": {
						const reading = promptUsageReading(settled.response);
						const usage = reading === void 0 ? void 0 : turnUsage(reading.usage);
						if (usage && !turn.signal.aborted) {
							const cost = active.costUsd === void 0 ? {} : { costUsd: active.costUsd };
							if (reading?.aggregated) {
								lastPromptUsed = void 0;
								turn.emit({
									kind: "usage",
									turnTotals: {
										input: usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0),
										output: usage.outputTokens
									},
									...cost
								});
							} else {
								lastPromptUsed = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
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
				if (timer !== void 0) clearTimeout(timer);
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
* Normalize an ACP `models` catalog from session/new or session/load into route rows.
* MiniMax's extension carries per-model context and effort metadata under `_meta['minimax-code/model']`;
* when it advertises `custom_provider:*` entries (CC Switch configured providers), only those rows are returned so
* built-in MiniMax models do not pollute the CC Switch-configured list. Unknown models inherit effort, effort default,
* context, and modality policy from the route's static rows.
* @param value - raw ACP `models` object.
* @param fallback - configured route rows used for policy and unchanged defaults.
* @returns normalized rows, or undefined when the agent advertised no usable model.
*/
function acpModelsFromSession(value, fallback) {
	if (!record(value) || !Array.isArray(value.availableModels)) return void 0;
	const policy = fallback.find((model) => model.default === true) ?? fallback[0];
	const parsed = [];
	const seen = /* @__PURE__ */ new Set();
	for (const raw of value.availableModels) {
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
	const current = text(value.currentModelId);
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
	modelCatalogWatchFile: z.string().min(1).description("Local file whose changes trigger a new ACP models.availableModels probe; ~ expands to the home directory."),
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
		open: (request) => openAcpConversation(spec, request)
	});
	if (catalogFile !== void 0 || autoCatalog) watchCatalog(ctx, resolved.engine, () => catalogFile, refreshCatalogFile, autoCatalog, routes);
	if (resolved.modelsFromAcp === true) {
		const entry = Object.entries(resolved.routes)[0];
		if (entry !== void 0) {
			const [providerName, primary] = entry;
			const watchFile = resolved.modelCatalogWatchFile === void 0 ? void 0 : expandCatalogPath(resolved.modelCatalogWatchFile);
			let lastCatalogKey = modelCatalogKey(primary.models);
			let repairingDefault = false;
			const repairStaleDefault = () => {
				if (repairingDefault) return;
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
						for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
					}, (error) => {
						repairingDefault = false;
						ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not repair stale default model: %o`, error);
					});
				} catch (error) {
					repairingDefault = false;
					ctx.logger.warn(`harness-engine-acp "${resolved.engine}": could not inspect the default model: %o`, error);
				}
			};
			const ingest = (raw) => {
				if (disposed) return;
				const derived = acpModelsFromSession(raw, primary.models);
				if (derived === void 0) return;
				liveModels = derived.map(toModelConfig);
				repairStaleDefault();
				const next = modelCatalogKey(liveModels);
				if (next === lastCatalogKey) return;
				lastCatalogKey = next;
				for (const provider of Object.keys(routes)) ctx.emit("llm/models-updated", provider);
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
				const request = {
					provider: providerName,
					model: liveModels?.[0]?.id ?? primary.models[0]?.id ?? "probe",
					cwd: process.cwd(),
					env: { ...primary.env },
					signal: controller.signal
				};
				openAcpConversation({
					...spec,
					onModels: (raw) => {
						ingest(raw);
						controller.abort();
					}
				}, request).then((conversation) => conversation.close(), (error) => {
					if (controller.signal.aborted) return;
					ctx.logger.warn(`harness-engine-acp "${resolved.engine}": live model probe failed: %o`, error);
				}).finally(() => {
					if (activeProbe === controller) activeProbe = void 0;
					probing = false;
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
			if (watchFile !== void 0) try {
				watcher = watch(dirname(watchFile), { persistent: false }, (_event, filename) => {
					if (filename != null && basename(filename.toString()) !== basename(watchFile)) return;
					schedule();
				});
				watcher.on("error", (error) => {
					ctx.logger.warn(`harness-engine-acp "${resolved.engine}": stopped watching ${watchFile}: %o`, error);
					try {
						watcher?.close();
					} catch {}
					watcher = void 0;
				});
			} catch (error) {
				ctx.logger.warn(`harness-engine-acp "${resolved.engine}": not watching ${watchFile}: %o`, error);
			}
			ctx.effect(() => () => {
				disposed = true;
				pending = false;
				if (timer !== void 0) clearTimeout(timer);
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