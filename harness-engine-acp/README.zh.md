---
description: "面向把 Antigravity、Grok Build 等 ACP Agent CLI 作为会话 Harness 运行的用户和维护者的通用 ACP 引擎：每个会话保持一个持久的 Agent 对话。"
kind: "package-reference"
---

# dsh-harness-engine-acp

[English](README.md) | 中文

## 概述

每个作为会话 Harness 运行的 ACP Agent CLI 挂载本插件的一行，例如 Antigravity（`agy acp`）或 Grok Build（`grok agent stdio`）。使用该行提供方路由的会话保持一个 Agent 进程和一个 ACP 会话。每个模型步骤都是一轮 `session/prompt`，因此 Agent 在消息之间保留自己的上下文，并在重启或空闲释放之后恢复已记录的会话。CLI 保留自己的登录与工具；该行选择命令、模型以及对权限请求的应答。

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

该行需要 [`dsh-harness`](../harness/README.zh.md) 提供的 `ctx.harness` 以及 `ctx.subprocess`。[`dsh-harness-bundle`](../harness-bundle/README.zh.md) 会插入 Antigravity 与 Grok Build 的行及其 preset。profile 补丁可以替换某行的配置，指向另一个可执行文件，例如不在 `PATH` 上的 CLI：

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

| 字段 | 默认值 | 含义 |
|---|---|---|
| `engine` | 必填 | 记录在会话绑定中的引擎身份 |
| `displayName` | 必填 | 锁定与失败消息中使用的名称 |
| `preset` | 必填 | 本引擎服务的会话所用的 Agent preset |
| `command`、`args` | 必填、`[]` | Agent 可执行文件及其参数 |
| `modelArgs` | 无 | 在 `insertAt` 处插入 `args` 的参数；`{model}` 与 `{effort}` 取会话的模型与推理强度，没有推理强度时省略强度参数 |
| `configOptions` | 无 | 接收模型 id（`model`）与推理强度（`effort`）的 ACP 会话配置项。Grok 2.x 忽略启动参数 `--reasoning-effort`，因此强度应映射到运行时的 `reasoning_effort` 配置项 |
| `authenticate` | 无 | Agent 回答 `auth_required` 时使用一次的认证方式 |
| `resume` | `[resume, load]` | 依次尝试重新打开已记录 ACP 会话的方法 |
| `routes` | 必填 | 提供方路由，每条包含显示名、`env`、`credentialEnv`（按变量名给出凭据引用），以及可带 `default`、`contextWindow`、`efforts`、`defaultEffort`、`inputModalities` 的模型 |
| `auxiliaryRoute` | 无 | 以 `{ provider, model }` 显式指定会话标题、压缩与插件辅助请求所用的原生路由；省略时由宿主选择原生默认模型，不占用 ACP 会话或启动额外引擎轮次 |
| `permission` | `workspace-write: ask`、`danger-full-access: allow`，兜底 `reject` | 按会话权限预设应答权限请求 |
| `idleTimeoutMs` | `1800000` | 会话的 Agent 进程空闲多久后被释放 |
| `approvalTimeoutMs` | 无 | 未应答的权限请求多久后被拒绝 |
| `startTimeoutMs` | `60000` | 每个启动请求的时限 |
| `cancelGraceMs` | `10000` | 取消后等待 Agent 结束提示、再释放其进程的时长 |
| `disposeEofGraceMs`、`disposeGraceMs` | `6000`、`3000` | stdin EOF 之后的宽限期，以及各终止层级之间的宽限期 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-harness-engine-acp)列出全部可接受字段。

### 会话得到什么

会话的第一个步骤启动 Agent，在不提供客户端文件或终端能力的情况下初始化 ACP，在会话目录中创建 ACP 会话，并应用模型与推理强度。每个步骤按顺序发送文本块与受支持的图片块。Agent 的消息 chunk 成为回答正文，思考 chunk 成为推理，工具调用实时记录为原生工具卡事件（`harness_external`；桥接的 `dsh.*` 工具保留原名）。上下文占用采用 Agent 上报的 `usage_update`；没有该通知时采用最近一次单次模型调用的响应用量（未缓存输入 + 缓存读取 + 缓存写入，不含输出）。Grok 2.x 把用量放在 `session/prompt` 响应的私有 `_meta.usage` 中：单调用归一化后用于占位与计费；`modelCalls > 1` 的整轮累计只用于计费，不当作最近调用或上下文占用，此时占位留空交给宿主估算。权限请求由 Harness 策略应答；`allow` 与 `reject` 选择 Agent 提供的一次性选项，没有匹配的单次选项时取消请求。

如果代理未提供配置中指定的独立推理强度选项，且模型选项里明确列出了 `<模型>-<强度>`，引擎在创建和恢复会话时会选择该档位。

### 失败与恢复

回答 `auth_required` 的 Agent 会用 `authenticate` 认证一次；没有配置该项或登录失败时，该轮以 `HARNESS_ENGINE_AUTH_REQUIRED` 结束，用户需用 CLI 登录。超过 `startTimeoutMs` 或遇到进程退出的启动请求以 `HARNESS_ENGINE_START_FAILED` 结束。用 `resume` 中的任何方法都无法恢复已记录会话的 Agent 以 `HARNESS_ENGINE_SESSION_LOST` 结束。取消会发送 `session/cancel`；在 `cancelGraceMs` 内未结束提示的 Agent 会失去其进程，下一个步骤恢复该会话。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置 schema 与引擎注册 |
| [`src/conversation.ts`](src/conversation.ts) | 单个会话的 ACP 进程、握手、会话重新打开、轮次、更新映射与清理 |

### 进程与清理

Agent 通过 `ctx.subprocess` 启动，在清理过的父环境之上叠加路由的 `env` 与解析出的凭据，因此使用不同路由的会话从不共享环境。其 stderr 继承到 Host。关闭对话会关闭 ACP 连接、结束 stdin、等待 `disposeEofGraceMs` 让 Agent 退出，然后终止受管进程范围并等待其清空。

### 会话重新打开

当 Agent 声明 `sessionCapabilities.resume` 时，`resume` 使用 `session/resume`；当它声明 `loadSession` 时，`load` 使用 `session/load`；加载期间 Agent 回放的更新不会进入该轮。会话请求收到 `auth_required` 应答时会触发一次 `authenticate`，然后重复该请求。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Harness 绑定](../harness/README.zh.md)——引擎注册、轮次输入与锁定。
- [Harness bundle](../harness-bundle/README.zh.md)——随附的 Antigravity 与 Grok Build 行。
- [ACP 子代理](../../subagent/subagent-acp/README.zh.md)——一次性的 ACP 委派后端。
- [子进程接缝](../../subprocess/subprocess/README.zh.md)——进程环境清理与终止。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 [`dsh-harness`](../harness/README.zh.md#model-experience)：它选择每一轮的输入；本包把该输入按顺序作为 ACP 文本块和图片块发送。

#### 系统提示

ACP 不带系统提示，因此新会话的首个 `session/prompt` 以会话渲染后的提示开头；恢复的会话沿用历史中已有的那份。Agent 保留自己的系统提示与工具集。

#### MCP 服务

宿主为本对话提供的工具放在 `session/new`、`session/resume` 与 `session/load` 的 `mcpServers` 列表里，每个都是一个名为 `dsh` 的 `http` 服务。URL 已自带 token，因此头部列表留空；Agent 自行挂载它们，并保留自己的服务。

#### KV Cache 影响

Agent 进程及其 ACP 会话在轮次之间持续存在，因此 Agent 可以复用其缓存；空闲释放之后，恢复的会话延续 Agent 已保存的上下文。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **没有客户端能力** —— Agent 使用自己的文件、终端与工具实现；Harness 的 MCP 服务器不会转发。
- **图片需要模型声明且 Agent 接受** —— 在 `inputModalities` 中列出 `image` 的模型会在 `session/prompt` 中发送图片块；未声明 `promptCapabilities.image` 的 Agent 会收到替代文本。
- **多调用轮次没有最近一次的精确占位** —— 标准 ACP 用量是整轮汇总，Grok 多步工具轮也不例外；此类轮次只记录计费累计，下一请求的上下文占用由宿主估算，直到引擎给出新的单调用读数或 `usage_update`。模型窗口按 CLI 声明的有效值配置（Grok 2.0.21：Composer 2.5 为 200000，Auto 与 Grok 4.7 为 256000）；高报窗口会让压缩过晚。
- **不显示计划与模式变化** —— 只有消息正文、思考与工具调用会进入会话。
- **每个会话一个进程** —— 并发的引擎会话各自运行自己的 Agent 进程。
- **登录由 CLI 负责** —— 引擎从不创建账号，也不保存 Agent 的凭据。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
