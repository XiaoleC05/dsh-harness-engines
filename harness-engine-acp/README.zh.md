---
description: "面向把 Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code、MiniMax Code、ZCode 等 ACP Agent CLI 作为会话 Harness 运行的用户和维护者的通用 ACP 引擎：每个会话保持一个持久的 Agent 对话。"
kind: "package-reference"
---

# dsh-harness-engine-acp

[English](README.md) | 中文

## 概述

每个作为会话 Harness 运行的 ACP Agent CLI 挂载本插件的一行，例如 Antigravity（`agy acp`）、Grok Build（`grok agent stdio`）、OpenCode（`opencode acp`）、Oh My Pi（`omp --mode acp --approval-mode always-ask`）、Kimi Code（`kimi acp`）、MiniMax Code（`node .../@minimax-ai/code/cli.js acp`），或经第三方 `acp-extension-zcode` 适配器接入的 ZCode。使用该行提供方路由的会话保持一个 Agent 进程和一个 ACP 会话。每个模型步骤都是一轮 `session/prompt`，因此 Agent 在消息之间保留自己的上下文，并在重启或空闲释放之后恢复已记录的会话。CLI 保留自己的登录与工具；该行选择命令、模型以及对权限请求的应答。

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

该行需要 [`dsh-harness`](../harness/README.zh.md) 提供的 `ctx.harness` 以及 `ctx.subprocess`。[`dsh-harness-bundle`](../harness-bundle/README.zh.md) 会插入 Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code、MiniMax Code 与 ZCode 的行及其 preset。profile 补丁可以替换某行的配置，指向另一个可执行文件，例如不在 `PATH` 上的 CLI：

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
| `modelCatalogFile` | `antigravity` 自动发现 | Antigravity 的 `config.json`，包含 `models.list` 与 `models.defaultModelId`。显式路径优先。否则读取 `~/.cc-switch/settings.json` 的 `agyConfigDir`：去除首尾空白、展开 `~`，若末尾是 `antigravity-cli`、`antigravity` 或 `config` 则剥离到共享根，只读取 `<root>/config/config.json`。覆盖目录缺失或为相对路径时不会回退到 `~/.gemini`；只有完全未设置覆盖时才使用 `~/.gemini/config/config.json`。不会扫描 `.cc-switch/agy/<provider>` 私有目录。只缓存派生模型元数据（绝不缓存凭据）；文件不可读或没有模型时回退到 `routes`；配置文件变化会刷新目录；若启动时 `~/.cc-switch` 目录存在，CC Switch `settings.json` 变化会重新解析根目录与 watcher，无需重载插件 |
| `modelsFromAcp` | `false` | 从 ACP `session/new` / `resume` / `load` 返回的 `models.availableModels` 读取实时模型目录；当 `_meta.minimax-code/model.providerId` 出现 `custom_provider:*` 时只保留这些 CC Switch 自定义供应商模型，否则保留全部。`routes.*.models` 仍是探测完成前与失败时的回退；`_meta.minimax-code/model` 的 `contextLimit`、`thinking.effortOptions`、`thinking.defaultEffort` 会覆盖对应元数据；`unavailableModels` 仍过滤结果；若宿主 `agentDefaultModel` 保存的默认模型被过滤掉，会改用同名自定义模型并保存 |
| `modelCatalogWatchFile` | 无 | 监听该本地文件，变化后 300ms 去抖并重新探测 ACP 目录（`~` 展开用户目录）；目录变化会发出 `llm/models-updated` |
| `unavailableModels` | `[gemini-4-argon]` | 从动态派生与静态回退目录中排除的模型 id。默认排除已弃用的 `gemini-4-argon`；传 `[]` 可恢复。每条路由至少保留一个模型。被排除的模型不会出现在 `listModels`、`resolveModelInfo`、默认选择与引擎目录中；目标为该模型的会话会在启动引擎进程前失败 |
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

对于 `antigravity`，目录读取器把 `models.list` 中的变体（例如 `gemini-4-hydrogen-low` 与 `gemini-4-hydrogen-high`）归并为带有序 `efforts` 的模型族，并根据 `models.list` 与 `models.defaultModelId` 推导每族的上下文窗口、输入模态、默认标记与默认推理强度。ACP 内置的 `gemini-pro-orchestrator` 会被过滤；列出 CC Switch 的四个模型族。文件缺失或不可读时，路由的 `models` 仍作为静态回退。`unavailableModels` 在派生与回退之后统一过滤；若排除的是配置默认模型，第一个剩余模型族会成为默认。引擎默认模型跟随派生目录，并在文件变化时重新计算。

`unavailableModels` 的默认值是 `[gemini-4-argon]`。省略该字段时引擎 Schema 会填入默认值，因此覆盖 `harness-engine-antigravity` 的 profile 行即使整体替换 bundle 的 `config` 对象，也仍然默认排除已弃用的 argon。传 `unavailableModels: []` 可恢复；bundle 显式声明同一默认，并在静态回退中保留四族。

OpenCode 由 bundle 配置为 `command: opencode`、`args: [acp]`、`resume: [load]`，并只用 `configOptions: { model: model }` 映射模型。它的 11 个模型采用 OpenCode 2.6.1 实际声明的 id；上下文窗口与推理强度故意省略（effort 选项只在选模后出现）。首次会话前运行 `opencode auth login`，凭据由 CLI 自己管理。由于该认证流程尚未实测，bundle 没有添加 ACP `authenticate` 方法。该 route 还设置 `env.OPENCODE_CONFIG_CONTENT`，写入 OpenCode 自身的 `permission` 策略 `{edit: ask, write: ask, bash: ask, webfetch: ask}`（read 仍允许）；route env 是子进程的字面环境项，会让 OpenCode 发出 `session/request_permission`，由本引擎按会话权限预设应答（`workspace-write` 询问、`danger-full-access` 允许、兜底拒绝）。这是工具权限策略，不是 OpenCode build/plan mode。

Kimi Code 由 bundle 配置为 `command: kimi`、`args: [acp]`、`modelArgs: { insertAt: 0, model: ['-m', '{model}'] }`、`resume: [load]`。它的 6 个模型来自本地 Kimi Code provider 列表（上下文窗口 1048576 或 262144，text/image 输入）；由于 ACP 选项映射与登录尚未实测，不声明 `configOptions`、`efforts` 或 `authenticate`。ACP 初始化成功，但未运行 `kimi login` 或 `kimi acp --login` 前，`session/new` 会要求认证。ACP 是否实际接受根级 `-m` 预选，需登录后验证。

Oh My Pi（OMP 19.7.1）由 bundle 配置为 `command: omp`、`args: [--mode, acp, --approval-mode, always-ask]`、`configOptions: { model: model, effort: thinking }`、`resume: [load]`。42 个模型来自本地 OMP 广告目录（默认 `cc-switch-aicode-with/gpt-6.2-sol`）；每个模型声明 text/image 输入，thinking 提供 `off/auto/low/medium/high/xhigh/max`，默认 effort 为 `high`。always-ask 下写工具发出 ACP `session/request_permission`（allow_once/allow_always/reject_once），由 DSH 权限预设应答；探针中取消请求后返回 `stopReason=end_turn` 且文件未写入，纯读 `read-probe.txt` 不发权限请求，读工具直接允许。现有本地凭据经 `authMethods` id `agent` 自动复用（无需额外登录步骤）。默认模型真实 ACP prompt 返回 `end_turn`；其他模型/thinking 组合与 `resume: [load]` 未逐一实测，广告的 `mode` 选项未映射。

MiniMax Code（0.8.9）由 bundle 配置为 `command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]`（直接运行 CLI JS 入口，不是 `mcode.cmd`）、`configOptions: { model: model, effort: thinkingEffort }`、`resume: [load]`。bundle 还设置 `modelsFromAcp: true` 与 `modelCatalogWatchFile: '~/.minimax/config.yaml'`：启动时及该文件变化后从 ACP `session/new` 重新读取 `models.availableModels`，出现 `custom_provider:*` 时只保留这些 CC Switch 自定义供应商模型；按 `_meta.minimax-code/model` 生成目录，默认优先 `currentModelId`，被过滤时用同名自定义模型；静态 4 个 CC Switch 自定义模型为探测前/失败回退。每个模型声明 text/image 输入。CC Switch 自定义模型在 ACP 中不广告 `thinkingEffort`（选中后该 configOption 消失），不提供推理强度选项；模型目录刷新时，失效的 effort 会从 DSH 会话选择中清除；已绑定的路由不变，下一轮按模型默认强度继续。握手不广告 `authMethods`；默认模型真实 prompt 返回 `end_turn`。其他模型/thinking 组合、`resume: [load]` 与工具权限审批未逐一实测。`permissionMode`（`default/auto/bypassPermissions`）是 MiniMax 自己的 configOption，不由 DSH 权限预设控制：当前本机 config 设为 `default`（Ask），但工作区内写入仍自动完成、未发权限请求，需要上游开放控制或改用其它限制。`contextWindow` configOption 未映射；模型窗口按 ACP `_meta.minimax-code/model.contextLimit` 声明；`mode` 选项也未映射。

ZCode 由 bundle 通过独立的第三方 Apache-2.0 适配器 `acp-extension-zcode` 0.91.0 接入：`command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/zcode-acp/node_modules/acp-extension-zcode/dist/cli.js']`（直接运行其绝对路径 `dist/cli.js`，不是 `.cmd` 包装器）、`configOptions: { model: model, effort: thought }`、`resume: [load]`。其 route env 将 `ZCODE_BIN` 设为独立的 `zcode-cli/glm/zcode.cjs`，`ZCODE_NODE` 设为 Node.js 22+，`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 设为 `zcode-cli/config/provider/zcode-builtin.json`。这些文件是从 ZCode 4.0.0 桌面安装包抽出的独立 headless CLI（`zcode.cjs` 0.18.0）及配套 config provider JSON，放在独立的 `zcode-cli` 目录（默认 `D:/01_DevTools/dsh-engine-clis/zcode-cli`），无需安装或运行 ZCode 桌面程序/TUI。当前仅实测到 `account:bigmodel-individual-coding-plan\GLM-5.3` 一个模型（GLM-5.3，efforts low/high/max，默认 max，text/image）。安装 `npm install -g acp-extension-zcode`，再运行 `zcode login`；已有会话 credentials 时可自动复用。这不是 ZCode 官方 ACP。登录前的 DSH 冒烟能到 initialize / session/new，但适配器没有 provider registry snapshot，选模阶段失败；使用前先登录。登录后的 prompt 与权限尚未验证。

选模对 ACP 配置选项采用 fail-closed。创建、恢复或加载会话时，引擎要求已广告的 select `model` 选项包含精确目标族或变体（若配置了独立 effort 选项且未命中模型变体，还要求已广告的 select effort 选项包含目标值）。每次 `session/set_config_option` 返回的完整 `configOptions` 都必须包含目标选项且 `currentValue` 精确匹配；同时设置 model 与 effort 时，最终返回快照必须同时满足两者。选项缺失、值未广告、返回为空/缺少目标选项或回读值不一致，都会在任何 `session/prompt` 之前以 `HARNESS_ENGINE_START_FAILED` 失败并释放进程。会话通过 `modelReceipt` 暴露 `accepted` 与 `completed` 阶段回执（可选 `onModelReceipt` 观察器）；`upstreamConfirmed` 保持 `false`，因为 ACP RPC 回显不能独立证明上游模型。旧式 `models.currentModelId` 不直接与族 ID 比较。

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
| [`src/model-catalog.ts`](src/model-catalog.ts) | 只读 Antigravity 模型目录读取器，以及 CC Switch/agy 配置发现 |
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
- [Harness bundle](../harness-bundle/README.zh.md)——随附的 Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code、MiniMax Code 与 ZCode 行。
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
