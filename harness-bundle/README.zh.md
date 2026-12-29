---
description: "面向按会话选择 Harness 与模型的用户的会话 Harness profile 层：Harness 绑定，以及 Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code、MiniMax Code、ZCode、Claude Code 与 Codex 引擎。"
kind: "package-bundle"
---

# dsh-harness-bundle

[English](README.md) | 中文

## 概述

把本 bundle 安装到 profile 中，即可为每个新会话选择 Harness 与模型，并在整个会话中保持不变。它挂载 [`dsh-harness`](../harness/README.zh.md)（在每个会话的第一条消息之后锁定其模型）、七个 [ACP 引擎](../harness-engine-acp/README.zh.md) 行（Antigravity `agy acp`、Grok Build `grok agent stdio`、OpenCode `opencode acp`、Oh My Pi `omp --mode acp --approval-mode always-ask`、Kimi Code `kimi acp`、MiniMax Code `node .../@minimax-ai/code/cli.js acp`，以及经第三方 `acp-extension-zcode` 适配器接入的 ZCode）、一个 [Claude Code](../harness-engine-claude/README.zh.md) 行（`claude -p` stream-json）和一个 [Codex](../harness-engine-codex/README.zh.md) 行（`codex app-server --stdio`）。Standard 等 agent preset 保留原有工具；每个引擎的模型出现在模型选择器里，会话顶栏同步显示当前路由。每个引擎 CLI 保留自己的登录与设置。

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
| `harness-engine-grok-build` | `dsh-harness-engine-acp` | `grok agent stdio`；模型用 `-m`，推理强度通过运行时 ACP 选项 `reasoning_effort` 设置，登录方式为 `grok.com` |
| `harness-engine-opencode` | `dsh-harness-engine-acp` | `opencode acp`；仅通过 ACP 的 `model` 选项选模，用 `opencode auth login` 登录，恢复使用 `load` |
| `harness-engine-oh-my-pi` | `dsh-harness-engine-acp` | `omp --mode acp --approval-mode always-ask`；ACP `model`/`thinking`，42 个模型，默认 `cc-switch-aicode-with/gpt-6.2-sol`，thinking `off/auto/low/medium/high/xhigh/max` 默认 `high`；复用现有本地凭据，恢复使用 `load` |
| `harness-engine-minimax-code` | `dsh-harness-engine-acp` | `node D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js acp`（不是 `mcode.cmd`）；ACP `model`（`thinkingEffort` 仅内置模型有；CC Switch custom_provider 模型不广告该选项）；模型目录从 ACP `models.availableModels` 动态同步并监听 `~/.minimax/config.yaml`（只取 CC Switch `custom_provider:*`，静态 4 个为回退），默认优先 ACP `currentModelId`；恢复使用 `load` |
| `harness-engine-kimi-code` | `dsh-harness-engine-acp` | `kimi acp`；模型目录来自 `session/new` configOptions 实时快照（映射 `thinking` 选择器），监听 `config.toml` 变化重探，`unavailableModels` 隐藏重复的 `kimi` provider 行（1M 上下文、text/image、`low/high/max`、默认 `max`；CLI 思考开关残留的临时 `on` 会被过滤），用 `kimi login` 或 `kimi acp --login` 登录，恢复使用 `load` |
| `harness-engine-zcode` | `dsh-harness-engine-acp` | `node` 运行另行安装的第三方 Apache-2.0 `acp-extension-zcode` 0.91.0 适配器，驱动从 ZCode 4.0.0 桌面安装包抽出的独立 `zcode-cli`（`zcode.cjs` 0.18.0）；ACP `model`/`thought` 映射模型/推理强度，用 `zcode login` 登录，恢复使用 `load` |
| `harness-engine-claude-code` | `dsh-harness-engine-claude` | `claude -p` stream-json；模型与推理强度通过 `--model` 与 `--effort` 传入 |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `codex app-server --stdio`；模型写在线程上，推理强度写在 `turn/start` |
| `harness-engine-pi` | `dsh-harness-engine-pi` | `pi --mode rpc --offline`；从 Pi 的 agent 目录和配置的路由读取模型 |

CLI 引擎行从 `PATH` 启动 `agy`、`grok`、`claude`、`codex`、`pi`、`opencode`、`kimi` 与 `omp`；ZCode 则用 `node` 启动下文所述的第三方适配器，MiniMax Code 用 `node` 运行 `@minimax-ai/code` 的 `cli.js acp` 入口（不是 `mcode.cmd`）。以行 id 为键的 profile 补丁可以替换某行的配置，例如指定可执行文件的绝对路径、其他模型，或源码开发时指向已构建的 `lib/index.js`。在每个 CLI 的第一个会话之前先用该 CLI 登录，另有说明的除外：Oh My Pi 自动复用现有本地凭据（`authMethods` id `agent`），MiniMax Code 不广告 `authMethods`。Grok Build 在运行 `grok login` 前会返回 `auth_required`；OpenCode 需要先运行 `opencode auth login`，恢复会话使用其声明的 `load`。Kimi Code 的 ACP 初始化可用，但未运行 `kimi login` 或 `kimi acp --login` 时 `session/new` 会返回需要认证；恢复会话使用 `load`。该路由还设置 `wireStats: true`，从 CLI 的 `wire.jsonl` 日志读取逐步用量、耗时与上下文占用（Kimi ACP 不返回 `usage`），使底部 dock 的活动、Token 用量胶囊和上下文表正常显示。

OpenCode 权限：bundle 的 `routes.opencode.env.OPENCODE_CONFIG_CONTENT` 把 OpenCode 自身的 `permission` 策略中 `edit`、`write`、`bash`、`webfetch` 设为 `ask`，`read` 保持默认允许。把该值放在 route 的 env 里，作为 OpenCode 子进程的字面环境项注入，不依赖外部 shell 的同名值，也不影响其他引擎行。这些 ask 会让 OpenCode 发出 ACP `session/request_permission`；现有 ACP 处理器按会话权限预设应答：`workspace-write` 询问、`danger-full-access` 允许、兜底拒绝。这是 OpenCode 的工具权限策略，不是它的 build/plan mode。

ZCode 使用独立的第三方 ACP 适配器，不是 ZCode 官方 ACP：该行用 `node` 直接运行 `acp-extension-zcode` 0.91.0 的绝对路径 `dist/cli.js`（不是 `.cmd` 包装器），route env 中 `ZCODE_BIN` 指向独立的 `zcode-cli/glm/zcode.cjs`，`ZCODE_NODE` 指向 Node.js 22+，`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 指向 `zcode-cli/config/provider/zcode-builtin.json`。这些文件是从 ZCode 4.0.0 桌面安装包抽出的独立 headless CLI（`zcode.cjs` 0.18.0）及配套 config provider JSON，放在独立的 `zcode-cli` 目录（默认 `D:/01_DevTools/dsh-engine-clis/zcode-cli`）。安装 `npm install -g acp-extension-zcode`，再用 `zcode login` 登录（已有会话 credentials 时可自动复用）。无需安装 ZCode 桌面程序或 TUI；本行只使用抽出的 headless CLI。该行通过 `modelsFromAcpConfigOptions: true` 在启动选模后从 `configOptions.model` 读取实时目录，并用 `modelCatalogSelectionFile` 读取 cc-switch 写入的 `~/.zcode/v2/provider_config.json`（同一路径也由 `modelCatalogWatchFile` 监听）。引擎按 enabled `providerRules` 的 `modelOrder` 再 `personalModelIds`，只保留并排序精确匹配 `providerId\modelId` 的行，名称采用配置里的模型 ID（当前本机为 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4`，与 cc-switch 页面一致），因此不显示适配器额外提供的 Coding Plan（`account:bigmodel-individual-coding-plan`）或模板内置大写 `GLM-5.3`/`GLM-5.3-Flash`。cc-switch 增删、重排模型或切换 ZCode 供应商后，文件变化会在 300ms 去抖后自动重探并刷新 DSH 菜单；探针优先使用最新配置的首模型，旧首行被移除也能刷新。引擎逐个探测 cc-switch 配置模型，每一行都声明自己的实测推理强度（本机三个 GLM-5.3 变体均为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled），并随重探刷新；未探测模型不声明 effort，避免广告不接受的档位。静态回退为非 Coding Plan 的 `zcode-bigmodel\glm-5.3-flash`（名称 `glm-5.3-flash`，text/image，不声明 effort），并声明 `contextWindow: 1000000`；该默认行同时是实时目录的上下文策略，其他未知模型行继承此窗口（effort 不继承），因此本机四个 GLM 模型均以 1,000,000 token 窗口显示（智谱官方 GLM-5.3 系列标称 1M，本机 ZCode 内置规则与 `provider_config.json` 也分别对 `glm-5.3.*`、`glm-5.4` 声明 1M），不会回落宿主默认 200K。静态回退仅在首次探测成功前或配置文件缺失/无效时使用；显式清空 cc-switch 模型列表时保留上次有效目录（冷启动用该静态回退），不破坏 DSH 引擎 roster；损坏 JSON 的日志只记录错误码。登录前的 DSH 冒烟能到 initialize / session/new，但适配器因没有 provider registry snapshot 而拒绝选模；使用前先登录。登录后的 prompt 与权限行为尚未验证。

Oh My Pi（OMP 19.7.1）配置为 `command: omp`、`args: [--mode, acp, --approval-mode, always-ask]`、`configOptions: { model: model, effort: thinking }`、`resume: [load]`。42 个模型来自本地 OMP 目录，默认 `cc-switch-aicode-with/gpt-6.2-sol`，thinking 为 `off/auto/low/medium/high/xhigh/max`、默认 `high`，均声明 text/image 输入。always-ask 下写工具发出 ACP `session/request_permission`（allow_once/allow_always/reject_once），由 DSH 权限预设应答；探针中取消请求后 `stopReason=end_turn` 且文件未写入，纯读 `read-probe.txt` 不发权限请求，读工具直接允许。现有本地凭据经 `authMethods` id `agent` 自动使用；默认模型真实 ACP prompt 返回 `end_turn`。其他模型/thinking 组合与 `resume: [load]` 未逐一实测；`mode` 选项未映射。

MiniMax Code（0.8.9）以 `command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]` 启动（不使用 `mcode.cmd`），`configOptions: { model: model, effort: thinkingEffort }`、`resume: [load]`。模型目录在启动及 `~/.minimax/config.yaml` 变化后从 ACP `session/new` 的 `models.availableModels` 动态读取（`modelsFromAcp: true`）；出现 `custom_provider:*` 时只保留 CC Switch 自定义供应商模型，不混入 MiniMax 内置模型。静态 4 个 CC Switch 自定义模型为探测前/失败回退；默认优先用 ACP `currentModelId`，被过滤时按同名自定义模型回退（当前为 `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`）。CC Switch 自定义模型在 ACP 中不广告 `thinkingEffort`，不提供推理强度选项（目录刷新时旧 effort 会从会话选择中清除），均声明 text/image 输入。握手不广告 `authMethods`，默认模型真实 prompt 返回 `end_turn`。其他模型/thinking 组合、`resume: [load]` 与工具权限审批未逐一实测。`permissionMode`（`default/auto/bypassPermissions`）是 MiniMax 自己的 configOption，不由 DSH 权限预设控制：当前本机 config 设为 `default`（Ask），但工作区内写入仍自动完成、未发权限请求，需要上游开放控制或改用其它限制；`contextWindow` configOption 未映射；模型窗口取 ACP `_meta.minimax-code/model.contextLimit`；`mode` 选项也未映射。

会话标题、压缩、时间线与插件的辅助模型调用不会发给这些外部 CLI。它们优先使用引擎行的 `auxiliaryRoute: { provider, model }`；未配置时由 Harness 选用宿主当前的原生默认模型。因此无需在 bundle 中写入账号、提供方或模型 ID。

在新会话中，在第一条消息之前打开模型选择器，分别选择**引擎**、**模型**或**推理强度**。选择引擎会记录该引擎的默认模型；在引擎的模型列表里选一项会在引擎行上选中对应引擎。引擎面板展示当前引擎、模型与推理档位（已选择/未选择），可点「锁定当前选择」提前锁定；锁定后引擎列表每一项只读显示锁图标与「已锁定」。agent preset 仍为你选定的模式（例如 Standard）。第一条消息之后，会话同样保持该 Harness 与模型。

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
