---
description: "面向需要并行运行多种 Harness 与模型组合的用户和维护者的会话级 Harness 绑定：每个会话保持启动时的引擎与模型，外部 Agent 引擎负责回答所属会话的模型步骤。"
kind: "package-reference"
---

# dsh-harness

[English](README.md) | 中文

## 概述

每个会话在第一次模型调用或手动确认时锁定引擎与模型。提供方决定使用哪个引擎，Agent preset 独立决定会话模式。外部引擎在 `ctx.harness` 上注册，并为每个会话保持一个持久对话。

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

在 Host 上与 Agent 循环、Session 投影注册表和 LLM 服务一起挂载该服务。[`dsh-harness-bundle`](../harness-bundle/README.zh.md) 会把它与 ACP、Claude Code 和 Codex 引擎一起挂载。

```yaml
- id: harness
  name: 'dsh-harness'
  config:
    nativeDefault: { provider: deepseek-official, model: deepseek-chat }
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `nativeDefault` | 无 | 引擎按钮切回 DeepSeek Harness 时的默认模型；在未配置显式 `auxiliaryRoute` 的引擎上，它是已保存原生偏好之后的首个辅助候选。省略时，菜单与辅助调用选择目录中不属于任何引擎的原生模型 |
| `mcp` | `{ enabled: true }` | 提供给引擎会话的工具端点。`tools` 替换默认名单；`enabled: false` 时不提供端点 |
| `capabilities` | `{ catalogFile: <DSH_HOME>/storages/dsh-skills-console/catalog.json }` | Skills 控制台能力快照。存在时按引擎过滤技能与 DSH 桥接 MCP 工具，向引擎适配器传入解析后的 `capabilities`，并用统一技能段替换未过滤的 DSH 技能目录。文件缺失或无效时保持旧行为 |
| `sessionDefaults` | 无 | 新会话默认值：`selection`（provider、model、可选 reasoningEffort）与 `collaboration`。由控制台保存，仅新建的空白根会话应用一次；已有的、复用的、恢复的与已绑定会话均不修改 |

### 技能与 MCP 策略

Skills 控制台写出不含密钥的 `catalog.json` 快照。文件存在时，桥接层按引擎隐藏并拒绝关闭的 DSH MCP 工具（`mcp__<server>__*`），没有任何 DSH 技能启用时隐藏 `skill`；外部引擎的 instructions 得到按策略过滤的统一技能段，不再收到宿主未过滤的技能目录。适配器读取 `request.capabilities`：Claude Code 用 `--disable-slash-commands --strict-mcp-config` 隔离原生技能和 MCP，只透传启用的原生 server；Codex 设置 `-c skills.include_instructions=false` 并禁用被关闭的原生 MCP；Pi 追加显式 `--skill <path>` 和选中的 MCP 注册。ACP 原生发现保持原样，控制台把这些项标为只读。目录文件缺失时回退旧行为。

### 选择 Harness 与模型

新会话的模式仍由 preset 选择器决定。本包的客户端插件在 composer 模型菜单的选项区加入引擎行，并在会话标题旁显示「引擎 · 模型 · 推理强度」。该行列出 DeepSeek Harness 以及 Antigravity、Grok Build、OpenCode、Kimi Code、ZCode、Claude Code、Codex 等已注册引擎。选择引擎时，若该引擎列出了当前模型则保持该模型，否则记录该引擎的默认模型。随后 composer 模型列表和 /model 菜单只显示该引擎的提供方分组；DeepSeek Harness 显示不属于任何引擎的分组。每个列出的模型只提供它声明的推理强度。模式保持为会话的 preset。引擎行标出「已选择」或「未选择」；打开后的引擎面板展示当前引擎、模型与推理档位，并提供「锁定当前选择」。锁定前可继续切换；锁定后引擎列表的每一项保持可见且只读，尾部显示锁图标和「已锁定」。

引擎行、引擎面板与会话顶栏的当前选择与宿主原生模型按钮读取同一个模型目录 `current`（含锁定状态），空白会话不会回退到本插件自行缓存、可能过期的 `catalog.default`；`settings/document-updated` 到达时也会刷新引擎名册缓存。

### 引擎中心

**引擎中心**通过公开的 `plugins.tab` 插槽（`id: engines`、`order: 10`）贡献为 DSH 插件页的标签。它用插槽 owner 的 `openPage` / `closePage` 绘制自己的详情页；插件页负责原生标签栏和详情面包屑，本插件不使用宿主内部 UI 组件。标签列出 DeepSeek Harness、Claude Code、Codex、Pi、Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code CLI、MiniMax Code 与 ZCode。所有条目的初始状态都是**未检测**；打开介绍页不会启动 CLI、联网、发送模型请求或消耗额度，也不会在挂载时自动运行诊断。

介绍页展示引擎介绍、核心特点、适用场景、能力、限制与彼此独立的操作区。**浏览**可用。**安装 CLI** 只展开静态的官方命令或说明，不会执行安装，也不会调用宿主插件安装来冒充 CLI 安装。**检测环境**通过注入的 `actions.request('check')` 复用现有 Harness `check` 诊断，且只在显式点击后调用并传入 `AbortSignal`；结果按诊断名称匹配引擎，显示返回的 `installed`、`auth`、`network`、`models` 四项、检测时间，并处理加载、取消、错误和缺少返回行的情况。它只检查 CLI 安装、登录、网络可达性与模型配置，不发送 prompt，不改变设置或绑定，也不把“已配置模型”写成实测成功。**配置引擎**会先关闭插件详情页，再通过注入的公开 `layout.selectPanel('harness-engines')` 导航打开现有 Harness 引擎/模型控制台；配置由该控制台负责，本标签页不写 profile、不触发检测、不发模型请求。**实测模型**仅在已注册引擎可用：必须从宿主公开会话列表显式选择会话（未选时按钮禁用并解释），可另选目标引擎/模型（默认当前引擎），点击后只发送固定短句。页面调用注入的 `actions.request('probe-receipt', { sessionId, provider, model }, signal)`；旧 `probe` 操作仍返回字符串，供原控制台使用。回执分别报告 `accepted`（会话/CLI 已接受探针输入）、`completed`（收到完成的非空回复）与 `upstreamConfirmed`（没有独立上游证据时保持 false）；成功回执会写明“请求成功，模型身份未独立验证”，不把前两阶段当成上游确认。打开页面或选择会话不会自动实测；进行中不能重复提交，可取消，超时/错误/取消会保留上一次完成回执。探针不写配置或绑定，也不发送固定模型探针之外的请求；仅介绍引擎的实测模型按钮保持禁用并说明尚未接入。DeepSeek Harness 与十个已注册外部引擎（Claude Code、Codex、Pi、Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code、MiniMax Code、ZCode）对应当前 bundle 已有的运行行；没有 catalog-only 条目。宿主没有注入面板导航回调时，配置引擎也保持禁用并单独说明原因。

环境检测只复用现有宿主 `check` 诊断；模型实测使用独立的 `probe-receipt` 操作、固定探针短句、显式会话选择和显式点击，两者都不写设置或绑定。配置导航使用宿主公开 layout 面板 API，本标签页不写 profile。bundle 的 Kimi Code 行按本地配置预列 6 个模型并用根级 `-m` 预选，当前默认是 K2.8 Preview；ACP `session/new` 需要先通过 `kimi login` 或 `kimi acp --login` 登录，账号订阅须有 Kimi Code 权限；当前不映射 `configOptions` 或 efforts。bundle 的 Oh My Pi 行（OMP 19.7.1）使用 `command: omp`、`args: [--mode, acp, --approval-mode, always-ask]`、`configOptions` `model`/`thinking`、`resume: [load]`；42 个模型默认 `cc-switch-aicode-with/gpt-6.2-sol`，thinking 为 `off/auto/low/medium/high/xhigh/max`，默认 `high`。always-ask 下写工具发出 ACP `session/request_permission`，由 DSH 权限预设应答；探针中取消请求后返回 `end_turn` 且文件未写入，纯读 `read-probe.txt` 不发权限请求，读工具直接允许。现有本地凭据经 `authMethods` id `agent` 自动使用，默认模型真实 ACP prompt 返回 `end_turn`；其他模型/thinking 组合与 `resume: [load]` 尚未验证。bundle 的 MiniMax Code 行（0.8.9）用 `node` 启动 `@minimax-ai/code` 的 `cli.js acp` 入口（不是 `mcode.cmd`）；bundle 开启 `modelsFromAcp: true` 并监听 `~/.minimax/config.yaml`：启动及文件变化后从 ACP `models.availableModels` 动态同步模型目录；出现 `custom_provider:*` 时只保留 CC Switch 自定义供应商模型，不混入 MiniMax 内置模型，静态 4 个 CC Switch 模型为回退；默认优先 ACP `currentModelId`，被过滤时按同名自定义模型回退（当前为 `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`）。CC Switch 自定义模型在 ACP 中不广告 `thinkingEffort`，不提供推理强度选项（目录刷新时旧 effort 会从会话选择中清除）。握手不广告 `authMethods`，默认模型真实 prompt 返回 `end_turn`；`resume: [load]`、其他模型/thinking 组合与工具权限审批尚未验证。MiniMax 的 `permissionMode`（`default/auto/bypassPermissions`）是它自己的 configOption，不由 DSH 权限预设控制：当前本机 config 设为 `default`（Ask），但工作区内写入仍自动完成、未发权限请求，需要上游开放控制或改用其它限制；`contextWindow` configOption 未映射；模型窗口按 ACP `_meta.minimax-code/model.contextLimit` 声明。两行都未映射 `mode`。bundle 的 ZCode 行用 Node 运行独立的第三方 Apache-2.0 `acp-extension-zcode` 0.91.0 适配器，驱动从 ZCode 4.0.0 桌面安装包抽出的独立 `zcode-cli`（`zcode.cjs` 0.18.0），无需安装或运行桌面程序/TUI；它映射 `model` 与 `thought` 配置项（GLM-5.3，effort low/high/max），登录用 `zcode login`。它不是 ZCode 官方 ACP，登录后的 prompt 与权限行为尚未验证。

### 新会话默认配置

侧栏「引擎」→「引擎与模型」顶部的「新会话默认配置」将默认引擎、模型、推理档位和协作模式保存到 `harness.config.sessionDefaults`。只有新建的空白根会话会应用一次这些默认值：先校验默认模型可用，再设置协作模式并把模型选择记录为会话的初始选择。若默认模型不可用，则两种默认都不应用并记录警告。保存默认配置只影响之后新建的会话，不会同步现有存活或已持久化的空白会话，已有、复用、恢复与已绑定会话均保持不变。默认值不会绑定会话：绑定仍发生在首轮模型步骤或显式点击「锁定当前选择」时，因此带默认值的空白会话仍可修改，完整的作用域内模型目录保持可选。带历史的会话、fork 与子代理不套用默认值。

模型菜单里的「协作模式」行使用 `@deepseek-ai/dsh-client-ui-primitives/client` 的原生 `Switch`（与宿主 TeamModePane 同款 row、Switch、整行点击与 hover 样式），调用 `remote.agentTeams.setEnabled` 直接切换当前会话的智能体团队协作。宿主原生的「智能体团队协作」入口由本插件隐藏。`agentTeam` 或 `modelSelectionLock` 投影缺失（含加载中）时开关禁用并等待；`modelSelectionLock` 未加载时绝不显示为未锁定。会话锁定、保存中或宿主 owner lock 时 Switch 禁用；原因由共享 Tooltip 提供。失败通过宿主 reportFailure 报告。在 DSH 0.4 中，该行还会通过宿主 `configForms` 服务（`get('agent-team').set('defaultEnabled', enabled)`）把选择保存为 `agent-team.defaultEnabled`，与宿主原生菜单一致，使新建根会话沿用该选择并在重启后仍生效。若宿主未提供 `configForms` 或其 `agent-team` 表单，开关仍只切换当前会话且不报告默认值保存失败；若保存默认值返回 false 或 Promise 拒绝（拒绝会记录 warning），当前会话切换保持生效，并通过同一 reportFailure 路径报告本地化的 `team.defaultFailed` 提示；`setEnabled` 请求失败则报告该错误且不写默认值。本行不写插件自己的 `harness.config.sessionDefaults`；「新会话默认配置」卡片与宿主 `agent-team.defaultEnabled` 是两套独立默认值。

外部引擎绑定的会话仍会读取进程状态用于上下文读数与活动列表；该状态不再写入输入框下方的 dock。读取失败期间上下文占用读数沿用最近有效值，成功读到无进程时回退到宿主读数。

### 绑定与锁定

每个会话的第一个模型步骤，或用户通过引擎面板的「锁定当前选择」显式确认，都会追加同一条 `plugin:harness/bound` 记录，包含引擎、preset、提供方、模型和显式推理强度；宿主提供可读的 Agent Teams 状态时，还会记录可选的 `collaboration` 快照。快照出现前写入的旧记录仍有效；它们保留旧守卫行为，但无法校验后续协作漂移。显式锁定通过 `/harness-settings` 的 `lock` 操作提交，要求请求路由与 `agent.model.current()` 一致且可用；重复锁定同一路由保持幂等。preset 注册表本身已在首轮之后拒绝更换 preset。本服务增加模型锁定：

- provider、model 或推理强度与绑定不同的模型步骤会在 `step/start` 之前以 `HARNESS_MODEL_LOCKED` 失败；Agent 循环把已领取的输入退回 inbox，因此消息保留下来，可在绑定的模型下重试。
- Host 直接调用 `agent.model.select` 时由插件守卫拒绝不同的选择并抛出 `HARNESS_MODEL_LOCKED`。DSH 0.4 已移除 `api-session/model-selecting` 事件并改走这一直接调用；监听仅为旧版 Host 保留，旧版派发该事件时仍会拒绝。原生 Web 模型菜单仍可打开，但不会记录不同的路由。
- 绑定后协作模式也锁定：`agentTeams.setEnabled` 对与 `collaboration` 快照不同（旧记录则与当前实际状态不同）的目标以 `HARNESS_CONFIG_LOCKED` 拒绝，不追加新的 `team/mode`。绑定后每个被接纳的 pre-step 都会比较实际协作状态与快照；发现漂移时在任何模型请求运行前以 `HARNESS_CONFIG_LOCKED` 失败，读不到状态也 fail-closed。这能捕获绕过受守卫服务的直接 `team/mode` 写入。
- `modelSelectionLock` 投影携带已绑定的选择；本插件的引擎行、引擎面板与协作按钮读取该投影并禁用修改。DSH 0.4 不再声明该 key，插件改为在自身的投影表中声明并由 `bindingProjection` 发布。该投影为 undefined 时这些控件显示等待状态且不允许操作；只有明确加载出的 `null` 选择才表示未锁定。模型菜单与 /model 在锁定时仍显示完整的作用域内目录，把绑定路由标为当前选择，同时拒绝切换。DSH 0.4.0-rc.1 的原生 Web 菜单同样不读取本插件的该投影，因此不要通过改写 `app.asar` 禁用原生菜单：宿主升级会覆盖补丁，且不同版本通常不兼容。要把宿主原生选择器也完全锁定，需要宿主公开 per-session model-lock provider。

未配置新会话默认模型时，请在首轮之前于输入框旁的模型菜单选择本会话的模型。侧栏「引擎」打开独立的全局控制台，可查看全部会话的活跃任务、引擎健康与最近调用，并保存全局引擎默认模型、空闲释放时间和外部模型设置到当前 profile；它不会改动任何当前会话。「诊断与运维」必须先显式选择目标会话。恢复会话时会从日志中还原绑定，编辑默认值不会改变已有绑定。控制台显示本机 CC Switch 供应商，可打开桌面应用切换。

CC Switch 供应商条目除向后兼容的 `engine`、`name`、`current` 外，还携带稳定的 `id` 与 `appType`。当前项按映射应用分别判定：`codex`、`claude`、`agy`、`grokbuild` 分别对应引擎 id `codex`、`claude-code`、`antigravity`、`grok-build`；另有 `opencode`、`omp`、`kimi`、`mcode` 映射。只有 `opencode` 有设置指针（`settings.currentProviderOpencode`）；`omp`、`kimi`、`mcode` 没有设置指针，只能依靠唯一的 `is_current = 1` 行。带指针的映射中有效 provider id 优先，否则只在 `is_current = 1` 唯一时成为当前。设置指向不存在的 id、存在多个 `is_current` 行或选择为空时，不会标记任何当前项，也不会猜测第一行。这些 CC Switch 映射本身不新增假模型；OpenCode、Oh My Pi 与 MiniMax Code 的运行行分别由 bundle 的 `harness-engine-opencode`、`harness-engine-oh-my-pi` 与 `harness-engine-minimax-code` 提供。`settings_config`、`meta` 与凭据不会跨出边界；`switchEnvironment` 仍只支持 Codex 与 Claude，并按唯一供应商名称匹配。

对话输入框右下角会在数据可用时显示上下文用量和上限（不超过有效窗口），悬停数字可查看剩余量，宿主提供明细时可点击占用环展开。外部引擎进程状态读取失败期间沿用最近有效占用，避免读数突然消失。

输入框下方的性能与用量栏对绑定外部引擎的会话同样生效。宿主原生的一步包住整个引擎轮次，Harness 因此另写 `plugin:harness/step` 记录适配器上报的每个内部模型请求（起止、首 token 与 usage），并用 `harnessStats` 投影汇总轮次、步骤、模型耗时、tok/s、token 总量与缓存命中；客户端只在该会话读取 `sessionStats`/`tokenUsage` 时改用这份视图，工具耗时继续取宿主，组件与对话框仍是 DSH 原生 StatsPills。每完成一次内部模型请求，读数即更新。升级前已落盘的旧轮次没有逐请求明细，新统计从升级后的模型请求开始累计。

会话顶栏的「子代理」显示活跃数和列表总数，点开可查看名称和状态。启动中、运行中和等待中的代理计入活跃数。列表包含宿主已加载的本会话子代理，以及 Codex 或 Claude Code 当前进程上报的活跃代理和最近 8 个已结束的代理。进程释放后会清除该进程的记录。

顶栏的后台进程计入常驻引擎和本会话的活跃任务。子进程按引擎上报的命令执行事件统计，未上报的命令不可见。

### 引擎

引擎插件在其生命周期内调用 `ctx.harness.registerEngine(engine)`，提供身份、preset、提供方路由、默认模型、权限策略、空闲超时，以及打开或恢复单个会话对话的 `open(request)` 操作。服务把这些路由注册到 `ctx.llm`，并回答已绑定会话的每个模型步骤：

- 每个会话一个对话：在第一个步骤打开，并一直复用，直到会话的 Agent 离开、空闲超时释放它或其进程结束。之后的步骤用 `request.resume` 重新打开已记录的对话。
- 同一会话中的轮次依次执行。每轮按消息顺序接收上次送达后的用户文本、文件句柄和受支持的图片。运行时快照与通知留在宿主中。
- 引擎的正文与推理以原生块流入助手消息。引擎自己执行的工具实时记录为 `tool/call` 与 `tool/result`，由 DSH 原生工具卡渲染，状态为「工具调用」而不是回答文本或推理行；它们不进入模型工具列表，因此宿主不会重复执行。经回环 MCP 桥执行的 `dsh.*` 工具保留原名和原生卡片，不重复记录。
- 上下文占用取最近一次模型请求的输入侧（未缓存输入 + 缓存读取 + 缓存写入），不含尚未进入下一次请求的输出；单轮累计计费另计。若引擎只给出多调用轮次的累计值，该值只记入计费，不冒充最近一次占用，由宿主按会话估算补位。容量优先取引擎上报的有效窗口，否则取路由配置；当配置窗口比过期上报窗口更宽且实测占用超过上报值时，采用配置窗口。超过有效窗口的占用不再写入进程状态，客户端上下文表也会把引擎读数与宿主估算限制在窗口内，不再显示 3.2M / 1M 一类超限值。仅带整轮计费而不带单次 usage 的 usage 事件会保留同轮已落定的最近一次单次占用。
- 引擎路由从不重试失败的请求，因为重试会重新发送引擎可能已经执行过的输入。
- 辅助请求（如会话标题、压缩、时间线或插件的 `pro-prompt`）与没有存活会话的一次性模型调用不启动引擎对话。显式 `auxiliaryRoute` 优先；否则依次使用 `enginePreferences` 中 `deepseek-harness` 的已保存原生 `preferred` 模型、`nativeDefault`、宿主 `agentDefaultModel` 当前默认模型、目录中第一个不属于外部引擎的原生模型，并核对候选的提供方与模型仍在目录中。请求保留系统提示、消息、采样参数、工具、取消信号、`sessionId` 与 `purpose`，只移除外部引擎的 `reasoningEffort`。没有任何可用原生路由时以 `HARNESS_AUXILIARY_UNAVAILABLE` 失败。显式辅助路由不得指向自己或经其他引擎成环。
- 已绑定会话的外部引擎轮次开始前，路由读取 Host 可选的只读回答模式服务（`ctx.get('answerMode').effectiveMode(agent)`）。服务报告 `chat` 或 `plan`，或状态缺失/不可读时，该步骤以 `HARNESS_ANSWER_MODE_RESTRICTED` 失败关闭：不启动新进程、不运行已缓存对话，并丢弃该会话已有的对话，后续轮次无法复用旧权限。没有该服务时保持原行为；`agent` 与 `debug` 保持现有权限预设与引擎行为。
- 权限请求先检查回答模式服务：受限或状态不可读时，所有外部权限请求直接拒绝，不查询权限预设也不询问 `ctx.approval`。这同样覆盖引擎轮次已在运行时切换回答模式的情况。否则使用为会话当前权限预设配置的模式：`allow`、`reject` 或 `ask`；`ask` 通过 `ctx.approval` 询问用户，没有组合应答方时拒绝。

### 引擎会话里的插件工具

打开引擎对话的会话还会收到一个回环 MCP 端点，它按该会话提供宿主的工具注册表。桥接在 `127.0.0.1` 的随机端口监听，在 `/mcp` 上以无状态 streamable HTTP 应答，只接受自己的 bearer token（放在 `Authorization` 头或 `token` 查询参数里），因此一个引擎无法访问另一个会话的工具。

引擎启动时，宿主按当前会话的可见工具生成参数说明。`mcp.tools` 可以进一步限制开放哪些工具。每次调用仍由宿主检查权限并记录结果。工具重名导致列表读取失败时，桥接层会逐个核验允许列表或上次可见的名称。

同一会话的 `run_code` 调用依次执行，`cua_run_code` 有独立的队列。普通工具与其他会话仍可并行。排队期间失去权限、工具被替换或连接关闭时，待执行的调用会被拒绝。引擎不会自动重放已执行的程序。

### 失败与恢复

每轮内，同一工具调用的首次明确结果决定工具卡与活动列表的状态。如果本轮正常结束但工具没有单独报告结果，卡片会说明缺失情况。工具报错、非零退出码和中断仍会显示为失败。

每个失败都携带 [`src/error.ts`](src/error.ts) 中 `HARNESS_ERROR_CODES` 的一个代码，该文件逐条说明各个条件。启动与登录失败以 `HARNESS_ENGINE_START_FAILED` 或 `HARNESS_ENGINE_AUTH_REQUIRED` 结束该轮；无法恢复已记录对话的引擎以 `HARNESS_ENGINE_SESSION_LOST` 结束该轮，而不会悄悄开启新对话；回答模式为 Chat/Plan 或状态不可读时，外部引擎以 `HARNESS_ANSWER_MODE_RESTRICTED` 拒绝新一轮且不启动或复用旧对话。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `HarnessService`：引擎注册表、绑定守卫、模型选择拒绝、引擎名册 |
| [`src/client/index.ts`](src/client/index.ts) | 客户端插件：引擎行与面板、外部协作按钮、全局引擎控制台和会话标题 |
| [`src/client/processes.ts`](src/client/processes.ts) | 外部进程观测：保留最近有效快照、有限退避重试并驱动上下文读数与活动列表 |
| [`src/engine.ts`](src/engine.ts) | 引擎路由适配器、按会话的对话池、轮次输入、chunk 组装、权限桥接 |
| [`src/records.ts`](src/records.ts) | 插件记录以及 `modelSelectionLock` 与 `harnessEngineSessions` 投影 |
| [`src/error.ts`](src/error.ts) | 失败代码 |
| [`src/mcp.ts`](src/mcp.ts) | 把本会话的工具提供给其引擎的回环 MCP 端点 |
| [`src/types.ts`](src/types.ts) | 引擎注册与记录类型 |

### 记录与投影

`plugin:harness/bound` 只记录一次绑定；fork 随复制的前缀继承它。`plugin:harness/engine-session` 记录引擎打开的每个对话，`plugin:harness/delivered` 记录对话接收的最后一条消息，因此失败轮次之后的步骤只发送引擎从未收到的输入。`modelSelectionLock` 发布给客户端，但不进入会话摘要；`harnessEngineSessions` 只留在 Host 上，并标记记录在 fork 继承前缀中的对话。

### 守卫与对齐

守卫是 Host 级的 `agent/pre-step` 监听器，它最外层运行并检查最终决定；不发送请求的步骤不检查。客户端插件读取 `harnessEngines` 投影，渲染引擎行和会话标题，并记录所选引擎的默认模型。会话 preset 仍是模式。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [ACP 引擎](../harness-engine-acp/README.zh.md)——基于 ACP 的 Antigravity、Grok Build、OpenCode、Kimi Code 与 ZCode 对话。
- [Claude Code 引擎](../harness-engine-claude/README.zh.md)——持久的 `claude -p` stream-json 对话。
- [Codex 引擎](../harness-engine-codex/README.zh.md)——持久的 `codex app-server` 线程。
- [Harness bundle](../harness-bundle/README.zh.md)——包含引擎与 preset 的 profile 层。
- [Agent preset 注册表](../../preset/agent-preset-registry/README.zh.md)——preset 及其首轮锁定。
- [Session Controller](../../api/session-controller/README.zh.md)——`session.selectModel` 及其拒绝事件。
- [用户审批](../../interaction/user-approval/README.zh.md)——`ask` 权限路径。
- [Harness 绑定 Agent Note](../../../.agents/notes/implemented/architecture/2026-12-09-per-session-harness-binding.zh.md)——为何由引擎回答模型路由。

-----

<a id="model-experience"></a>
## 模型体验

### 原生会话的绑定

#### 模型看到的内容

没有新内容：绑定与锁定不添加模型可见的文本，被拒绝的步骤不发送请求。

#### Token 影响

绑定不发送模型请求，因此不增加 token。

#### KV Cache 影响

锁定使每个会话只使用一个模型，因此不会因切换模型而丢弃提供方已缓存的前缀，也不会追加模型切换通知。

### 引擎轮次输入

#### 模型看到的内容

引擎模型按顺序原样收到会话新用户消息的文本，以及文件句柄和受支持的图片。打开对话时，Harness 还会发送会话渲染后的系统提示——原生循环组装的各段内容，外加一段说明：宿主提供端点时写明已挂载的插件工具，否则写明本引擎无法访问的工具。接受系统提示的引擎将其追加在自身提示之后；不接受系统提示的引擎在首轮之前收到这段文本。Chat/Plan 不会打开外部引擎对话，因此这些模式不靠软提示约束外部引擎；只有 Agent/Debug（或没有提供回答模式服务的旧组合）会走该提示路径。工具 schema 与运行时上下文仍由引擎对话自己持有；已挂载的工具改由端点提供。

#### Token 影响

渲染后的提示按对话计费一次，而不是每轮一次。引擎仍为自己的系统提示与工具定义付费。

#### KV Cache 影响

引擎对话跨轮次持续存在，因此每一轮都延续引擎自己的上下文，并可复用引擎的缓存。释放空闲对话会重启引擎进程，引擎随后恢复已保存的对话；其提供方缓存是否保留取决于引擎。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **引擎会话的 fork 无法继续** —— fork 继承了源会话的引擎对话，会在其第一个步骤以 `HARNESS_ENGINE_FORK_UNSUPPORTED` 失败。
- **图片需要模型声明** —— 在 `inputModalities` 中列出 `image` 的模型会在轮次中收到会话的图片；其余模型收到替代文本。其他内容以 `HARNESS_ENGINE_UNSUPPORTED_CONTENT` 失败。
- **名单之外的插件工具仍留给宿主** —— 文件、shell、子代理、目标与展示类工具只在原生步骤中运行，引擎使用自己的对应工具。`mcp.tools` 可扩展或替换挂载的名字。
- **引擎运行中的输入需要等待** —— 引导消息会在当前轮结束后作为下一轮发给引擎。
- **外部工具卡片不还原完整参数** —— 引擎自有的工具调用以原生卡片显示状态和标题（`harness_external`），`dsh.*` 桥接工具保留自己的结构化卡片；各引擎未上报的参数与输出不会补写。工具卡锚定在记录时的事件位置，与原生 step 内逐个工具调用完全相同的交错排版需宿主提供分段投影。
- **Harness 压缩不作用于引擎会话** —— 引擎自己管理上下文；引擎 preset 不挂载压缩。
- **在空白引擎会话中选择的模型会成为全局默认** —— `session.selectModel` 会保存它；对齐会把之后新建的会话切换到匹配的 Harness 或 `nativeDefault`。
- **宿主最外层模型选择器不感知本锁定** —— 它的 `conversation.input.model` owner `locked` 只来自宿主会话存活/移除状态，`/model` 也没有锁输入；插件插槽无法禁用宿主模型/档位行。选择请求虽会被服务端拒绝，但要让 UI 也完全禁用，需要宿主提供由 composer 选择器与 `/model` 共同消费的公开 per-session model-lock provider/observable。
- **对话属于单个进程** —— 对话池属于一个 Host 进程；跨重启时由引擎自己的存储保存对话。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- **结构化的引擎工具卡片** —— 基于持久工具记录的客户端渲染器。

</details>
