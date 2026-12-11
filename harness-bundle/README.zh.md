---
description: "面向按会话选择 Harness 与模型的用户的会话 Harness profile 层：Harness 绑定，以及 Antigravity、Grok Build、Claude Code 与 Codex 引擎。"
kind: "package-bundle"
---

# dsh-harness-bundle

[English](README.md) | 中文

## 概述

把本 bundle 安装到 profile 中，即可为每个新会话选择 Harness 与模型，并在整个会话中保持不变。它挂载 [`dsh-harness`](../harness/README.zh.md)（在每个会话的第一条消息之后锁定其模型）、两个 [ACP 引擎](../harness-engine-acp/README.zh.md) 行（Antigravity `agy acp` 与 Grok Build `grok agent stdio`）、一个 [Claude Code](../harness-engine-claude/README.zh.md) 行（`claude -p` stream-json）和一个 [Codex](../harness-engine-codex/README.zh.md) 行（`codex app-server --stdio`）。Standard 等 agent preset 保留原有工具；每个引擎的模型出现在模型选择器里，会话顶栏同步显示当前路由。每个引擎 CLI 保留自己的登录与设置。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把本 bundle 加入 profile 的 `dsh.profile.bundles`，或把它的补丁作为 overlay 加载。该层插入以下行：

| 行 id | 插件 | 职责 |
|---|---|---|
| `harness` | `dsh-harness` | 绑定、锁定与引擎路由 |
| `harness-engine-antigravity` | `dsh-harness-engine-acp` | `agy acp`；通过 ACP 配置项 `model` 与 `thought_level` 设置模型与推理强度 |
| `harness-engine-grok-build` | `dsh-harness-engine-acp` | `grok agent stdio`；通过 `-m` 与 `--reasoning-effort` 设置模型与推理强度，登录方式为 `grok.com` |
| `harness-engine-claude-code` | `dsh-harness-engine-claude` | `claude -p` stream-json；模型与推理强度通过 `--model` 与 `--effort` 传入 |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `codex app-server --stdio`；模型写在线程上，推理强度写在 `turn/start` |

引擎行从 `PATH` 启动 `agy`、`grok`、`claude` 与 `codex`。以行 id 为键的 profile 补丁可以替换某行的配置，例如指定可执行文件的绝对路径、其他模型，或源码开发时指向已构建的 `lib/index.js`。在每个 CLI 的第一个会话之前先用该 CLI 登录：在运行 `grok login` 之前，Grok Build 会一直回答 `auth_required`。

在新会话中，在第一条消息之前打开模型选择器，分别选择**引擎**、**模型**或**推理强度**。选择引擎会记录该引擎的默认模型；在引擎的模型列表里选一项会在引擎行上选中对应引擎。agent preset 仍为你选定的模式（例如 Standard）。第一条消息之后，会话保持该 Harness 与模型。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`cordis.patch.yml`](cordis.patch.yml) | 插入的行 |
| [`src/index.ts`](src/index.ts) | bundle 包的空模块入口 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Harness 绑定](../harness/README.zh.md)——选择、绑定与锁定会话的 Harness 与模型。
- [ACP 引擎](../harness-engine-acp/README.zh.md)——引擎行的字段与恢复。
- [Agent preset](../../preset/agent-preset/README.zh.md)——该层插入的 preset 声明。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过本层挂载的 [`dsh-harness`](../harness/README.zh.md#model-experience) 与 [ACP 引擎](../harness-engine-acp/README.zh.md#model-experience)。

#### KV Cache 影响

本层自身没有影响；所挂载的包说明了引擎对话与模型锁定如何保持缓存前缀。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **模型列表只是初始集合** —— 引擎 CLI 接受本层未列出的模型；可通过引擎行的 profile 补丁添加。
- **尚无 Claude Code 或 Codex Harness** —— 这两个引擎不在本层中。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
