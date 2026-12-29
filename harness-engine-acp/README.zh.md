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
| `modelsFromAcpConfigOptions` | `false` | 在启动期选模完成后，从 ACP `configOptions` 的模型选择器快照读取实时目录，适用于从不发布 `models.availableModels` 的适配器（如 ZCode）。名称取自广告选项。快照中只有当前选中的行直接携带实测的 effort 选项；配置了 `modelCatalogSelectionFile` 时，探针会逐个探测每个启用配置模型，把各自学到的 `efforts`/`defaultEffort` 合并到过滤目录的对应行（整个探测周期结束后才一次性发布完整目录，档位随模型而异，全部探测完成前不修正已保存的默认 effort）。其他尚未探测或未知行仅从匹配的 `routes.*.models` 行继承 `efforts`、`defaultEffort`、`contextWindow`，否则不声明 effort，避免 DSH 发出模型不接受的档位；其 `inputModalities` 依次取匹配的静态行、路由静态默认模型策略（`default` 行或首行）、否则 `['text']`。首次探测成功前与失败时仍使用 `routes.*.models` 回退；`unavailableModels` 仍会过滤结果 |
| `wireStats` | `false` | 从 Kimi CLI 的 `wire.jsonl` 日志（`<KIMI_CODE_HOME>/sessions/*/<ACP sessionId>/agents/main/wire.jsonl`，未设置 `KIMI_CODE_HOME` 时回退 `~/.kimi`）读取逐步用量与耗时，适用于 ACP `session/prompt` 不返回 `usage` 也不发送 `usage_update` 的 Kimi Code。首轮记录字节基线，后续轮次从该偏移继续读取；`session/prompt` 进行期间实时轮询（默认每 500ms，可用 `wirePollIntervalMs` 覆盖）：Kimi 的 `usage.record` 与尚未结束的 `step.begin` 配对，在下一次轮询即作为一条 `step` 事件发出（含该单次请求的 `usage` 与 `usage.record` 完成时间），即使工具或子代理仍在执行也不等待，随后到达的 `step.end` 只负责关闭步骤，不重复计费。`step.end` 缺少 usage 时由紧随其后的 `usage.record` 回填；两者都没有的步骤在轮次结束时按无用量计入。存在 Kimi 的 `token_counting.measured` / `token_counting.turn_recorded` / `token_counting.rebased` 行时以其 tokens 作为精确 `contextTokens`；否则以最近一次已落定请求的输入侧（未缓存输入 + 缓存读取 + 缓存写入）更新 `contextUsed`，优先级高于 `usage_update` 占用与 `lastPromptUsed`，使上下文环在轮次进行中即显示并更新、压缩后立即回落。`session/prompt` 返回后最长等待 2 秒排空延迟落盘的 `step.end`，最后发出一次带精确累计 `turnUsage`/`turnTotals` 与最后一次调用 `usage` 的 `usage` 事件。发送新提示前会读取上一轮结束后的追加行：Kimi 因后台任务通知自行开启的 turn 会先被等待（默认最长 30 分钟，可用 `wireBackgroundWaitMs`/`wireBackgroundPollMs` 覆盖），其已落定步骤带入下一轮，不会因新的 EOF 基线被跳过；与其并发冲突而被拒绝的 `another turn is already in progress` 会在 wire 空闲后最多重试两次。手动 `/compact` 同样包围 wire 读取并刷新 `contextUsed`。关闭时或某轮未采集到 wire 步骤时保持原有 ACP 用量上报路径。 |
| `cumulativePromptUsage` | `false` | 即使没有元数据标记，也把 `session/prompt` 的 `response.usage` 视为整轮计费累计（ZCode 与 MiniMax Code 使用）。无论此开关如何，带 `_meta.zcode.usage` 或 `_meta["minimax-code/turn"]` 的响应、Grok `_meta.usage.modelCalls > 1`（或顶层 `_meta.modelCalls > 1`）、以及输入侧总量超过已知上下文窗口的响应都一律按整轮聚合计费（只发 `turnUsage` + `turnTotals`，绝不写入 `assistant/message.usage` 或 `contextUsed`） |
| `modelCatalogSelectionFile` | 无 | 与 `modelsFromAcp` 或 `modelsFromAcpConfigOptions` 配合，读取 ZCode 的 `provider_config.json`：取 `enabled !== false` 且带 `providerId` 的 `config.providerConfigRules.providerRules`，按每条规则的 `config.modelOrder` 再 `config.personalModelIds` 去重保序作为模型白名单与顺序。实时目录仅保留 `providerId\modelId` 精确匹配的行并按该顺序输出，名称改为配置的模型 ID；未列入的 Coding Plan、模板内置或已删除模型不会广告，也会被目录校验拒绝。探针依次以每个启用配置模型为种子各探测一次：既优先尝试最新首个模型以取得完整目录，也学习每个模型各自的实测思考档位并合并回对应行（档位因模型而异，如 GLM-5.3 系列为 low/high/max 默认 max，GLM-5.4 为 disabled/enabled 默认 enabled）；全部配置模型探测完成前不修正 DSH 保存的默认 effort，档位变化会随重探刷新。文件缺失/无有效规则或配置模型均未被 ACP 广告时保留上次有效目录或静态回退；显式空模型列表保留上次有效目录（冷启动用静态回退），避免 DSH 路由失去默认模型；损坏/缺失文件仅记录错误码，不回显配置原文。未单独设置 `modelCatalogWatchFile` 时默认监听该文件；除 fs.watch 外每 1 秒比较配置原文作兜底，漏事件、原子替换或半写恢复都能自愈，原文未变不重探。切换目标模型后按该模型回显的 thought 档位校验 effort（不再用初始模型的词表误拒如 GLM-5.4 的 enabled/disabled），适配器确认不再提供档位时清除旧缓存与失效的已保存 effort；探测中途配置变化会丢弃旧周期暂存结果并立即重探，避免发布不完整目录；由选择文件驱动的周期即使开始时文件缺失/半写/无有效规则/为空也只暂存不发布，中途写成有效配置会重新探测。 |
| `modelCatalogWatchFile` | 无 | 监听该本地文件，变化后 300ms 去抖并重新探测 ACP 目录（`~` 展开用户目录）；目录变化会发出 `llm/models-updated`；父目录尚不存在或 watcher 出错时每秒重试挂载 |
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

Kimi Code 由 bundle 配置为 `command: kimi`、`args: [acp]`、`configOptions: { model: model, effort: thinking }`、`modelsFromAcpConfigOptions: true` 与 `resume: [load]`。Kimi Code 2.11+ 在 `session/new` 的 configOptions 里广告实时模型目录与 thinking 选择器（取值为 CLI `config.toml` 的 provider/model 键），bundle 监听 CLI 的 `config.toml`（`KIMI_CODE_HOME`，当前指向本机 `D:/01_DevTools/kimi-data/config.toml`）并在变化后重探，模型菜单跟随 CC Switch 的供应商/模型切换。静态回退为两行（`moonshot-cn/kimi-k3.2-flash` 默认 + `kimi/kimi-k3.2-flash`，1M 上下文、text/image 输入、low/high/max 档位），同时作为 live 行的策略来源；config.toml 另带的重复 `kimi` provider 条目（同一端点与 key，模型只广告 on/off 思考开关）经 `unavailableModels: ['kimi/kimi-k3.2-flash']` 隐藏，路由只保留 `moonshot-cn` 行及其思考档位 low/high/max（Kimi CLI 切模型瞬间会把开关残留值 `on` 混进选择器，适配器已剔除该临时 `on`）。根级 `-m` 预选已移除：旧路由传的是路由 id，CLI 从未认识这些别名，实际总是落回默认模型。`authenticate` 仍不声明——ACP 初始化可用，但未运行 `kimi login` 或 `kimi acp --login` 前，`session/new` 会要求认证。已实测：真实握手按行返回 kimi 行 thinking [off,on]、moonshot-cn 行 [low,high,max,on]，`session/set_config_option` 选定 moonshot-cn 后一轮在线 prompt 正常回复。路由开启 `wireStats: true`，从 CLI 的 `wire.jsonl` 补齐 ACP 不返回的逐步用量、速度与上下文占用统计，使底部 dock 的活动、Token 用量与上下文信息条目正常显示。Kimi 还可能在一个 ACP prompt 返回后为后台任务通知自行开启后续 wire turn；适配器会在下一条提示前等待这些 turn 落定，把其已落定步骤带入下一轮，并在 wire 空闲后重试一次并发拒绝。

Oh My Pi（OMP 19.7.1）由 bundle 配置为 `command: omp`、`args: [--mode, acp, --approval-mode, always-ask]`、`configOptions: { model: model, effort: thinking }`、`resume: [load]`。42 个模型来自本地 OMP 广告目录（默认 `cc-switch-aicode-with/gpt-6.2-sol`）；每个模型声明 text/image 输入，thinking 提供 `off/auto/low/medium/high/xhigh/max`，默认 effort 为 `high`。always-ask 下写工具发出 ACP `session/request_permission`（allow_once/allow_always/reject_once），由 DSH 权限预设应答；探针中取消请求后返回 `stopReason=end_turn` 且文件未写入，纯读 `read-probe.txt` 不发权限请求，读工具直接允许。现有本地凭据经 `authMethods` id `agent` 自动复用（无需额外登录步骤）。默认模型真实 ACP prompt 返回 `end_turn`；其他模型/thinking 组合与 `resume: [load]` 未逐一实测，广告的 `mode` 选项未映射。

MiniMax Code（0.8.9）由 bundle 配置为 `command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]`（直接运行 CLI JS 入口，不是 `mcode.cmd`）、`configOptions: { model: model, effort: thinkingEffort }`、`resume: [load]`。bundle 还设置 `modelsFromAcp: true` 与 `modelCatalogWatchFile: '~/.minimax/config.yaml'`：启动时及该文件变化后从 ACP `session/new` 重新读取 `models.availableModels`，出现 `custom_provider:*` 时只保留这些 CC Switch 自定义供应商模型；按 `_meta.minimax-code/model` 生成目录，默认优先 `currentModelId`，被过滤时用同名自定义模型；静态 4 个 CC Switch 自定义模型为探测前/失败回退。每个模型声明 text/image 输入。CC Switch 自定义模型在 ACP 中不广告 `thinkingEffort`（选中后该 configOption 消失），不提供推理强度选项；模型目录刷新时，失效的 effort 会从 DSH 会话选择中清除；已绑定的路由不变，下一轮按模型默认强度继续。握手不广告 `authMethods`；默认模型真实 prompt 返回 `end_turn`。其他模型/thinking 组合、`resume: [load]` 与工具权限审批未逐一实测。`permissionMode`（`default/auto/bypassPermissions`）是 MiniMax 自己的 configOption，不由 DSH 权限预设控制：当前本机 config 设为 `default`（Ask），但工作区内写入仍自动完成、未发权限请求，需要上游开放控制或改用其它限制。`contextWindow` configOption 未映射；模型窗口按 ACP `_meta.minimax-code/model.contextLimit` 声明；`mode` 选项也未映射。

ZCode 由 bundle 通过独立的第三方 Apache-2.0 适配器 `acp-extension-zcode` 0.91.0 接入：`command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/zcode-acp/node_modules/acp-extension-zcode/dist/cli.js']`（直接运行其绝对路径 `dist/cli.js`，不是 `.cmd` 包装器）、`configOptions: { model: model, effort: thought }`、`resume: [load]`。其 route env 将 `ZCODE_BIN` 设为独立的 `zcode-cli/glm/zcode.cjs`，`ZCODE_NODE` 设为 Node.js 22+，`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 设为 `zcode-cli/config/provider/zcode-builtin.json`。这些文件是从 ZCode 4.0.0 桌面安装包抽出的独立 headless CLI（`zcode.cjs` 0.18.0）及配套 config provider JSON，放在独立的 `zcode-cli` 目录（默认 `D:/01_DevTools/dsh-engine-clis/zcode-cli`），无需安装或运行 ZCode 桌面程序/TUI。bundle 还设置 `modelsFromAcpConfigOptions: true`、`modelCatalogSelectionFile: '~/.zcode/v2/provider_config.json'`，并由 `modelCatalogWatchFile` 监听同一文件。该适配器（0.91.0）从不发布 `models.availableModels`：`session/new` 初始只广告三个模型，启动选模后的 `configOptions.model` 才回显完整目录，其中混有 Coding Plan（`account:bigmodel-individual-coding-plan`）和模板内置的大写 `GLM-5.3`/`GLM-5.3-Flash`。引擎按 cc-switch 写入 `provider_config.json` 的 enabled `providerRules`（`config.modelOrder` 再 `config.personalModelIds`）过滤并重排实时目录，只保留精确匹配 `providerId\modelId` 的行，名称采用配置里的模型 ID（与 cc-switch 页面一致）。当前本机四个模型 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4` 与 cc-switch 完全一致，不显示 Coding Plan、模板内置项或已删除项。cc-switch 增删、重排模型或切换 ZCode 供应商后，文件变化会在 300ms 去抖后重新探测并发出 `llm/models-updated`；探针优先使用最新配置的首模型，即使它原先不在 `session/new` 的初始列表中，因此旧首行被移除也能刷新。引擎依次探测每个 cc-switch 配置模型，因此每一行都采用该模型自己的实测 `thought` 档位（本机实测三个 GLM-5.3 变体为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled）；适配器档位变化会在重探后刷新并修正过期的已保存默认 effort，未知或尚未探测的行不声明 effort，避免发送不接受的档位。静态回退改为非 Coding Plan 的 `zcode-bigmodel\glm-5.3-flash`（名称 `glm-5.3-flash`，text/image，不声明 effort，`contextWindow: 1000000`）。`acpModelsFromConfigOptions` 对实时目录的每一行先取精确匹配静态行的窗口，否则继承默认策略行的窗口（与输入模态相同）；默认策略缺失时仍不声明，effort 不参与这种继承。因此 ZCode 的 `configOptions.model` 中其他未配置窗口的行也能继承 bundle 默认行声明的 1M（本机四个 GLM 模型均为 1,000,000 tokens），不再回落 200K。静态回退仅在首次探测成功前或配置文件缺失/无效时使用；显式清空 cc-switch 模型列表时保留上次有效目录（冷启动用该静态回退），不破坏 DSH 引擎 roster；损坏 JSON 的日志只记录错误码，不回显可能含密钥的配置原文。安装 `npm install -g acp-extension-zcode`，再运行 `zcode login`；已有会话 credentials 时可自动复用。这不是 ZCode 官方 ACP。登录前的 DSH 冒烟能到 initialize / session/new，但适配器没有 provider registry snapshot，选模阶段失败；使用前先登录。登录后的 prompt 与权限尚未验证。

选模对 ACP 配置选项采用 fail-closed。创建、恢复或加载会话时，引擎要求已广告的 select `model` 选项包含精确目标族或变体。每次 `session/set_config_option` 返回的完整 `configOptions` 都必须包含目标选项且 `currentValue` 精确匹配；同时设置 model 与 effort 时，最终返回快照必须同时满足两者。除目标已存在于由 `modelsFromAcp` 或 `modelsFromAcpConfigOptions` 派生的实时目录外，模型选项缺失、模型值未广告、返回为空/缺少目标选项或回读值不一致，都会在任何 `session/prompt` 之前以 `HARNESS_ENGINE_START_FAILED` 失败并释放进程。effort 步骤则优雅降级：当 agent 在约束目标模型的快照中没有广告配置的 effort 选项——argv 传模型的 `session/new`，或选模后的回显（agy 对 `gemini-4-helium` 等固定 effort 模型会从回显移除 `thought_level`）——引擎记录 warning、跳过 effort 设置并继续启动；`modelReceipt.requested.reasoningEffort` 保留请求值，而 `accepted`/`completed` 不携带 effort 字段。已广告的 effort 选项未提供请求值时仍保持 fail closed。会话通过 `modelReceipt` 暴露 `accepted` 与 `completed` 阶段回执（可选 `onModelReceipt` 观察器）；`upstreamConfirmed` 保持 `false`，因为 ACP RPC 回显不能独立证明上游模型。旧式 `models.currentModelId` 不直接与族 ID 比较。

### 会话得到什么

ZCode 的 `usage_update.size` 可能沿用 CLI 启动时的 200K 占位值。若所选路由模型配置了非 200K 的窗口（或匹配的 `request/context` 记录有其他窗口），`placeholderContextWindow` 会滤掉该 200K，用量环和会话记录保留配置窗口直到 ZCode 上报其他有效容量。后续再收到 200K 时保留最近一次确认的容量，已用量仍按 `usage_update.used` 更新。`usage_update` 的 `size` 为 `0` 或缺失时仍用 `used` 刷新 `contextUsed`，并沿用上次确认的容量（或路由模型窗口）。未配置容量的模型和其他 ACP 引擎沿用上报值。

会话的第一个步骤启动 Agent，在不提供客户端文件或终端能力的情况下初始化 ACP，在会话目录中创建 ACP 会话，并应用模型与推理强度。每个步骤按顺序发送文本块与受支持的图片块。Agent 的消息 chunk 成为回答正文，思考 chunk 成为推理，工具调用实时记录为原生工具卡事件（`harness_external`；桥接的 `dsh.*` 工具保留原名）。上下文占用采用 Agent 上报的 `usage_update`（`used`）；没有该通知时采用最近一次单次模型调用的响应用量（未缓存输入 + 缓存读取 + 缓存写入，不含输出）。`response.usage` 中的多调用轮次累计——Grok `_meta.usage.modelCalls > 1`（或顶层 `_meta.modelCalls > 1`）、ZCode `_meta.zcode.usage`、MiniMax Code `_meta["minimax-code/turn"]`、`cumulativePromptUsage: true` 或输入侧 token 数超过已知上下文窗口——只用于计费（`turnUsage`/`turnTotals`），绝不作为单次 `usage` 或 `contextUsed` 发布；因此 `assistant/message.usage` 与宿主 token 计量器都不会再收到数百万 token 的轮次累计输入和。权限请求由 Harness 策略应答；`allow` 与 `reject` 选择 Agent 提供的一次性选项，没有匹配的单次选项时取消请求。

ZCode 的子代理派发显示在会话的原生「子智能体」分区：第三方适配器标记的 Agent/Task 派发卡（`_meta.lody.task` 的 `kind: "subagent"`，以及 `_meta.subagent` 结果元数据）由 `src/subagent-tracker.ts` 转成派发行及其只读子会话记录（派发提示与最终报告）。不标记派发的 ACP 代理与未标记的普通工具调用不产生任何行；ACP 流里也不存在子代理的流式正文、推理或逐工具卡。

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
| [`src/subagent-tracker.ts`](src/subagent-tracker.ts) | 从 Agent/Task 派发标记生成「子智能体」行与只读子会话记录 |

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
- **整轮累计用量不提供最近一次精确占位** —— 被识别或配置为整轮汇总的 `response.usage`（Grok 多步工具轮、ZCode、MiniMax Code 或超过已知窗口的输入和）只记录计费累计、绝不覆盖 `contextUsed`；用量环保留 `usage_update.used`（或 `wireStats` 实时上下文读数），没有这些读数时交由宿主估算下一请求的上下文占用，直到引擎给出新的单调用读数或 `usage_update`。模型窗口目录按各模型公布的最大上下文配置（Grok 2.0.21：Composer 2.5 为 200000，Auto 为 256000，Grok 4.7 的 `contextWindows` 同时公布 256000 与 500000，故目录记 500000）。Grok 4.7 默认从 256000 档启动；ACP 2.0.21 只暴露 `model`、`reasoning_effort` 与 `fast`，不暴露 `/context-window` 选择，因此目录值表示模型支持的最大窗口，不会强制 CLI 切换到 500000。CLI 发出 `usage_update` 时，Harness 优先采用其中的 `size` 作为当前会话的实际窗口计量（跳过占位值与非正数值）；在收到它之前才以目录值估算。
- **不显示计划与模式变化** —— 只有消息正文、思考与工具调用会进入会话。
- **每个会话一个进程** —— 并发的引擎会话各自运行自己的 Agent 进程。
- **登录由 CLI 负责** —— 引擎从不创建账号，也不保存 Agent 的凭据。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
