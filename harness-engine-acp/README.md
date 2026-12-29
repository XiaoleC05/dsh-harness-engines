---
description: "The generic ACP engine for users and maintainers who run an ACP agent CLI, such as Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code, MiniMax Code, or ZCode, as a Session harness with one persistent agent conversation per Session."
kind: "package-reference"
---

# dsh-harness-engine-acp

English | [中文](README.zh.md)

## Summary

Mount one row per ACP agent CLI that runs as a Session harness, such as Antigravity (`agy acp`), Grok Build (`grok agent stdio`), OpenCode (`opencode acp`), Oh My Pi (`omp --mode acp --approval-mode always-ask`), Kimi Code (`kimi acp`), MiniMax Code (`node .../@minimax-ai/code/cli.js acp`), or ZCode through the third-party `acp-extension-zcode` adapter. A Session using one of that row's provider routes keeps one agent process and one ACP session. Each model step is one `session/prompt` turn, so the agent keeps its context between messages and resumes the recorded session after a restart or an idle release. The CLI keeps its own sign-in and tools; the row chooses the command, model, and permission answers.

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

The row needs `ctx.harness` from [`dsh-harness`](../harness/README.md) and `ctx.subprocess`. [`dsh-harness-bundle`](../harness-bundle/README.md) inserts rows for Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code, MiniMax Code, and ZCode with their presets. A profile patch replaces a row's config to point at another executable, such as a CLI outside `PATH`:

```yaml
- id: harness-engine-grok-build
  config:
    engine: grok-build
    displayName: Grok Build
    preset: harness-grok-build
    command: 'D:\02_AI_Tools\grok\bin\grok.exe'
    args: [agent, stdio]
    modelArgs: { insertAt: 1, model: ['-m', '{model}'] }
    configOptions: { effort: reasoning_effort }
    authenticate: { methodId: grok.com }
    routes:
      grok-build:
        displayName: Grok Build
        models: [{ id: grok-4.7, name: Grok 4.7, default: true, contextWindow: 256000 }]
```

| Field | Default | Meaning |
|---|---|---|
| `engine` | required | Engine identity recorded in Session bindings |
| `displayName` | required | Name in lock and failure messages |
| `preset` | required | Agent preset whose Sessions this engine serves |
| `command`, `args` | required, `[]` | Agent executable and its arguments |
| `modelCatalogFile` | auto for `antigravity` | Antigravity `config.json` containing `models.list` and `models.defaultModelId`. An explicit path wins. Otherwise `agyConfigDir` from `~/.cc-switch/settings.json` is trimmed, `~`-expanded, and stripped to its shared root when it ends in `antigravity-cli`, `antigravity`, or `config`; only `<root>/config/config.json` is read. A missing or relative override does not fall back to `~/.gemini`; only an absent override uses `~/.gemini/config/config.json`. Private `.cc-switch/agy/<provider>` directories are never scanned. Only derived metadata is cached (never credentials); unreadable or model-less files fall back to `routes`; file changes refresh the catalog, and when `~/.cc-switch` exists at startup, CC Switch `settings.json` changes re-resolve the root and watcher without reloading the plugin |
| `modelsFromAcp` | `false` | Read the live catalog from ACP `session/new` / `resume` / `load` `models.availableModels`. When `_meta.minimax-code/model.providerId` contains `custom_provider:*`, only those CC Switch custom-provider rows are kept; otherwise all rows are kept. `routes.*.models` remain the fallback before a probe succeeds or when it fails; `_meta.minimax-code/model` `contextLimit`, `thinking.effortOptions`, and `thinking.defaultEffort` override metadata; `unavailableModels` still filters the result; if the Host `agentDefaultModel` saved model is filtered out, the same-name custom model is saved as the default |
| `modelsFromAcpConfigOptions` | `false` | Read the live catalog from the ACP `configOptions` model selector snapshot captured after startup model selection completes, for adapters such as ZCode that never publish `models.availableModels`. Names come from the advertised options. Only the currently selected row directly carries observed effort choices in a snapshot; when `modelCatalogSelectionFile` is configured, the probe visits every enabled configured model once and merges each learned `efforts`/`defaultEffort` into the matching filtered row (the complete catalog is published once at the end of the probe cycle, vocabularies are model-specific, and the saved default effort is not repaired until all configured models have been probed). Other not-yet-probed or unknown rows inherit `efforts`, `defaultEffort`, and `contextWindow` only from a matching `routes.*.models` row and otherwise declare no effort, so DSH never sends a level the model does not accept. Their `inputModalities` come from the matching static row, else the route's static default-model policy (the `default` row or first row), else `['text']`. `routes.*.models` stay the fallback before the first probe succeeds and when it fails; `unavailableModels` still filters the result |
| `wireStats` | `false` | Read per-step usage and timings from the Kimi CLI `wire.jsonl` log (`<KIMI_CODE_HOME>/sessions/*/<ACP sessionId>/agents/main/wire.jsonl`, falling back to `~/.kimi` when `KIMI_CODE_HOME` is unset) for agents such as Kimi Code whose ACP `session/prompt` omits `usage` and never sends `usage_update`. The first turn snapshots a byte baseline; later turns keep reading from that offset. While `session/prompt` is in flight it polls live (default every 500ms, `wirePollIntervalMs` override): Kimi's `usage.record` is paired with the open `step.begin` and published on the next poll as one `step` event (single-request `usage` and `usage.record` completion time) even while its tools or subagents are still running, and the later `step.end` closes the step without billing it twice. A `step.end` without usage is backfilled by a trailing `usage.record`; a step with neither is counted without usage at turn settlement. Kimi's `token_counting.measured` / `token_counting.turn_recorded` / `token_counting.rebased` rows provide exact `contextTokens` when present; otherwise the latest settled request's prompt side (uncached input + cache reads + cache writes) feeds `contextUsed`, ahead of `usage_update` occupancy and `lastPromptUsed`, so the context ring shows live context and drops after compaction. After `session/prompt` settles it drains delayed `step.end` rows (up to 2s) and emits one final `usage` event with exact cumulative `turnUsage`/`turnTotals` and the last call's `usage`. Before a new prompt it reads rows appended after the previous turn: Kimi-initiated background notification cycles are allowed to settle (default up to 30 minutes; `wireBackgroundWaitMs`/`wireBackgroundPollMs` override), their settled steps are carried into the next turn, and a racing "another turn is already in progress" rejection is retried up to twice after the wire is idle. Manual `/compact` brackets the wire read and refreshes `contextUsed`. Pure ACP usage reporting is unchanged when disabled or when a turn yields no wire steps. |
| `cumulativePromptUsage` | `false` | Treat `session/prompt` `response.usage` as whole-turn billing totals even without a metadata marker, used by ZCode and MiniMax Code. Regardless of this flag, responses carrying `_meta.zcode.usage` or `_meta["minimax-code/turn"]`, Grok `_meta.usage.modelCalls > 1` (or top-level `_meta.modelCalls > 1`), or prompt-side totals exceeding the known context window are always billed as turn aggregates (`turnUsage` + `turnTotals` only, never attached to `assistant/message.usage` or `contextUsed`) |
| `modelCatalogSelectionFile` | none | Used with `modelsFromAcp` or `modelsFromAcpConfigOptions`: reads a ZCode `provider_config.json` and takes enabled `config.providerConfigRules.providerRules` (with a `providerId`) in order. Each rule's `config.modelOrder` followed by `config.personalModelIds` is deduplicated into the allowed model whitelist and display order. The live catalog keeps only rows whose `providerId\modelId` matches exactly, in that order, and names them with the configured model id. Unlisted Coding Plan, template-default, or removed models are never advertised and are rejected by catalog validation. The probe uses each enabled configured model as a seed once: it starts with the newest first model to obtain the full directory, learns every model's own observed thinking levels and merges them back into the matching rows (vocabularies differ by model; locally the GLM-5.3 variants expose low/high/max with default max while GLM-5.4 exposes disabled/enabled with default enabled), avoids repairing DSH's saved default effort before all configured models have been probed, and refreshes learned levels on re-probe when they change. A missing/invalid file or configured models absent from the ACP advertisement keeps the last valid catalog or static fallback; an explicit empty model list keeps the last valid catalog (or the static fallback on cold start) so DSH routes never lose their default model; unreadable/invalid files log only an error code, never the raw configuration. When `modelCatalogWatchFile` is not set, this file is watched by default. Besides fs.watch, the source text is reconciled every second so missed events, atomic replacements, or recovery from a partial write self-heal without re-probing unchanged text. Effort is validated against the echoed thought levels of the target model after switching (never against the initial model's vocabulary, so GLM-5.4 enabled/disabled is accepted), and when the adapter confirms it no longer offers levels the stale cache and invalid saved effort are cleared. A configuration change during a probe discards that cycle's staged result and starts a fresh cycle instead of publishing an incomplete catalog. Every selection-file-driven cycle stages observations, even when it started from a missing/half-written/invalid/empty file or no enabled rules; a valid selection written mid-cycle triggers a fresh configured-seed probe |
| `modelCatalogWatchFile` | none | Watch this local file with a 300ms debounce and probe the ACP catalog again on change (`~` expands to the home directory); a catalog change emits `llm/models-updated`; if the parent directory does not exist yet or the watcher errors, it retries attaching every second |
| `unavailableModels` | `[gemini-4-argon]` | Model ids excluded from both the derived and static catalog. Defaults to excluding deprecated `gemini-4-argon`; pass `[]` to restore it. Keep at least one model per route. Excluded models are absent from `listModels`, `resolveModelInfo`, default selections, and engine rosters; a Session targeting one fails before starting an engine process |
| `modelArgs` | none | Arguments inserted into `args` at `insertAt`; `{model}` and `{effort}` take the Session's model and effort, and effort arguments are omitted without an effort |
| `configOptions` | none | ACP session configuration options that receive the model id (`model`) and the effort (`effort`). Grok 2.x ignores the startup `--reasoning-effort` flag, so map effort to its runtime `reasoning_effort` option |
| `authenticate` | none | Authentication method used once when the agent answers `auth_required` |
| `resume` | `[resume, load]` | Methods tried in order to reopen a recorded ACP session |
| `routes` | required | Provider routes, each with a display name, `env`, `credentialEnv` (credential references by variable name), and models with optional `default`, `contextWindow`, `efforts`, `defaultEffort`, and `inputModalities` |
| `auxiliaryRoute` | none | Explicit `{ provider, model }` native route for Session titles, compaction, and plugin auxiliary requests; when omitted the host selects its native default without using the ACP Session or starting an extra engine turn |
| `permission` | `workspace-write: ask`, `danger-full-access: allow`, fallback `reject` | Answer to permission requests by the Session's permission preset |
| `idleTimeoutMs` | `1800000` | Idle time after which a Session's agent process is released |
| `approvalTimeoutMs` | none | Time after which an unanswered permission request is denied |
| `startTimeoutMs` | `60000` | Bound for each startup request |
| `cancelGraceMs` | `10000` | Wait for the agent to end a cancelled prompt before its process is released |
| `disposeEofGraceMs`, `disposeGraceMs` | `6000`, `3000` | Grace after stdin EOF, and between termination tiers |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-harness-engine-acp) lists every accepted field.

For `antigravity`, the catalog reader collapses `models.list` variants such as `gemini-4-hydrogen-low` and `gemini-4-hydrogen-high` into one model family with ordered `efforts`, and derives each family's context window, input modalities, default flag, and default effort from `models.list` and `models.defaultModelId`. The ACP-only `gemini-pro-orchestrator` built-in is filtered out; the four CC Switch families are listed. The route's `models` stay as the static fallback when the file is missing or unreadable. `unavailableModels` filters both sources after derivation; excluding the configured default promotes the first remaining family. The engine's default model follows the derived catalog and is recalculated when the file changes.

`unavailableModels` defaults to `[gemini-4-argon]`. The engine schema fills this default when the field is omitted, so a profile row that overrides `harness-engine-antigravity` replaces the bundle `config` object without losing the default exclusion. Pass `unavailableModels: []` to restore argon. The bundle declares the same default explicitly and retains all four families in its static fallback.

OpenCode is configured by the bundle with `command: opencode`, `args: [acp]`, `resume: [load]`, and `configOptions: { model: model }` only. Its 11 models use the ids advertised by OpenCode 2.6.1; context windows and reasoning efforts are deliberately omitted (the effort option appears only after model selection). Run `opencode auth login` before the first Session; the CLI owns its credentials. The bundle does not add an ACP `authenticate` method because that flow has not been verified. Its route also sets `env.OPENCODE_CONFIG_CONTENT` to OpenCode's own `permission` policy `{edit: ask, write: ask, bash: ask, webfetch: ask}` (read remains allowed): the route value is a literal child-process environment entry and makes OpenCode emit `session/request_permission`, which this engine answers through the Session permission preset (`workspace-write` asks, `danger-full-access` allows, fallback rejects). This is the tool permission policy, not OpenCode build/plan mode.

Kimi Code is configured by the bundle with `command: kimi`, `args: [acp]`, `configOptions: { model: model, effort: thinking }`, `modelsFromAcpConfigOptions: true`, and `resume: [load]`. Kimi Code 2.11+ advertises the live model catalog and the thinking selector through `session/new` configOptions (values are the CLI `config.toml` provider/model keys such as `moonshot-cn/kimi-k3.2-flash`), and the bundle watches the CLI's `config.toml` (`KIMI_CODE_HOME`, pointed at the local `D:/01_DevTools/kimi-data/config.toml`) and re-probes on change, so the model menu follows CC Switch provider and model switches. The two static route rows (`moonshot-cn/kimi-k3.2-flash` as the default plus `kimi/kimi-k3.2-flash`, 1M context, text/image input, `low/high/max` efforts) are the cold-start fallback and the policy for live rows; the duplicate `kimi` provider entry that config.toml also carries (same endpoint and key, model advertising only an on/off thinking toggle) is hidden through `unavailableModels: ['kimi/kimi-k3.2-flash']`, so the route serves the `moonshot-cn` row with its `low/high/max` levels (Kimi CLI can transiently merge a leftover boolean `on` from its thinking toggle right after a model switch; the catalog parser drops that transient `on`). Root-level `-m` preselection is gone: it passed route ids the CLI never knew, so the CLI always fell back to its default model. `authenticate` stays undeclared — ACP initialization succeeds, but `session/new` requires authentication until `kimi login` or `kimi acp --login` is run. Verified with a real handshake (the `kimi` row advertising thinking `off/on`, the `moonshot-cn` row `low/high/max/on`) and one live `moonshot-cn/kimi-k3.2-flash` prompt round after `session/set_config_option` model selection. The route sets `wireStats: true` to fill the step usage, timing, and context-occupancy statistics that Kimi ACP omits, so the bottom dock pills render. Kimi may also start follow-up wire turns for background-task notifications after an ACP prompt has returned; the adapter lets those settle before the next prompt, carries their settled steps into that turn, and retries a racing busy rejection once the wire is idle.

Oh My Pi (OMP 19.7.1) is configured by the bundle with `command: omp`, `args: [--mode, acp, --approval-mode, always-ask]`, `configOptions: { model: model, effort: thinking }`, and `resume: [load]`. Its 42 models are the locally advertised OMP catalog (default `cc-switch-aicode-with/gpt-6.2-sol`); each declares text/image input, thinking offers `off/auto/low/medium/high/xhigh/max`, and the default effort is `high`. With always-ask, write tools raise ACP `session/request_permission` (allow_once/allow_always/reject_once) and DSH permission presets answer; a cancelled request returned `stopReason=end_turn` without writing the file, while reading `read-probe.txt` raised no permission request and read tools are allowed directly. Existing local credentials are reused through `authMethods` id `agent` (no extra sign-in step). A real default-model ACP prompt returned `end_turn`; other model/thinking combinations and `resume: [load]` are not individually tested, and the advertised `mode` option is not mapped.

MiniMax Code (0.8.9) is configured by the bundle with `command: node`, `args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]` (directly running the CLI JS entry, not `mcode.cmd`), `configOptions: { model: model, effort: thinkingEffort }`, and `resume: [load]`. The bundle also sets `modelsFromAcp: true` and `modelCatalogWatchFile: '~/.minimax/config.yaml'`: at startup and whenever that file changes it re-reads ACP `session/new` `models.availableModels`; when `custom_provider:*` rows are present only those CC Switch custom-provider models are kept. It derives rows from `_meta.minimax-code/model`, prefers `currentModelId` for the default and otherwise uses a same-name custom row. The configured four CC Switch custom rows are the fallback before a probe succeeds or when it fails. Each declares text/image input. CC Switch custom models do not advertise `thinkingEffort` in ACP (the config option disappears after selecting one) and offer no reasoning effort options; when the catalog refreshes, a stale effort is cleared from the DSH session selection; the bound route remains, and the next turn uses the model default effort. The handshake advertises no `authMethods`; a real default-model prompt returned `end_turn`. Other model/thinking combinations, `resume: [load]`, and tool permission approvals are not individually tested. `permissionMode` (`default/auto/bypassPermissions`) is MiniMax's own configOption and is not controlled by DSH permission presets: the local config currently sets it to `default` (Ask), yet writes inside the workspace still complete automatically without a permission request; upstream control or another restriction is needed. The `contextWindow` config option is not mapped; model windows come from ACP `_meta.minimax-code/model.contextLimit`; the `mode` option is not mapped either.

ZCode is configured by the bundle through the separate third-party Apache-2.0 adapter `acp-extension-zcode` 0.91.0: `command: node`, `args: ['D:/01_DevTools/dsh-engine-clis/zcode-acp/node_modules/acp-extension-zcode/dist/cli.js']` (its absolute `dist/cli.js`, not a `.cmd` shim), `configOptions: { model: model, effort: thought }`, and `resume: [load]`. Its route env sets `ZCODE_BIN` to the standalone `zcode-cli/glm/zcode.cjs`, `ZCODE_NODE` to Node.js 22+, and `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` to `zcode-cli/config/provider/zcode-builtin.json`. These files are the standalone headless CLI extracted from the ZCode 4.0.0 desktop installer (`zcode.cjs` 0.18.0) plus its config provider JSON; keep them in the standalone `zcode-cli` directory (default `D:/01_DevTools/dsh-engine-clis/zcode-cli`), with no ZCode desktop app or TUI required. The bundle also sets `modelsFromAcpConfigOptions: true` and `modelCatalogSelectionFile: '~/.zcode/v2/provider_config.json'`, with `modelCatalogWatchFile` watching the same file. The adapter (0.91.0) never publishes `models.availableModels`: `session/new` initially advertises only three model choices, and the `configOptions.model` selector echoed after startup model selection lists the complete directory, which mixes Coding Plan rows (`account:bigmodel-individual-coding-plan`) with template-default uppercase `GLM-5.3`/`GLM-5.3-Flash`. The engine restricts and reorders that live catalog using the enabled `providerRules` cc-switch writes to `provider_config.json` (`config.modelOrder`, then `config.personalModelIds`): only rows matching `providerId\modelId` exactly survive, in that order, named with the configured model ids (the same list cc-switch shows). The four local models `glm-5.3-flash`, `glm-5.3-flashx`, `glm-5.3-flashx-legal`, and `glm-5.4` now match cc-switch exactly; no Coding Plan, template-default, or removed rows appear. After cc-switch adds, removes, or reorders models or switches the ZCode provider, the file change triggers a re-probe after a 300ms debounce and emits `llm/models-updated`. The probe prefers the newest configured first model as its seed even when that row was not in `session/new`'s initial subset, so removing the previous first row still refreshes. The engine probes each cc-switch-configured model in turn, so every row receives that model's own observed `thought` choices (locally the three GLM-5.3 variants report low/high/max with default max, while `glm-5.4` reports disabled/enabled with default enabled); re-probes refresh these levels and repair an out-of-date saved default effort when the adapter changes them, and unknown or not-yet-probed rows advertise no effort so DSH never sends an unaccepted level. The static fallback is the non-Coding-Plan `zcode-bigmodel\glm-5.3-flash` (named `glm-5.3-flash`, text/image, no effort) and declares `contextWindow: 1000000`. For each live `configOptions` row, `acpModelsFromConfigOptions` takes an exact static row's window when present and otherwise inherits the default policy row's window (just like input modalities); when no policy declares one it remains undeclared, and effort vocabularies are never inherited this way. ZCode's other live rows therefore inherit the bundle default row's 1M window (all four local GLM models advertise 1,000,000 tokens) instead of falling back to 200K. The fallback is used only before the first successful probe or while the configuration file is missing/invalid. An explicitly empty cc-switch model list keeps the last valid catalog (or this static fallback on cold start) so the DSH engine roster stays valid; malformed JSON logs only an error code, never configuration content that might contain an API key. Install `npm install -g acp-extension-zcode`, then run `zcode login`; existing Session credentials can be reused automatically. This is not an official ZCode ACP. A pre-login DSH smoke reached initialize/session new but failed at model selection because the adapter had no provider-registry snapshot; sign in before using this row. Login-dependent prompts and permissions are unverified.

Model selection is fail-closed for ACP config options. On create, resume, or load, the engine requires an advertised select `model` option containing the exact target family or variant. Each `session/set_config_option` response must include the full `configOptions` with the expected `currentValue`; when both model and effort are set, the final response must still match both. Except for a target already present in a live catalog derived through `modelsFromAcp` or `modelsFromAcpConfigOptions`, a missing model option, unadvertised model value, empty/partial return, or mismatched echo fails startup with `HARNESS_ENGINE_START_FAILED` before any `session/prompt` and releases the process. The effort step degrades gracefully instead: when the agent does not advertise the configured effort option in the snapshot governing the target model — `session/new` for argv-transported models, or the echo after model selection (agy drops `thought_level` for fixed-effort models such as `gemini-4-helium`) — the engine logs a warning, skips the effort step, and starts the session; `modelReceipt.requested.reasoningEffort` keeps the ask while `accepted`/`completed` record no effort fields. An advertised effort option that does not offer the requested value still fails closed. The conversation exposes `modelReceipt` with `accepted` and `completed` stages (and an optional `onModelReceipt` observer); `upstreamConfirmed` remains `false` because an ACP RPC echo is not independent evidence of the upstream model. Legacy `models.currentModelId` fields are not compared directly with family IDs.

### What a Session gets

ZCode can report the CLI's initial 200K placeholder in `usage_update.size`. When the selected route model has a configured window different from 200K (or a matching `request/context` record does), `placeholderContextWindow` filters that 200K out and the meter and session log keep the configured window until ZCode reports a different valid size. Later 200K updates preserve the last confirmed size and still refresh `usage_update.used`. A `usage_update` whose `size` is `0` or missing still refreshes `contextUsed` from `used` and keeps the previous confirmed size (or the route model's window). Models without a configured window and other ACP engines keep the reported size.

The first step of a Session starts the agent, initializes ACP without client file or terminal capabilities, creates an ACP session in the Session's directory, and applies the model and effort. Each step preserves the order of text and supported image blocks. Agent message chunks become answer text, thought chunks become reasoning, and tool calls are recorded live as native tool-card events (`harness_external`; bridged `dsh.*` tools keep their own names). Context occupancy uses the agent's `usage_update` (`used`); without that notification it uses the latest single-call response usage (uncached input + cache reads + cache writes, excluding output). Multi-call turn totals in `response.usage` — Grok `_meta.usage.modelCalls > 1` or top-level `_meta.modelCalls > 1`, ZCode `_meta.zcode.usage`, MiniMax Code `_meta["minimax-code/turn"]`, `cumulativePromptUsage: true`, or prompt-side tokens above the known context window — are billed only (`turnUsage`/`turnTotals`) and never published as single-request `usage` or `contextUsed`; `assistant/message.usage` and the Host token meter therefore never see cumulative multi-million-token prompt sums. A permission request is answered by the harness policy; `allow` and `reject` select the agent's one-time option, and cancel if that option is unavailable.

ZCode dispatches reach the Session's native 子智能体 section: Agent/Task dispatch cards marked by the third-party adapter (`_meta.lody.task` with `kind: "subagent"`, plus `_meta.subagent` result metadata) are turned by `src/subagent-tracker.ts` into a dispatch row with its own read-only child transcript (the dispatch prompt and the final report). Agents that never mark a dispatch — and unmarked ordinary tool calls — produce no rows, and streamed child words, reasoning, or per-child tool cards do not exist on the ACP stream.

If the model selector offers an exact `<model>-<effort>` variant and there is no separate configured effort selector, the engine selects the variant when opening or resuming the Session.

### Failure and recovery

An agent that answers `auth_required` is authenticated once with `authenticate`; without it, or when sign-in fails, the turn ends with `HARNESS_ENGINE_AUTH_REQUIRED`, and the user signs in with the CLI. A startup request that exceeds `startTimeoutMs` or meets a process exit ends with `HARNESS_ENGINE_START_FAILED`. An agent that resumes the recorded session with none of the `resume` methods ends with `HARNESS_ENGINE_SESSION_LOST`. Cancellation sends `session/cancel`; an agent that does not end the prompt within `cancelGraceMs` loses its process, and the next step resumes the session.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config schema and engine registration |
| [`src/model-catalog.ts`](src/model-catalog.ts) | Read-only Antigravity model catalog reader and CC Switch/agy config discovery |
| [`src/conversation.ts`](src/conversation.ts) | One Session's ACP process, handshake, session reopening, turns, update mapping, and teardown |
| [`src/subagent-tracker.ts`](src/subagent-tracker.ts) | Subagent dispatch rows and read-only child transcripts derived from Agent/Task dispatch markers |

### Process and teardown

The agent starts through `ctx.subprocess` with the route's `env` and resolved credentials over the scrubbed parent environment, so Sessions with different routes never share an environment. Its stderr is inherited by the Host. Closing a conversation closes the ACP connection, ends stdin, waits `disposeEofGraceMs` for the agent to exit, then terminates the managed process range and waits for it to empty.

### Session reopening

`resume` uses `session/resume` when the agent advertises `sessionCapabilities.resume`, and `load` uses `session/load` when it advertises `loadSession`; updates the agent replays during a load do not reach the turn. An `auth_required` answer to a session request triggers `authenticate` once and the request is repeated.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Harness binding](../harness/README.md) — engine registration, turn input, and the lock.
- [Harness bundle](../harness-bundle/README.md) — the shipped Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code, MiniMax Code, and ZCode rows.
- [ACP subagent](../../subagent/subagent-acp/README.md) — the one-shot ACP delegation backend.
- [Subprocess seam](../../subprocess/subprocess/README.md) — process environment scrubbing and teardown.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through [`dsh-harness`](../harness/README.md#model-experience), which selects each turn's input; this package sends that input as ordered ACP text and image blocks.

#### System prompt

ACP carries no system prompt, so a new session's first `session/prompt` leads with the Session's rendered prompt; a resumed session keeps the copy already in its history. The agent keeps its own system prompt and tool set.

#### MCP servers

Tools the Host offers for this conversation travel in the `mcpServers` list of `session/new`, `session/resume`, and `session/load`, each as an `http` server named `dsh`. The URL already carries its token, so the header list stays empty; the agent mounts them itself and keeps its own servers.

#### KV Cache effect

The agent process and its ACP session persist between turns, so the agent can reuse its cache; after an idle release, the resumed session continues the agent's stored context.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **No client capabilities** — the agent uses its own file, terminal, and tool implementations; Harness MCP servers are not forwarded.
- **Images need a declared model and an agent that accepts them** — a model that lists `image` in `inputModalities` sends image blocks in `session/prompt`; an agent that does not advertise `promptCapabilities.image` receives text in their place.
- **No exact latest-call occupancy from whole-turn aggregates** — `response.usage` values identified or configured as whole-turn totals (Grok multi-step tool turns, ZCode, MiniMax Code, or prompt sums above the known window) record charges only and never overwrite `contextUsed`; the meter keeps `usage_update.used` (or a live `wireStats` context reading) and otherwise lets the Host estimate the next prompt occupancy until a new single-call reading or `usage_update` arrives. Configure each model's advertised maximum window (Grok 2.0.21 reports Composer 2.5 as 200000 and Auto as 256000; Grok 4.7 advertises both 256000 and 500000 in `contextWindows`, so the catalog carries 500000). Grok 4.7 starts on the 256000 tier; ACP 2.0.21 exposes only `model`, `reasoning_effort`, and `fast`, not the `/context-window` choice, so the catalog value is the model's maximum supported window and does not force the CLI to 500000. When the CLI emits `usage_update`, Harness prefers its `size` as the active-window accounting for the Session (skipping placeholder and non-positive sizes); only before that arrival does it estimate from the catalog value.
- **Plans and mode changes are not shown** — only message text, thoughts, and tool calls reach the Session.
- **One process per Session** — concurrent engine Sessions each run their own agent process.
- **Sign-in stays with the CLI** — the engine never creates an account or stores the agent's credentials.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
