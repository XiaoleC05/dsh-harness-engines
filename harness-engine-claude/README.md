---
description: "The Claude Code session engine: one persistent claude -p stream-json process per Session, resumed with --resume."
kind: "package-reference"
---

# dsh-harness-engine-claude

English | [中文](README.zh.md)

## Summary

Mount this row to run Claude Code as a Session harness. Claude Code 2.1 does not provide an `acp` command, so the row starts `claude -p` with stream-json on stdin and stdout and `--permission-prompt-tool stdio`. A Session keeps one process. Each model step is one user message, and a released process resumes the recorded session with `--resume`.

## Table of Contents

- [Use this package](#use-this-package)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

The row needs `ctx.harness` from [`dsh-harness`](../harness/README.md) and `ctx.subprocess`. [`dsh-harness-bundle`](../harness-bundle/README.md) inserts a `claude` row. A profile patch can point `command` at an absolute executable and list the models that CLI accepts:

```yaml
- id: harness-engine-claude-code
  name: 'dsh-harness-engine-claude'
  config:
    engine: claude-code
    displayName: Claude Code
    preset: harness-claude-code
    command: claude
    settingsFile: settings.json
    routes:
      claude-code:
        displayName: Claude Code
        models:
          - id: claude-sonnet-5-5
            name: Sonnet 5.5
            default: true
            contextWindow: 1000000
            efforts: [low, medium, high, xhigh, max]
            defaultEffort: high
```

`settingsFile` is a Claude Code `settings.json`. Each catalog read takes ids from `env.ANTHROPIC_MODEL`, `env.ANTHROPIC_DEFAULT_OPUS_MODEL`, `env.ANTHROPIC_DEFAULT_SONNET_MODEL`, `env.ANTHROPIC_DEFAULT_HAIKU_MODEL`, and `env.ANTHROPIC_DEFAULT_FABLE_MODEL`, and display names from the matching `*_MODEL_NAME` fields. One id is one row. `env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` is the context window when it is a positive integer; otherwise the window is 1000000. Efforts are the ones declared for that id on `routes`, or the route's default model's efforts when the settings id is new. `modelSettings.<id>.effortLevel` is that model's default effort when it is one of those efforts; otherwise the document's `effortLevel` is, and otherwise the route default is. A missing file, or a file with none of those ids, keeps `models`. Loading the row does not start the CLI. A later write of that file emits `llm/models-updated`, and the composer reloads the catalog.

Omitted `args` are `-p`, stream-json input and output, `--verbose`, `--include-partial-messages`, and host permission prompts. The engine appends `--model`, `--effort` when the Session chose one, and `--resume` when reopening a recorded session. Sign in with the Claude CLI before the first Session.

With the default partial-message stream enabled, each top-level `message_start → message_stop` is reported to the Harness as one internal model-request step with its first text, reasoning, or tool-call delta and its own usage; `result.usage` carries the cumulative turn buckets. DSH `assistant/message` still keeps the latest request's usage for context occupancy.

If the CLI does not acknowledge cancellation within `cancelGraceMs`, the engine closes the process. The next turn resumes the recorded conversation.

Subagent Task runs that the CLI reports (`parent_tool_use_id` sidechains) appear in the Session's native 子智能体 section, each with its own read-only child transcript; the parent rows carry only coarse metadata, and child prompts, words, and tool activity never enter the parent body.

An optional `auxiliaryRoute: { provider, model }` selects the native route for Session titles, compaction, and plugin auxiliary calls. When omitted, the Harness selects the host's native model; these calls neither start nor occupy the Claude CLI process.

-----

<a id="further-exploration"></a>
## Further Exploration

- [Harness binding](../harness/README.md) — engine registration, turn input, and the lock.
- [Harness bundle](../harness-bundle/README.md) — the profile layer that inserts this row.
- [Claude Code subagent](../../subagent/subagent-claude-code/README.md) — the one-shot Agent SDK backend.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through [`dsh-harness`](../harness/README.md#model-experience), which selects each turn's input; this package sends that input as ordered stream-json text and base64 image blocks.

#### System prompt

Each new process appends the Session's rendered prompt through `--append-system-prompt-file`, written to a temporary file that is removed when the process is released. Claude keeps its own system prompt and tool set.

#### MCP servers

When the Host offers tools for this conversation, they reach Claude through `--mcp-config <file>`: a temporary file declaring one `http` server per endpoint, removed with the process. The config is not declared strict, so servers from the user's own Claude settings stay available.

#### KV Cache effect

The Claude process stays up between turns, so Claude can reuse its session. After an idle release, `--resume` continues the stored session.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Images need a declared model** — a model that lists `image` in `inputModalities` receives Anthropic image blocks; every other model receives text in their place.
- **Engine-owned tool cards are generic** — Claude's own tools use native `harness_external` cards with live status and title; bridged `dsh.*` tools keep their own native cards.
- **Sign-in stays with the CLI** — the engine does not store Claude credentials.
- **One process per Session** — concurrent Sessions each start their own `claude` process.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
