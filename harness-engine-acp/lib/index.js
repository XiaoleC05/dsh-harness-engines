import z from "@deepseek-ai/schemastery";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { HarnessError } from "@deepseek-ai/dsh-error";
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
/** Some agents expose effort as a model variant instead of a separate configuration option. */
function variantFor(options, modelOption, effortOption, request) {
	if (request.reasoningEffort === void 0 || options?.some((option) => option.id === effortOption)) return void 0;
	const selector = options?.find((option) => option.id === modelOption);
	if (selector?.type !== "select") return void 0;
	const variant = `${request.model}-${request.reasoningEffort}`;
	return selector.options.some((item) => "options" in item ? item.options.some((entry) => entry.value === variant) : item.value === variant) ? variant : void 0;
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
	let occupancy;
	/** Whether the agent advertised image content in `session/prompt`. */
	let acceptsImages = false;
	const answer = async (params) => {
		const turn = active;
		if (turn === void 0 || params.sessionId !== sessionId) return { outcome: { outcome: "cancelled" } };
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
		if (update.sessionUpdate === "usage_update") {
			if (Number.isSafeInteger(update.used) && update.used >= 0 && Number.isSafeInteger(update.size) && update.size > 0) occupancy = {
				used: update.used,
				size: update.size
			};
			return Promise.resolve();
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (update.status === "completed" || update.status === "failed") executions.delete(update.toolCallId);
			else if (turn !== void 0 && update.kind === "execute") executions.add(update.toolCallId);
		}
		if (turn !== void 0) forwardUpdate(update, turn.request);
		return Promise.resolve();
	}).onRequest(methods.client.session.requestPermission, ({ params }) => answer(params)).connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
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
	const resumeSession = async (initialized, id) => {
		const capabilities = initialized.agentCapabilities;
		const failures = [];
		for (const method of spec.resume) {
			if (method === "resume" && (capabilities?.sessionCapabilities?.resume ?? null) === null) continue;
			if (method === "load" && capabilities?.loadSession !== true) continue;
			try {
				if (method === "resume") return (await authenticated(() => agent.request(methods.agent.session.resume, {
					sessionId: id,
					cwd: request.cwd,
					mcpServers
				}), "session resume")).configOptions;
				else {
					loading = true;
					try {
						return (await authenticated(() => agent.request(methods.agent.session.load, {
							sessionId: id,
							cwd: request.cwd,
							mcpServers
						}), "session load"))?.configOptions;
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
	const mcpServers = (request.mcpServers ?? []).map((server) => ({
		type: "http",
		name: server.name,
		url: server.url,
		headers: []
	}));
	try {
		const initialized = await during(agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {}
		}), "initialization");
		acceptsImages = initialized.agentCapabilities?.promptCapabilities?.image === true;
		let advertised;
		if (request.resume === void 0) {
			const created = await authenticated(() => agent.request(methods.agent.session.new, {
				cwd: request.cwd,
				mcpServers
			}), "session creation");
			const id = Reflect.get(created, "sessionId");
			if (typeof id !== "string" || id.length === 0) throw new AcpEngineError(`${spec.displayName} created a session without an id.`, "HARNESS_ENGINE_START_FAILED");
			sessionId = id;
			advertised = created.configOptions;
		} else {
			advertised = await resumeSession(initialized, request.resume.externalSessionId);
			sessionId = request.resume.externalSessionId;
		}
		const options = spec.configOptions;
		const current = sessionId;
		const variant = options?.model === void 0 ? void 0 : variantFor(advertised, options.model, options.effort, request);
		if (options?.model !== void 0) {
			const configId = options.model;
			const value = variant ?? request.model;
			await during(agent.request(methods.agent.session.setConfigOption, {
				sessionId: current,
				configId,
				value
			}), `model selection (${value})`);
		}
		if (variant === void 0 && options?.effort !== void 0 && request.reasoningEffort !== void 0) {
			const configId = options.effort;
			const value = request.reasoningEffort;
			await during(agent.request(methods.agent.session.setConfigOption, {
				sessionId: current,
				configId,
				value
			}), `effort selection (${value})`);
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
	return {
		externalSessionId,
		get childCount() {
			return executions.size;
		},
		get contextUsed() {
			return occupancy?.used;
		},
		get contextWindow() {
			return occupancy?.size;
		},
		closed,
		close,
		turn: async (turn) => {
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
					case "response": return turn.signal.aborted ? { kind: "cancelled" } : stopOutcome(settled.response.stopReason, spec.displayName);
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
	};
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
function harnessRoutes(routes) {
	return Object.fromEntries(Object.entries(routes).map(([provider, route]) => [provider, {
		displayName: route.displayName,
		env: route.env ?? {},
		credentialEnv: route.credentialEnv ?? {},
		models: route.models.map((model) => ({
			id: model.id,
			name: model.name ?? model.id,
			...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
			...model.efforts === void 0 || model.efforts.length === 0 ? {} : { efforts: model.efforts },
			...model.defaultEffort === void 0 ? {} : { defaultEffort: model.defaultEffort },
			inputModalities: model.inputModalities ?? ["text"]
		}))
	}]));
}
/**
* The model a blank Session records when it switches to this engine: the first model marked `default`, else the
* first model of the first route.
*/
function defaultModel(engine, routes) {
	for (const [provider, route] of Object.entries(routes)) {
		const marked = route.models.find((model) => model.default === true);
		if (marked !== void 0) return {
			provider,
			model: marked.id
		};
	}
	for (const [provider, route] of Object.entries(routes)) {
		const first = route.models[0];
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
		}
	};
	ctx.harness.registerEngine({
		id: resolved.engine,
		displayName: resolved.displayName,
		preset: resolved.preset,
		routes: harnessRoutes(resolved.routes),
		defaultModel: defaultModel(resolved.engine, resolved.routes),
		...resolved.auxiliaryRoute === void 0 ? {} : { auxiliaryRoute: resolved.auxiliaryRoute },
		permission: {
			presets: permission.presets,
			fallback: permission.fallback
		},
		idleTimeoutMs: resolved.idleTimeoutMs,
		...resolved.approvalTimeoutMs === void 0 ? {} : { approvalTimeoutMs: resolved.approvalTimeoutMs },
		open: (request) => openAcpConversation(spec, request)
	});
}
//#endregion
export { Config, apply, inject, name };

//# sourceMappingURL=index.js.map