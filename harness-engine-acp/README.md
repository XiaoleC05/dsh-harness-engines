---
description: "The generic ACP engine for users and maintainers who run an ACP agent CLI, such as Antigravity or Grok Build, as a Session harness with one persistent agent conversation per Session."
kind: "package-reference"
---

# dsh-harness-engine-acp

English | [中文](README.zh.md)

## Summary

Mount one row per ACP agent CLI that runs as a Session harness, such as Antigravity (`agy acp`) or Grok Build (`grok agent stdio`). A Session using one of that row's provider routes keeps one agent process and one ACP session. Each model step is one `session/prompt` turn, so the agent keeps its context between messages and resumes the recorded session after a restart or an idle release. The CLI keeps its own sign-in and tools; the row chooses the command, model, and permission answers.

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

The row needs `ctx.harness` from [`dsh-harness`](../harness/README.md) and `ctx.subprocess`. [`dsh-harness-bundle`](../harness-bundle/README.md) inserts rows for Antigravity and Grok Build with their presets. A profile patch replaces a row's config to point at another executable, such as a CLI outside `PATH`:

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

### What a Session gets

The first step of a Session starts the agent, initializes ACP without client file or terminal capabilities, creates an ACP session in the Session's directory, and applies the model and effort. Each step preserves the order of text and supported image blocks. Agent message chunks become answer text, thought chunks become reasoning, and tool calls are recorded live as native tool-card events (`harness_external`; bridged `dsh.*` tools keep their own names). Context occupancy uses the agent's `usage_update`; without that notification it uses the latest single-call response usage (uncached input + cache reads + cache writes, excluding output). Grok 2.x places usage in the private `_meta.usage` of the `session/prompt` response: a single-call reading is normalized for both occupancy and charges, while a `modelCalls > 1` turn aggregate is used only for charges and never as the latest call or occupancy. Occupancy stays absent there so the Host estimate applies. A permission request is answered by the harness policy; `allow` and `reject` select the agent's one-time option, and cancel if that option is unavailable.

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
| [`src/conversation.ts`](src/conversation.ts) | One Session's ACP process, handshake, session reopening, turns, update mapping, and teardown |

### Process and teardown

The agent starts through `ctx.subprocess` with the route's `env` and resolved credentials over the scrubbed parent environment, so Sessions with different routes never share an environment. Its stderr is inherited by the Host. Closing a conversation closes the ACP connection, ends stdin, waits `disposeEofGraceMs` for the agent to exit, then terminates the managed process range and waits for it to empty.

### Session reopening

`resume` uses `session/resume` when the agent advertises `sessionCapabilities.resume`, and `load` uses `session/load` when it advertises `loadSession`; updates the agent replays during a load do not reach the turn. An `auth_required` answer to a session request triggers `authenticate` once and the request is repeated.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Harness binding](../harness/README.md) — engine registration, turn input, and the lock.
- [Harness bundle](../harness-bundle/README.md) — the shipped Antigravity and Grok Build rows.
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
- **No exact latest-call occupancy for multi-call turns** — standard ACP usage is a whole-turn total, including Grok multi-step tool turns; those turns record charges only and the Host estimates the next prompt occupancy until a new single-call reading or `usage_update` arrives. Configure each model's declared window (Grok 2.0.21 reports Composer 2.5 as 200000 and Auto/Grok 4.7 as 256000); overstating it makes compaction too late.
- **Plans and mode changes are not shown** — only message text, thoughts, and tool calls reach the Session.
- **One process per Session** — concurrent engine Sessions each run their own agent process.
- **Sign-in stays with the CLI** — the engine never creates an account or stores the agent's credentials.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
