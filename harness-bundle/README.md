---
description: "The Session harness profile layer for users who choose a harness and a model per Session: the harness binding plus Antigravity, Grok Build, OpenCode, Oh My Pi, Kimi Code, MiniMax Code, ZCode, Claude Code, and Codex engines."
kind: "package-bundle"
---

# dsh-harness-bundle

English | [中文](README.zh.md)

## Summary

Install this bundle into a profile to choose a harness and a model for each new Session and keep both for the whole Session. It mounts [`dsh-harness`](../harness/README.md), which locks every Session's model after its first message, seven [ACP engine](../harness-engine-acp/README.md) rows (Antigravity `agy acp`, Grok Build `grok agent stdio`, OpenCode `opencode acp`, Oh My Pi `omp --mode acp --approval-mode always-ask`, Kimi Code `kimi acp`, MiniMax Code `node .../@minimax-ai/code/cli.js acp`, and ZCode through the third-party `acp-extension-zcode` adapter), a [Claude Code](../harness-engine-claude/README.md) row (`claude -p` stream-json), and a [Codex](../harness-engine-codex/README.md) row (`codex app-server --stdio`). Standard and other agent presets keep their tools; each engine's models appear in the model selector, and the session header shows the active route. Each engine CLI keeps its own sign-in and settings.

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

Add the bundle to the profile's `dsh.profile.bundles`, or load its patch as an overlay. The layer inserts these rows:

| Row id | Plugin | Role |
|---|---|---|
| `harness` | `dsh-harness` | Binding, lock, and engine routes |
| `harness-engine-antigravity` | `dsh-harness-engine-acp` | `agy acp`; model and effort through the `model` and `thought_level` ACP options |
| `harness-engine-grok-build` | `dsh-harness-engine-acp` | `grok agent stdio`; model through `-m`, effort through the runtime ACP `reasoning_effort` option, sign-in method `grok.com` |
| `harness-engine-opencode` | `dsh-harness-engine-acp` | `opencode acp`; model through the ACP `model` option only, sign in with `opencode auth login`, resume via `load` |
| `harness-engine-oh-my-pi` | `dsh-harness-engine-acp` | `omp --mode acp --approval-mode always-ask`; ACP `model`/`thinking`, 42 models, default `cc-switch-aicode-with/gpt-6.2-sol`, thinking `off/auto/low/medium/high/xhigh/max` default `high`; existing local credentials, resume via `load` |
| `harness-engine-minimax-code` | `dsh-harness-engine-acp` | `node D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js acp` (not `mcode.cmd`); ACP `model` (`thinkingEffort` only for built-ins; CC Switch custom_provider models do not advertise it); live model list from ACP `models.availableModels` with `~/.minimax/config.yaml` watch (only CC Switch `custom_provider:*`, four configured fallback rows), default prefers ACP `currentModelId`; resume via `load` |
| `harness-engine-kimi-code` | `dsh-harness-engine-acp` | `kimi acp`; live model catalog from `session/new` configOptions with the `thinking` selector mapped, `config.toml` watch re-probe, duplicate `kimi`-provider row hidden via `unavailableModels` (1M context, text/image, `low/high/max` with default `max`; the transient leftover `on` from the CLI thinking toggle is filtered out), sign in with `kimi login` or `kimi acp --login`, resume via `load` |
| `harness-engine-zcode` | `dsh-harness-engine-acp` | `node` runs the separate third-party Apache-2.0 `acp-extension-zcode` 0.91.0 adapter over the standalone `zcode-cli` extracted from the ZCode 4.0.0 desktop installer (`zcode.cjs` 0.18.0); ACP `model`/`thought` map to model/effort, sign in with `zcode login`, resume via `load` |
| `harness-engine-claude-code` | `dsh-harness-engine-claude` | `claude -p` stream-json; model and effort through `--model` and `--effort` |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `codex app-server --stdio`; model on the thread and effort on `turn/start` |
| `harness-engine-pi` | `dsh-harness-engine-pi` | `pi --mode rpc --offline`; models from Pi's agent directory and configured routes |

The CLI engine rows start `agy`, `grok`, `claude`, `codex`, `pi`, `opencode`, `kimi`, and `omp` from `PATH`; ZCode starts `node` with the third-party adapter described below, and MiniMax Code starts `node` on the `@minimax-ai/code` `cli.js acp` entry (not `mcode.cmd`). A profile patch keyed by row id replaces a row's config, for example to name an absolute executable, other models, or a built `lib/index.js` path while developing from source. Sign in with each CLI before its first Session, except where noted: Oh My Pi reuses existing local credentials automatically (`authMethods` id `agent`) and MiniMax Code advertises no `authMethods`. Grok Build returns `auth_required` until you run `grok login`; OpenCode requires `opencode auth login` and resumes its advertised sessions with `load`. Kimi Code initializes over ACP but `session/new` returns authentication required until you run `kimi login` or `kimi acp --login`; it resumes with `load`. The route also sets `wireStats: true` so per-step usage, timings, and context occupancy come from the CLI `wire.jsonl` log (Kimi ACP omits `usage`); this fills the bottom composer dock activity and token-usage pills and the context meter.

OpenCode permissions: the bundled `routes.opencode.env.OPENCODE_CONFIG_CONTENT` sets OpenCode's own `permission` policy to `ask` for `edit`, `write`, `bash`, and `webfetch` while leaving `read` allowed by default. Putting the value on the route injects it as a literal environment entry for the OpenCode child process, so it does not depend on an ambient shell value and does not affect other engine rows. These asks make OpenCode send ACP `session/request_permission`; the existing ACP handler answers through the Session permission preset: `workspace-write` asks, `danger-full-access` allows, fallback rejects. This is OpenCode's tool permission policy, not its build/plan mode.

ZCode uses a separate third-party ACP adapter, not an official ZCode ACP: the row runs `node` directly on `acp-extension-zcode` 0.91.0's absolute `dist/cli.js` (not a `.cmd` shim) and its route env points `ZCODE_BIN` at the standalone `zcode-cli/glm/zcode.cjs`, `ZCODE_NODE` at Node.js 22+, and `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` at `zcode-cli/config/provider/zcode-builtin.json`. Those files are the standalone headless CLI extracted from the ZCode 4.0.0 desktop installer (`zcode.cjs` 0.18.0) plus its config provider JSON; keep them in the standalone `zcode-cli` directory (default `D:/01_DevTools/dsh-engine-clis/zcode-cli`). Install `npm install -g acp-extension-zcode`, then sign in with `zcode login` (existing Session credentials can be reused automatically). No ZCode desktop app or TUI installation is needed; this row uses only the extracted headless CLI. The row reads its live catalog from the `configOptions.model` selector after startup model selection (`modelsFromAcpConfigOptions: true`) and uses `modelCatalogSelectionFile` to read cc-switch's `~/.zcode/v2/provider_config.json`, which `modelCatalogWatchFile` also watches. Following enabled `providerRules` (`modelOrder`, then `personalModelIds`), the engine keeps and orders only rows matching `providerId\modelId` exactly and names them with the configured model ids (locally `glm-5.3-flash`, `glm-5.3-flashx`, `glm-5.3-flashx-legal`, `glm-5.4`, matching cc-switch). The adapter's extra Coding Plan rows (`account:bigmodel-individual-coding-plan`) and template-default uppercase `GLM-5.3`/`GLM-5.3-Flash` therefore never appear. When cc-switch adds, removes, or reorders models or switches the ZCode provider, the file change triggers a debounced re-probe and refreshes the DSH menu; the probe prefers the newest configured first model as its seed, so removing the previous first row still refreshes. The engine probes every cc-switch-configured model in turn, so each row advertises its own measured reasoning efforts (locally all three GLM-5.3 variants report low/high/max with default max, while `glm-5.4` reports disabled/enabled with default enabled) and refreshes them on re-probe; unprobed rows advertise none, so DSH never sends an unaccepted level. The static fallback is the non-Coding-Plan `zcode-bigmodel\glm-5.3-flash` (named `glm-5.3-flash`, text/image, no effort), and declares `contextWindow: 1000000`. That default row is also the live catalog's context policy: other undeclared live rows inherit this window (effort is never inherited), so all four local GLM models enter DSH with a 1,000,000-token window (Zhipu documents 1M for GLM-5.3 and Flash/FlashX; local ZCode rules and `provider_config.json` likewise declare 1M for `glm-5.3.*` and `glm-5.4`) instead of falling back to 200K. The fallback is used only before the first successful probe or while the configuration file is missing/invalid; an explicitly empty cc-switch model list keeps the last valid catalog (or this fallback on cold start) so the DSH roster remains valid; malformed JSON logs only an error code. A pre-login DSH smoke reached initialize/session new but the adapter rejected model selection because it had no provider-registry snapshot; sign in before using this row. Login-dependent prompts and permission behavior remain unverified.

Oh My Pi (OMP 19.7.1) is configured with `command: omp`, `args: [--mode, acp, --approval-mode, always-ask]`, `configOptions: { model: model, effort: thinking }`, and `resume: [load]`. Its 42 models come from the local OMP catalog, default to `cc-switch-aicode-with/gpt-6.2-sol`, and offer thinking `off/auto/low/medium/high/xhigh/max` with default `high`; all declare text/image input. With always-ask, write tools raise ACP `session/request_permission` (allow_once/allow_always/reject_once) and DSH permission presets answer; in the probe, cancelling the request returned `stopReason=end_turn` and the file was not written, while reading `read-probe.txt` raised no permission request and read tools are allowed directly. Existing local credentials are accepted through `authMethods` id `agent`; a real default-model ACP prompt returned `end_turn`. Other model/thinking combinations and `resume: [load]` are not individually tested; the `mode` option is not mapped.

MiniMax Code (0.8.9) is launched with `command: node` and `args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]` (not `mcode.cmd`), with `configOptions: { model: model, effort: thinkingEffort }` and `resume: [load]`. The model catalog is read live from ACP `session/new` `models.availableModels` at startup and when `~/.minimax/config.yaml` changes (`modelsFromAcp: true`); when the catalog contains `custom_provider:*` rows (CC Switch configured providers), only those rows are returned so built-in MiniMax models do not pollute the list; the four configured CC Switch custom rows are the fallback. Its default prefers ACP `currentModelId` and otherwise falls back to a same-name custom row (currently `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`). CC Switch custom models do not advertise `thinkingEffort` in ACP and offer no reasoning effort options (a stale effort is cleared from the session selection when the catalog refreshes); all declare text/image input. The handshake advertises no `authMethods`, and a real default-model prompt returned `end_turn`. Other model/thinking combinations, `resume: [load]`, and tool permission approvals are not individually tested. `permissionMode` (`default/auto/bypassPermissions`) is MiniMax's own configOption and is not controlled by DSH permission presets: the local config currently sets it to `default` (Ask), yet writes inside the workspace still complete automatically without a permission request; upstream control or another restriction is needed. The `contextWindow` config option is not mapped; model windows come from ACP `_meta.minimax-code/model.contextLimit`. The `mode` option is not mapped.

Auxiliary model calls for Session titles, compaction, timeline reports, and plugins are not sent to those external CLIs. They prefer the engine row's `auxiliaryRoute: { provider, model }`; without it, the Harness chooses the host's current native default model. The bundle therefore stores no account, provider, or model ID for these calls.

In a new Session, open the model selector and choose **Engine**, **Model**, or **Reasoning effort** before the first message. Choosing an engine records that engine's default model; choosing one of the engine's models selects that engine on the engine row. The engine pane shows the current engine, model, and reasoning effort (Selected or Not selected) and offers **Lock current selection**; once locked, every engine in the list stays visible read-only with a lock glyph and Locked. The agent preset stays whatever mode you picked (for example Standard). After the first message the Session also keeps that harness and model.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Source map

| File | Role |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | The inserted rows |
| [`src/index.ts`](src/index.ts) | Empty module entry of the bundle package |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Harness binding](../harness/README.md) — choosing, binding, and locking a Session's harness and model.
- [ACP engine](../harness-engine-acp/README.md) — the engine rows' fields and recovery.
- [Agent presets](../../preset/agent-preset/README.md) — the preset declarations the layer inserts.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through [`dsh-harness`](../harness/README.md#model-experience) and the [ACP engine](../harness-engine-acp/README.md#model-experience), which this layer mounts.

#### KV Cache effect

None of its own; the mounted packages describe how engine conversations and the model lock keep cache prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Model lists are a starting set** — engine CLIs accept models this layer does not list; add them through a profile patch of the engine row.
- **No Claude Code or Codex harness yet** — those engines are not part of this layer.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
