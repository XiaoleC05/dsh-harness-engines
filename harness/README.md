---
description: "Per-Session harness binding for users and maintainers who run several harness and model combinations side by side: each Session keeps the engine and model it started with, and external agent engines answer their Sessions' model steps."
kind: "package-reference"
---

# dsh-harness

English | [中文](README.zh.md)

## Summary

Each Session keeps the engine and model selected for its first model step or confirmed explicitly beforehand. The provider determines the engine. The Agent preset controls the mode independently. External engines register on `ctx.harness` and answer each Session through a persistent conversation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the service on the Host beside the Agent loop, the Session projection registry, and the LLM service. [`dsh-harness-bundle`](../harness-bundle/README.md) mounts it together with the ACP, Claude Code and Codex engines.

```yaml
- id: harness
  name: 'dsh-harness'
  config:
    nativeDefault: { provider: deepseek-official, model: deepseek-chat }
```

| Field | Default | Meaning |
|---|---|---|
| `nativeDefault` | none | Default model when switching to the native engine, and the first auxiliary candidate after any saved native preference for engines without an explicit `auxiliaryRoute`. Without it, the menu and auxiliary calls choose a native catalog model owned by no external engine. |
| `mcp` | `{ enabled: true }` | Tool endpoint offered to engine conversations. `tools` replaces the default name list; `enabled: false` hands out no endpoint. |
| `capabilities` | `{ catalogFile: <DSH_HOME>/storages/dsh-skills-console/catalog.json }` | Skills Console capability snapshot. When present, it scopes skills and DSH-bridge MCP tools per engine, passes a resolved `capabilities` snapshot to engine adapters, and replaces the unfiltered DSH skill catalog with a unified skills section. A missing or invalid file keeps legacy behavior. |
| `sessionDefaults` | none | New-Session defaults: `selection` (provider, model, optional reasoningEffort) and `collaboration`. Saved from the console and applied once only to a newly created blank root Session; existing, reused, resumed and bound Sessions are not changed. |

### Skills and MCP policy

The Skills Console writes the secret-free `catalog.json` snapshot. When it exists, the bridge hides and rejects disabled DSH MCP tools (`mcp__<server>__*`) per engine and hides `skill` when no DSH skill is enabled. External engines receive a policy-filtered skills section in their rendered instructions instead of the Host's unfiltered skill catalog. Adapters consume `request.capabilities`: Claude Code isolates native skills and MCP with `--disable-slash-commands --strict-mcp-config` and passes only enabled native servers, Codex sets `-c skills.include_instructions=false` and disables excluded native MCP servers, and Pi adds explicit `--skill <path>` entries and selected MCP registrations. Native ACP discovery is left as-is; the console marks those items read-only. Missing catalog files fall back to the legacy skill and MCP behavior.

### Choosing a harness and a model

A new Session keeps its mode in the preset selector. This package's client plugin adds an Engine row to the composer model menu's options area and a session header that reads Engine · Model · effort. The row lists DeepSeek Harness and each registered engine, such as Antigravity, Grok Build, OpenCode, Kimi Code, ZCode, Claude Code, or Codex. Choosing an engine keeps the current model when that engine lists it, and otherwise records the engine's default model. The composer model list and the /model menu then show that engine's provider groups; DeepSeek Harness shows the groups no engine owns. Each listed model offers the reasoning efforts it advertises. The mode stays the Session's preset. The Engine row marks the route Selected or Not selected. Its pane shows the current engine, model, and reasoning effort and offers Lock current selection. Before locking the route stays changeable; once locked every engine in the list stays visible read-only with a lock glyph and Locked at the end.

The engine row, engine pane, and session header read the same model-directory `current` as the Host's native model trigger (including its locked state). Blank Sessions never fall back to this plugin's independently cached, possibly stale `catalog.default`; the cached engine roster also refreshes on `settings/document-updated`.

### Engine center

The **Engine center** is a tab contributed to the DSH Plugins page through the public `plugins.tab` slot (`id: engines`, `order: 10`). It uses the slot owner's `openPage` and `closePage` helpers for the tab's own detail pages; the Plugins page renders the native tab bar and detail crumb, and this plugin uses no Host UI components. The tab lists DeepSeek Harness, Claude Code, Codex, Pi, Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code CLI, MiniMax Code, and ZCode. Every entry starts as **Not checked**; opening an introduction does not start a CLI, access the network, send a model request, or consume quota, and no diagnostic runs on mount.

An introduction page shows the engine's introduction, key features, good-for scenarios, capabilities, limitations, and separate action areas. **Browse** works. **Install CLI** only toggles static official commands or guidance; it never runs an installer or calls Host plugin installation as a substitute. **Check environment** runs the existing Harness `check` diagnostic through the injected `actions.request('check')` only after an explicit click, passing an `AbortSignal`; it shows the returned `installed`, `auth`, `network`, and `models` fields for the engine matched by its diagnostic name, plus check time, loading, cancel, error, and missing-row states. It only checks CLI installation, sign-in, network reachability, and configured models: it sends no prompt, never changes settings or bindings, and a configured model is not reported as a live-model success. **Configure engine** closes the Plugins detail page and opens the existing Harness engine/model console through the injected public `layout.selectPanel('harness-engines')` navigation; that console owns configuration, while this tab writes no profile, does not run a check, and does not send a model request. **Test model** is available only on registered engines: choose a Host-listed Session explicitly (the button stays disabled until one is selected), optionally choose another target engine/model (the default is the current engine), then click to send the same fixed short probe prompt. The page calls the injected `actions.request('probe-receipt', { sessionId, provider, model }, signal)`; the existing `probe` operation keeps returning its string for the console. The receipt reports `accepted` (the Session/CLI accepted the probe input), `completed` (a completed non-empty reply arrived), and `upstreamConfirmed` (always false until independent upstream evidence exists); a successful receipt therefore says “请求成功，模型身份未独立验证” rather than claiming upstream identity. No probe runs on open or selection; repeated submissions are blocked while one is pending, the test can be cancelled, and timeout/error/cancel keep the previous completed receipt. The probe does not write configuration or bindings and sends nothing beyond the fixed model probe; catalog-only engines keep Test model disabled with a catalog-only reason. DeepSeek Harness and the ten registered external engines (Claude Code, Codex, Pi, Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code, MiniMax Code, ZCode) describe runtime rows the bundle provides; there are no catalog-only entries. If the Host injects no panel-navigation callback, Configure engine stays disabled with its own reason.

Environment checking reuses only the existing Host `check` diagnostic. Model testing uses the separate `probe-receipt` operation, a fixed probe prompt, explicit Session selection and an explicit click; neither action writes settings or bindings. Configuration navigation uses the public host layout panel API and never writes the profile from this tab. The bundled Kimi Code row pre-lists three locally configured models and uses root-level `-m` to preselect the model, but ACP `session/new` requires sign-in via `kimi login` or `kimi acp --login`; it does not map `configOptions` or efforts. The bundled Oh My Pi row (OMP 19.7.1) uses `command: omp`, `args: [--mode, acp, --approval-mode, always-ask]`, `configOptions` `model`/`thinking`, and `resume: [load]`; its 42 models default to `cc-switch-aicode-with/gpt-6.2-sol`, and thinking offers `off/auto/low/medium/high/xhigh/max` with default `high`. With always-ask, write tools raise ACP `session/request_permission` and are answered through DSH permission presets; a cancelled request returned `end_turn` without writing the file, while reading `read-probe.txt` raised no permission request and read tools are allowed directly. Existing local credentials are accepted through `authMethods` id `agent`, and a real default-model ACP prompt returned `end_turn`; other model/thinking combinations and `resume: [load]` are unverified. The bundled MiniMax Code row (0.8.9) starts `node` on the `@minimax-ai/code` `cli.js acp` entry (not `mcode.cmd`); bundle enables `modelsFromAcp: true` and watches `~/.minimax/config.yaml`: at startup and on file changes it reads the live model catalog from ACP `models.availableModels`; when `custom_provider:*` rows appear only those CC Switch custom-provider models are kept, and the four configured CC Switch rows are the fallback. The default prefers ACP `currentModelId` and otherwise falls back to a same-name custom row (currently `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`). CC Switch custom models do not advertise `thinkingEffort` in ACP and offer no reasoning effort options (a stale effort is cleared from the session selection when the catalog refreshes). Its handshake advertises no `authMethods`, and a real default-model prompt returned `end_turn`; `resume: [load]`, other model/thinking combinations and tool permission approvals are unverified. MiniMax `permissionMode` (`default/auto/bypassPermissions`) is its own configOption and is not controlled by DSH permission presets: the local config currently sets it to `default` (Ask), yet writes inside the workspace still complete automatically without a permission request; upstream control or another restriction is needed. The `contextWindow` config option is not mapped; model windows come from ACP `_meta.minimax-code/model.contextLimit`. The `mode` option is not mapped for either row. The bundled ZCode row runs the separate third-party Apache-2.0 `acp-extension-zcode` 0.91.0 adapter with Node against the standalone `zcode-cli` extracted from the ZCode 4.0.0 desktop installer (`zcode.cjs` 0.18.0), with no desktop app or TUI required; it maps `model` and `thought` configOptions (GLM-5.3, efforts low/high/max) and uses `zcode login`. It is not an official ZCode ACP; login-dependent prompts and permissions remain unverified.

### New-session defaults

The **New session defaults** card at the top of **Engines & models** in the sidebar Engines console saves the default engine, model, reasoning effort, and Agent teamwork mode to `harness.config.sessionDefaults`. Only a newly created blank root Session applies these defaults, once: model availability is validated first, then teamwork is applied and the model selection is recorded as the Session's initial selection. If the configured default model is unavailable, neither default is applied and a warning is logged. Saving defaults affects only future Sessions; it never reconciles live or persisted blank Sessions and leaves existing, reused, resumed, and bound Sessions unchanged. Defaults do not bind the Session: binding still happens at the first model step or an explicit Lock current selection, so a defaulted blank Session stays editable and the full scoped catalog remains selectable. Sessions with history, forks, and subagents do not receive the defaults.

The **Collaboration mode** row in the model menu uses the host's native `Switch` from `@deepseek-ai/dsh-client-ui-primitives/client`, with the same row, switch, full-row click, and hover treatment as the host TeamModePane. It calls `remote.agentTeams.setEnabled` directly for the current Session and shadows the host's native Agent teamwork entry. A missing `agentTeam` or `modelSelectionLock` projection (including while loading) keeps the switch disabled and waiting; an unknown lock projection is never treated as unlocked. The switch is disabled when the Session is locked, a save is in flight, or the host owner lock is set; the shared Tooltip explains why. Failures go through the host reportFailure. On DSH 0.4 it also saves the choice as `agent-team.defaultEnabled` through the host `configForms` service (`get('agent-team').set('defaultEnabled', enabled)`), matching the native menu so new root Sessions keep the choice, including after restart. If `configForms` or its `agent-team` form is absent, the row still switches the current Session and reports no default warning. If saving the default returns false or rejects (the rejection is logged as a warning), the current Session stays switched and the row reports the localized `team.defaultFailed` warning through the same reportFailure path; a failed `setEnabled` request reports its error and never writes the default. This row does not write the plugin's own `harness.config.sessionDefaults`; the New session defaults card and the host `agent-team.defaultEnabled` are separate defaults.

Sessions bound to an external engine still read process status for context occupancy and activities, but that status is no longer rendered in the dock below the composer. Context occupancy keeps the last valid reading while reads fail and falls back to the host reading after a successful read without a process.

### Binding and the lock

The first model step of every Session, or an explicit Lock current selection from the engine pane, appends the same `plugin:harness/bound` record with the engine, the preset, the provider, the model, the explicit reasoning effort, and (when the Host exposes a readable Agent Teams state) an optional `collaboration` snapshot. Records written before the snapshot existed remain valid; they keep the older guard behavior and cannot verify later teamwork drift. Explicit locking is submitted through the `lock` operation on `/harness-settings`; the requested route must match `agent.model.current()` and be available, and repeating the lock for the same route is idempotent. The preset registry already refuses a preset change after the first turn. The service adds the model lock:

- A model step whose provider, model, or effort differs from the binding fails with `HARNESS_MODEL_LOCKED` before `step/start`; the Agent loop returns the claimed input to the inbox, so the message is kept for a retry under the bound model.
- When the Host calls `agent.model.select` directly, the plugin guard rejects a different selection with `HARNESS_MODEL_LOCKED`. DSH 0.4 removed the `api-session/model-selecting` event and uses this direct call; the listener is kept only for older Hosts, where that event still keeps its refusal. The native Web model menu still opens, but does not record another route.
- Agent teamwork is locked after binding too: `agentTeams.setEnabled` refuses a target that differs from the `collaboration` snapshot (or from the live state on legacy records) with `HARNESS_CONFIG_LOCKED` and appends no new `team/mode`. At every admitted pre-step after binding, the service compares the live teamwork state with the snapshot and fails with `HARNESS_CONFIG_LOCKED` on drift before any model request runs; an unreadable state also fails closed. This catches direct `team/mode` writes that bypass the guarded service.
- The `modelSelectionLock` projection carries the bound selection; this plugin's engine row, engine pane and teamwork button read it and disable edits. DSH 0.4 no longer declares this key, so the plugin declares it in its own projection map and publishes it from `bindingProjection`. While that projection is undefined, those controls show a waiting state and do not permit edits; only an explicit loaded `null` selection means the Session is unlocked. The model menu and /model keep the full scoped catalog visible while locked, showing the bound route as current while selection attempts are rejected. The DSH 0.4.0-rc.1 native Web menu does not read this plugin's projection either, so do not patch `app.asar` to disable it: Host upgrades overwrite the patch, and patches are usually version-specific. A fully locked native selector needs a Host-exposed per-session model-lock provider.

When no new-session default model is configured, choose a model for the Session from the model menu beside the composer before the first turn. The sidebar Engines entry opens a global console independent of the open Session: it shows active tasks, engine health and recent calls across Sessions, and saves engine defaults, idle timeouts and external model overrides in the active profile without changing any current Session. Tools under Operations require an explicitly selected target Session. A resumed Session restores its binding from the log. Editing defaults leaves that binding intact. The console shows local CC Switch providers and opens the desktop app for switching.

CC Switch provider rows carry a stable `id` and `appType` alongside the backward-compatible `engine`, `name`, and `current` fields. Current is resolved per mapped application: `codex`, `claude`, `agy`, and `grokbuild` map to the existing engine ids `codex`, `claude-code`, `antigravity`, and `grok-build`; the additional mappings are `opencode`, `omp`, `kimi`, and `mcode`. Only `opencode` has a settings pointer (`settings.currentProviderOpencode`); `omp`, `kimi`, and `mcode` rely on a unique `is_current = 1` row because they have no settings pointer. For pointer-backed mappings a valid provider id wins; otherwise only a unique `is_current = 1` row becomes current. A stale setting, multiple `is_current` rows, or an empty choice leaves no provider current rather than guessing. These CC Switch mappings add no fake models; the OpenCode, Oh My Pi, and MiniMax Code runtime rows come from the bundle's `harness-engine-opencode`, `harness-engine-oh-my-pi`, and `harness-engine-minimax-code` rows. Provider `settings_config`, `meta`, and credentials never cross this boundary; `switchEnvironment` still supports only Codex and Claude and matches by unique provider name.

The lower-right corner of the composer shows the estimated context usage and limit when available, bounded to the effective window. Hover over the reading to see how many tokens remain. Click the ring to open the host's breakdown when available. While external process reads fail, the last valid occupancy is kept so the reading does not vanish.

The composer performance and usage row also works for external-engine Sessions. A native DSH step wraps the whole engine turn, so the Harness writes `plugin:harness/step` for every internal model request an adapter reports (start/end, first token, and usage), and folds them into the `harnessStats` projection: turns, steps, model time, tok/s, token totals, and cache hit. On external Sessions the client maps only the `sessionStats`/`tokenUsage` projection reads to that view; native tool time still comes from the Host, and the DSH StatsPills components and dialogs stay in use. Readings update after each internal model request. Turns recorded before this upgrade have no per-request detail; the new statistics accumulate from model requests after the upgrade.

The Subagents button in the session header shows the active count and the number of listed agents. Click it to see names and states. Starting, running and waiting agents count as active. The list includes known descendants of this session and the live Codex or Claude Code process's active agents and eight most recently finished agents. Releasing the process clears its entries.

The header counts the live engine and active jobs owned by this session as background processes. Child process counts come from execution events reported by the engine. Commands outside that stream are invisible.

### Engines

An engine plugin calls `ctx.harness.registerEngine(engine)` for its lifetime with its identity, preset, provider routes, default model, permission policy, idle timeout, and an `open(request)` operation that opens or resumes one Session's conversation. The service registers the routes on `ctx.llm` and answers each model step of a bound Session:

- One conversation per Session, opened on the first step and reused until the Session's Agent leaves, the idle timeout releases it, or its process ends. A later step reopens the recorded conversation with `request.resume`.
- Turns run sequentially within each Session. Each turn receives new user text, file handles and supported images in message order. Runtime snapshots and notices stay in the host.
- Engine text and reasoning stream as native assistant blocks. Tools the engine runs itself are recorded live as `tool/call` and `tool/result` and rendered by the native DSH tool card; they never enter the model's tool list, so the Host cannot execute them twice. `dsh.*` tools executed through the loopback MCP bridge keep their own names and cards and are not recorded again.
- Context occupancy is the latest model request's prompt side: uncached input plus cache reads and writes, excluding output that is not in the next prompt yet. Cumulative turn charges are counted separately. When an engine only reports a multi-call turn aggregate, it contributes to charges only and never poses as the latest occupancy; the Host estimate fills that gap. Capacity uses the engine-reported effective window first, then the route configuration; when a configured window is wider than a stale reported window and the measured occupancy exceeds the reported one, the configured window is used. A reading above the effective window is omitted from process status, and the client meter bounds engine and Host-estimate readings to the window so values such as 3.2M / 1M are never rendered. A billing-only usage event without single-request usage keeps the last single-request reading already settled in the same round.
- Engine routes never retry a failed request, because a retry would resend input the engine may already have acted on.
- Auxiliary requests (such as a Session title, compaction, timeline report, or a plugin's `pro-prompt`) and session-less one-shot model calls never start an engine conversation. An explicit `auxiliaryRoute` wins; otherwise the route is resolved from the saved native `preferred` model of `deepseek-harness` in `enginePreferences`, then `nativeDefault`, the host's `agentDefaultModel` current default, and finally the first catalog model of a registered provider owned by no external engine. Each candidate's provider and model must still appear in the provider catalog. The request keeps its system prompt, messages, sampling options, tools, abort signal, `sessionId`, and `purpose`; only the external engine's `reasoningEffort` is removed. With no usable native route the request fails with `HARNESS_AUXILIARY_UNAVAILABLE`. Explicit auxiliary routes must not point to their own engine or form a cycle through other engines.
- Before a bound Session's external engine turn runs, the route reads the Host's optional read-only answer-mode service (`ctx.get('answerMode').effectiveMode(agent)`). When the service reports `chat` or `plan`, or its state is missing/unreadable, the step fails closed with `HARNESS_ANSWER_MODE_RESTRICTED`: no new process starts, no cached conversation runs, and any existing conversation for that Session is dropped so a later turn cannot reuse its old permissions. An absent service preserves the previous behavior; `agent` and `debug` keep the existing permission presets and engine behavior.
- A permission request first checks the answer-mode service: in a restricted or unreadable state every external permission request is denied immediately without consulting the permission preset or `ctx.approval`. This also covers a mode switch while an engine turn is already active. Otherwise the request uses the mode configured for the Session's permission preset: `allow`, `reject`, or `ask`, which asks the user through `ctx.approval` and denies when no answerer is composed.

### Plugin tools inside engine Sessions

A Session whose engine conversation opens also receives a loopback MCP endpoint that serves the Host's tool registry for that Session. The bridge listens on `127.0.0.1` at a free port, answers stateless streamable HTTP at `/mcp`, and accepts only its own bearer token, sent as an `Authorization` header or a `token` query parameter, so one engine cannot address another Session's tools.

At startup the Host generates program declarations from the tools visible to the Session. Set `mcp.tools` to narrow the list. The Host checks permissions and records each call. If a naming collision prevents enumeration, the bridge checks the allowlisted or previously visible names individually.

Calls to `run_code` run in order within a Session. Calls to `cua_run_code` have their own queue. Ordinary tools and other Sessions can still run in parallel. Queued calls are refused if access changes, the tool is replaced, or the connection closes. Programs are never replayed automatically.

### Failure and recovery

The first terminal event for a tool call determines its card and activity status for the turn. If a successful turn ends without an individual tool result, the card reports that missing information. Errors, nonzero exit codes and interrupted calls still appear as failures.

Every failure carries one code from `HARNESS_ERROR_CODES` in [`src/error.ts`](src/error.ts), which documents each condition. Startup and sign-in failures end the turn with `HARNESS_ENGINE_START_FAILED` or `HARNESS_ENGINE_AUTH_REQUIRED`; an engine that cannot resume the recorded conversation ends it with `HARNESS_ENGINE_SESSION_LOST` instead of starting a new conversation silently; Chat/Plan answer modes (or unreadable answer-mode state) reject an external engine step with `HARNESS_ANSWER_MODE_RESTRICTED` without starting or reusing a conversation.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `HarnessService`: engine registry, binding guard, model-selection refusal, engine roster |
| [`src/client/index.ts`](src/client/index.ts) | Client plugin: engine row and pane, external teamwork button, session header, and global console |
| [`src/client/processes.ts`](src/client/processes.ts) | External process observer: last valid snapshot, bounded retry backoff, context readings, and activities |
| [`src/engine.ts`](src/engine.ts) | Engine route adapter, per-Session conversation pool, turn input, chunk assembly, permission bridge |
| [`src/records.ts`](src/records.ts) | Plugin records and the `modelSelectionLock` and `harnessEngineSessions` projections |
| [`src/error.ts`](src/error.ts) | Failure codes |
| [`src/mcp.ts`](src/mcp.ts) | Loopback MCP endpoint that serves the Session's tools to its engine |
| [`src/types.ts`](src/types.ts) | Engine registration and record types |

### Records and projections

`plugin:harness/bound` records the binding once; a fork inherits it with the copied prefix. `plugin:harness/engine-session` records each conversation an engine opened, and `plugin:harness/delivered` records the last message a conversation accepted, so a step after a failed turn sends only input the engine never received. `modelSelectionLock` is published to clients without entering Session summaries; `harnessEngineSessions` stays on the Host and marks conversations recorded inside a fork-inherited prefix.

### Guard and alignment

The guard is a Host `agent/pre-step` listener that runs outermost and checks the final decision; a step that sends no request is not checked. The client plugin reads the `harnessEngines` projection, renders the engine row and the session header, and records the chosen engine's default model. The Session preset stays the mode.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [ACP engine](../harness-engine-acp/README.md) — Antigravity, Grok Build, OpenCode, Kimi Code, and ZCode conversations over ACP.
- [Claude Code engine](../harness-engine-claude/README.md) — persistent `claude -p` stream-json conversations.
- [Codex engine](../harness-engine-codex/README.md) — persistent `codex app-server` threads.
- [Harness bundle](../harness-bundle/README.md) — the profile layer with engines and presets.
- [Agent preset registry](../../preset/agent-preset-registry/README.md) — presets and their first-turn lock.
- [Session Controller](../../api/session-controller/README.md) — `session.selectModel` and its refusal event.
- [User approval](../../interaction/user-approval/README.md) — the `ask` permission path.
- [Harness binding Agent Note](../../../.agents/notes/implemented/architecture/2026-12-09-per-session-harness-binding.md) — why engines answer model routes.

-----

<a id="model-experience"></a>
## Model Experience

### Native Session binding

#### What the model sees

Nothing new: the binding and the lock add no model-visible text, and a refused step sends no request.

#### Token effect

The binding sends no model request, so it adds no tokens.

#### KV Cache effect

The lock keeps one model per Session, so no model switch abandons the provider's cached prefix and no model-switch notice is appended.

### Engine turn input

#### What the model sees

The engine model receives the text of the Session's new user messages, verbatim and in order, along with file handles and supported images. Opening a conversation also sends the Session's rendered system prompt — the sections the native loop assembles, plus a note that names the mounted plugin tools or, when the host offers no endpoint, the ones this engine cannot reach. An engine that accepts a system prompt appends this text; an engine that accepts none receives it ahead of the first turn. Chat/Plan answer modes never open an external engine conversation, so those modes are not enforced by a soft prompt; only Agent/Debug (or a composition without the answer-mode service) reach this prompt path. Tool schemas and runtime context stay with the engine conversation; the mounted tools arrive through the endpoint instead.

#### Token effect

The rendered prompt costs tokens once per conversation, not once per turn. The engine still pays for its own system prompt and tool definitions.

#### KV Cache effect

The engine conversation persists across turns, so each turn extends the engine's own context and can reuse the engine's cache. Releasing an idle conversation restarts the engine process, which resumes the stored conversation; whether its provider cache survives depends on the engine.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Forks of engine Sessions do not continue** — a fork inherits its source's engine conversation and fails with `HARNESS_ENGINE_FORK_UNSUPPORTED` at its first step.
- **Images need a declared model** — a model that lists `image` in `inputModalities` receives the Session's images in its turn; every other model receives text in their place. Other content fails with `HARNESS_ENGINE_UNSUPPORTED_CONTENT`.
- **Tools outside the mounted list stay with the Host** — file, shell, subagent, goal, and presentation tools run only in native steps; the engine uses its own equivalents. `mcp.tools` extends or replaces the mounted names.
- **Input during an engine turn waits** — steering reaches the engine as the next turn after the running turn ends.
- **External cards do not reconstruct full arguments** — engine-owned calls render as native cards with status and title (`harness_external`); bridged `dsh.*` calls keep their own structured cards. Arguments and output an engine does not report are not invented. Cards anchor at the event position when recorded; exact native step interleaving for every tool requires a segmented projection from the Host.
- **Harness compaction does not apply to engine Sessions** — the engine manages its own context; engine presets mount no compaction.
- **A model chosen in a blank engine Session becomes the global default** — `session.selectModel` saves it; alignment moves later new Sessions to the matching harness or to `nativeDefault`.
- **The Host's outermost model selector is not lock-aware** — its `conversation.input.model` owner `locked` prop is derived only from Host session liveness/removal, and `/model` has no lock input; plugin slots cannot disable the Host model/effort rows. Selections are rejected server-side, but a fully disabled UI requires a public Host per-session model-lock provider/observable consumed by both the composer selector and `/model`.
- **Conversations are process-local** — the pool belongs to one Host process; the engine's own store holds the conversation across restarts.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

- **Structured engine tool cards** — a client renderer over durable tool records.

</details>
