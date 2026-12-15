---
description: "The Session harness profile layer for users who choose a harness and a model per Session: the harness binding plus Antigravity, Grok Build, Claude Code, and Codex engines."
kind: "package-bundle"
---

# dsh-harness-bundle

English | [中文](README.zh.md)

## Summary

Install this bundle into a profile to choose a harness and a model for each new Session and keep both for the whole Session. It mounts [`dsh-harness`](../harness/README.md), which locks every Session's model after its first message, two [ACP engine](../harness-engine-acp/README.md) rows (Antigravity `agy acp` and Grok Build `grok agent stdio`), a [Claude Code](../harness-engine-claude/README.md) row (`claude -p` stream-json), and a [Codex](../harness-engine-codex/README.md) row (`codex app-server --stdio`). Standard and other agent presets keep their tools; each engine's models appear in the model selector, and the session header shows the active route. Each engine CLI keeps its own sign-in and settings.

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
| `harness-engine-claude-code` | `dsh-harness-engine-claude` | `claude -p` stream-json; model and effort through `--model` and `--effort` |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `codex app-server --stdio`; model on the thread and effort on `turn/start` |
| `harness-engine-pi` | `dsh-harness-engine-pi` | `pi --mode rpc --offline`; models from Pi's agent directory and configured routes |

The engine rows start `agy`, `grok`, `claude`, `codex`, and `pi` from `PATH`. A profile patch keyed by row id replaces a row's config, for example to name an absolute executable, other models, or a built `lib/index.js` path while developing from source. Sign in with each CLI before its first Session. Grok Build returns `auth_required` until you run `grok login`.

Auxiliary model calls for Session titles, compaction, timeline reports, and plugins are not sent to those external CLIs. They prefer the engine row's `auxiliaryRoute: { provider, model }`; without it, the Harness chooses the host's current native default model. The bundle therefore stores no account, provider, or model ID for these calls.

In a new Session, open the model selector and choose **Engine**, **Model**, or **Reasoning effort** before the first message. Choosing an engine records that engine's default model; choosing one of the engine's models selects that engine on the engine row. The agent preset stays whatever mode you picked (for example Standard). After the first message the Session keeps that harness and model.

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
