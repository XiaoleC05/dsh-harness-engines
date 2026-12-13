---
description: "The Codex session engine: one persistent codex app-server --stdio thread per Session, resumed with thread/resume."
kind: "package-reference"
---

# dsh-harness-engine-codex

English | [中文](README.zh.md)

## Summary

Mount this row to run Codex as a Session harness. The row starts `codex app-server --stdio` and keeps one JSON-RPC thread per Session. Each model step is one `turn/start`. A released process reopens the recorded thread with `thread/resume`. Command and file approvals are answered by the harness permission policy.

## Table of Contents

- [Use this package](#use-this-package)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

The row needs `ctx.harness` from [`dsh-harness`](../harness/README.md) and `ctx.subprocess`. [`dsh-harness-bundle`](../harness-bundle/README.md) inserts a `codex` row. A profile patch can point `command` at an absolute executable and list that CLI's models:

```yaml
- id: harness-engine-codex
  name: 'dsh-harness-engine-codex'
  config:
    engine: codex
    displayName: Codex
    preset: harness-codex
    command: codex
    configFile: config.toml
    args: [app-server, '--stdio']
    routes:
      codex:
        displayName: Codex
        models:
          - id: gpt-6.1-sol
            name: GPT 6.1 Sol
            default: true
            contextWindow: 872000
            efforts: [low, medium, high, xhigh]
            defaultEffort: high
```

`configFile` is a Codex `config.toml`. Each catalog read uses the top-level `model` field, the one before the first table. `model_catalog_json`, when set, supplies that model's `supported_reasoning_levels`; those are the only efforts the menu offers. `model_reasoning_effort` is the default when it is one of those efforts, and otherwise the catalog default or the route default is when that value is listed. The context window is the greatest positive window among the route, `model_context_window`, and the catalog's `context_window` and `max_context_window`. A known id keeps that model's display name. A missing file, or a file with no top-level model, keeps `models`. Loading the row does not start the CLI. A later write of that file, or of its referenced catalog in another directory, emits `llm/models-updated`, and the composer reloads the catalog.

The thread is started with `approvalPolicy: on-request` and `sandbox: workspace-write`, so permission requests reach the harness. `effort` is sent on `turn/start` when the Session chose one. Sign in with the Codex CLI before the first Session.

If the CLI does not acknowledge cancellation within `cancelGraceMs`, the engine closes the process. The next turn resumes the recorded thread.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Harness binding](../harness/README.md) — engine registration, turn input, and the lock.
- [Harness bundle](../harness-bundle/README.md) — the profile layer that inserts this row.
- [Codex subagent](../../subagent/subagent-codex/README.md) — the one-shot app-server backend.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through [`dsh-harness`](../harness/README.md#model-experience), which selects each turn's input; this package sends that input as ordered `turn/start` text and `localImage` items.

#### KV Cache effect

The app-server process stays up between turns, so the thread keeps its context. After an idle release, `thread/resume` continues the stored thread.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Images need a declared model** — a model that lists `image` in `inputModalities` receives `localImage` turn input; every other model receives text in their place.
- **Tool calls are reasoning lines** — command and file items are not structured tool cards.
- **Sign-in stays with the CLI** — the engine does not store Codex credentials.
- **One process per Session** — concurrent Sessions each start their own app-server.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
