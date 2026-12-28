---
description: "Claude Code 会话引擎：每个会话一个持久的 claude -p stream-json 进程，并用 --resume 恢复。"
kind: "package-reference"
---

# dsh-harness-engine-claude

[English](README.md) | 中文

## 概述

挂载本行即可把 Claude Code 作为会话 Harness。Claude Code 2.1 没有 `acp` 命令，因此本行以 stream-json 的 stdin/stdout 和 `--permission-prompt-tool stdio` 启动 `claude -p`。一个会话保持一个进程。每个模型步骤是一条用户消息；进程被释放之后，用 `--resume` 恢复已记录的会话。

## 目录

- [使用本包](#use-this-package)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

本行需要 [`dsh-harness`](../harness/README.zh.md) 的 `ctx.harness` 和 `ctx.subprocess`。[`dsh-harness-bundle`](../harness-bundle/README.zh.md) 会插入一行 `claude`。profile 补丁可以把 `command` 指到绝对路径，并列出该 CLI 接受的模型：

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

`settingsFile` 是 Claude Code 的 `settings.json`。每次读取目录时，模型 id 取自 `env.ANTHROPIC_MODEL`、`env.ANTHROPIC_DEFAULT_OPUS_MODEL`、`env.ANTHROPIC_DEFAULT_SONNET_MODEL`、`env.ANTHROPIC_DEFAULT_HAIKU_MODEL` 和 `env.ANTHROPIC_DEFAULT_FABLE_MODEL`，显示名取自对应的 `*_MODEL_NAME`。同一个 id 只占一行。`env.CLAUDE_CODE_AUTO_COMPACT_WINDOW` 在为正整数时作为上下文窗口，否则窗口是 1000000。推理强度取 `routes` 里该 id 声明的列表；settings 里的 id 是新的时，用路由默认模型的强度列表。`modelSettings.<id>.effortLevel` 在属于这些强度时作为该模型的默认强度，否则用文档的 `effortLevel`，再否则用路由默认值。文件缺失，或其中没有这些 id 时，仍使用 `models`。加载本行不会启动 CLI。之后写入该文件会发出 `llm/models-updated`，作曲器重新加载目录。

省略 `args` 时使用 `-p`、stream-json 输入与输出、`--verbose`、`--include-partial-messages`，以及由 Host 回答的权限提示。引擎会追加 `--model`、会话选择了推理强度时的 `--effort`，以及重新打开已记录会话时的 `--resume`。第一个会话之前先用 Claude CLI 登录。

开启默认流式部分消息时，每个顶层 `message_start → message_stop` 作为一次内部模型请求步骤上报给 Harness，包含首个文本、推理或工具调用增量与请求自身 usage；`result.usage` 作为整轮累计桶。DSH `assistant/message` 仍保留最近一次请求的 usage，供上下文占用使用。

如果 CLI 在 `cancelGraceMs` 内仍未响应取消，引擎会关闭进程。下一轮会恢复已记录的对话。

CLI 上报的子代理 Task 运行（`parent_tool_use_id` sidechain）显示在会话的原生「子智能体」分区，每个子代理有独立的只读子会话记录；父行仅保留粗粒度元数据，子代理的提示、正文与工具活动不会进入父会话。

可选的 `auxiliaryRoute: { provider, model }` 指定会话标题、压缩和插件辅助调用使用的原生路由。省略时由 Harness 选择宿主原生模型；这些调用不启动或占用 Claude CLI 进程。

-----

<a id="further-exploration"></a>
## 进一步探索

- [Harness 绑定](../harness/README.zh.md)——引擎注册、轮次输入与锁定。
- [Harness bundle](../harness-bundle/README.zh.md)——插入本行的 profile 层。
- [Claude Code 子代理](../../subagent/subagent-claude-code/README.zh.md)——一次性的 Agent SDK 后端。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 [`dsh-harness`](../harness/README.zh.md#model-experience)：它选定每一轮的输入，本包把该输入按顺序写成 stream-json 文本块和 Base64 图片块。

#### 系统提示

每个新进程通过 `--append-system-prompt-file` 追加会话渲染后的提示，内容写入临时文件，进程释放时删除。Claude 保留自己的系统提示与工具集。

#### MCP 服务

宿主为本对话提供工具时，它们通过 `--mcp-config <file>` 传给 Claude：临时文件为每个端点声明一个 `http` 服务，随进程一起删除。该配置不声明 strict，因此用户自己 Claude 设置里的服务仍然可用。

#### KV Cache 效果

Claude 进程在轮次之间保持运行，因此 Claude 可以复用自己的会话。空闲释放之后，`--resume` 继续已存储的会话。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **图片需要模型声明** —— 在 `inputModalities` 中列出 `image` 的模型会收到 Anthropic 图片块；其余模型收到替代文本。
- **引擎自有工具使用通用原生卡片** —— Claude 自己的工具以 `harness_external` 原生卡片实时显示状态和标题；经桥接的 `dsh.*` 工具保留自己的原生卡片。
- **登录留在 CLI** —— 引擎不保存 Claude 凭据。
- **每个会话一个进程** —— 并发会话各自启动自己的 `claude` 进程。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
