---
description: "Codex 会话引擎：每个会话一个持久的 codex app-server --stdio 线程，并用 thread/resume 恢复。"
kind: "package-reference"
---

# dsh-harness-engine-codex

[English](README.md) | 中文

## 概述

挂载本行即可把 Codex 作为会话 Harness。本行启动 `codex app-server --stdio`，每个会话保持一个 JSON-RPC 线程。每个模型步骤是一次 `turn/start`。进程被释放之后，用 `thread/resume` 重新打开已记录的线程。命令与文件批准由 Harness 权限策略回答。

## 目录

- [使用本包](#use-this-package)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

本行需要 [`dsh-harness`](../harness/README.zh.md) 的 `ctx.harness` 和 `ctx.subprocess`。[`dsh-harness-bundle`](../harness-bundle/README.zh.md) 会插入一行 `codex`。profile 补丁可以把 `command` 指到绝对路径，并列出该 CLI 的模型：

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

指定 `configFile` 后，插件会按模型 ID 合并当前 profile、顶层模型、其他 profile、路由配置和 `model_catalog_json` 里的可见模型。未指定目录时，会查找配置文件旁的 `models_cache.json`。除非路由显式设置 `CODEX_HOME`，CLI 会使用配置文件所在目录。配置文件不可读时仍保留路由模型。修改文件会刷新菜单，无需启动 CLI。

每个模型独立读取上下文上限和支持的推理档位。`model_reasoning_effort` 受支持时优先于目录和路由默认值。菜单显示同一 ID 对应的最大有效窗口。输入框右下角的上下文用量指示器优先采用运行中上报的 `modelContextWindow`，用量按最后一次请求计算。

线程以 `approvalPolicy: on-request` 和 `sandbox: workspace-write` 启动，因此权限请求会到达 Harness。会话选择了推理强度时，`effort` 写在 `turn/start` 上。第一个会话之前先用 Codex CLI 登录。

如果 CLI 在 `cancelGraceMs` 内仍未响应取消，引擎会关闭进程。下一轮会恢复已记录的对话。

-----

<a id="further-exploration"></a>
## 进一步探索

- [Harness 绑定](../harness/README.zh.md)——引擎注册、轮次输入与锁定。
- [Harness bundle](../harness-bundle/README.zh.md)——插入本行的 profile 层。
- [Codex 子代理](../../subagent/subagent-codex/README.zh.md)——一次性的 app-server 后端。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 [`dsh-harness`](../harness/README.zh.md#model-experience)：它选定每一轮的输入，本包把该输入按顺序写成 `turn/start` 的文本与 `localImage` 条目。

#### 系统提示

线程在 `thread/start` 与 `thread/resume` 上以 `developerInstructions` 收到会话渲染后的提示，因此恢复的线程保持同一模式。Codex 保留自己的基础指令与工具集。

#### MCP 服务

宿主为本对话提供的工具以 `-c mcp_servers.<name>.url=...` 随命令行传入，因为该进程使用会话自己的 Codex 目录。端点 URL 自带 token，因此无需配置头部。

#### KV Cache 效果

app-server 进程在轮次之间保持运行，因此线程保留自己的上下文。空闲释放之后，`thread/resume` 继续已存储的线程。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **图片需要模型声明** —— 在 `inputModalities` 中列出 `image` 的模型会收到 `localImage` 轮次输入；其余模型收到替代文本。
- **工具调用显示为推理行** —— 命令与文件条目不是结构化工具卡片。
- **登录留在 CLI** —— 引擎不保存 Codex 凭据。
- **每个会话一个进程** —— 并发会话各自启动自己的 app-server。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
