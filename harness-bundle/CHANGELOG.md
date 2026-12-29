# 变更日志

发布入口：`dsh-harness-bundle`。六个发布包共享版本 `0.5.1`；版本标题需与 `package.json` 和 tag 精确一致。

## 0.5.1 — 2026-12-29

- **完全剥离 Workbench，发布改为单个自包含压缩包**：组合包 `dsh-harness-bundle` 在 manifest 中以精确版本声明五个成员依赖并写入 `bundleDependencies`，发布包内嵌全部成员文件，单文件即可通过 `dsh plugin add -w` 安装；客户端侧栏移除 Workbench 检测联动，始终自行注册。
- **补丁发布 0.5.1**：六个发布包统一提升到 0.5.1，包含 Kimi Code 实时用量/上下文与后台通知回合处理、顶层多调用聚合识别，以及外部引擎上下文读数限制在有效窗口内的修复；`engines-v0.5.1` 的自包含 Release 资产由 `scripts/release-pack.mjs` 生成。

- **Kimi 长工具期间提前显示用量并承接后台通知回合，外部上下文读数不再越过窗口**：Kimi Code 的 `wireStats` 现在配对真实 `wire.jsonl` 的 `usage.record`，在 `step.end` 因长工具或子智能体尚未落盘时即发出该单次请求的 `step` 与上下文读数，之后到达的 `step.end` 只关闭步骤而不重复计费；无 `token_counting` 行时以最近一次落定请求的输入侧回退，并支持 `usage.record` 在 `step.end` 前后两种顺序与缺失 usage 的回填。Kimi 在 ACP prompt 返回后因后台任务通知自行开启的 turn 会先被等待，其步骤带入下一轮；与之并发的 `another turn is already in progress` 在 wire 空闲后自动重试。外部引擎的上下文占用在 `processStatus`/客户端上下文表统一限制在有效窗口内，配置窗口大于过期上报窗口时采用配置窗口；`_meta.usage.modelCalls > 1` 顶层多调用用量也始终按整轮计费，仅含计费的 usage 事件不再清空 Pi 等引擎同轮已上报的单次占用。验证：ACP 135 passed / 4 skipped，harness 360 passed，真实 `kimi acp` 两轮在线探针通过；详见提交与 issue #96/#97。

- **修复 Kimi Code 底部用量/上下文实时缺失与外部引擎上下文超上限误显（3.2M/1M）**：ZCode 与 MiniMax Code 路由新增 `cumulativePromptUsage: true`，配合 `harness-engine-acp` 对这两家及超窗口 `response.usage` 的整轮累计识别，只把累计值记入计费桶（`turnUsage`/`turnTotals`），不再写入单次 `usage`、`assistant/message.usage` 或 `contextUsed`（真实上下文占用改用其 `usage_update.used`，同时过滤 ZCode 200K 占位 `size` 对窗口的覆盖，避免上下文窗口在 1M 与 200K 间跳动），消除底部上下文弹层 `~3.2M / 1M` 及宿主 tokenMeter 因累计用量误触发压缩的问题。Kimi Code 的 `wireStats` 升级为轮次内实时轮询（不再等整轮结束），每个内部请求 `step.end` 落定即上报一次 `step`（含单次用量与耗时），并用 `wire.jsonl` 的 `token_counting.measured`/`turn_recorded`/`rebased` 驱动 `contextUsed`，底部活动胶囊、Token 用量胶囊与上下文环在长轮次进行中即显示并持续刷新，手动 `/compact` 后也立即更新压缩后占用。验证与测试计数见 #94/#95 提交说明。

- **Kimi Code 思考档位剔除残留 on 后补齐默认档**：实测 Kimi Code 2.11.1 在初始模型为开关型（`kimi/kimi-k3.2-flash`，thinking `currentValue="on"`）时，`session/set_config_option` 切到 `moonshot-cn/kimi-k3.2-flash` 的回显由上游 `buildThinkingOption` 把残留 `currentLevel="on"` 追加进 `support_efforts`，形成 `[low, high, max, on]`（该模型 `always_thinking=true`，官方具体档位为 `low/high/max`）。目录解析沿用 #90 的 `effortValues` 过滤非纯开关选择器里的 `on`，静态回退两行补充 `defaultEffort: max`（对应 `config.toml` 的 `default_effort = "max"`），使回显 `currentValue="on"` 被剔除后默认档稳定回退到 `max` 而非 `undefined`；中英 README 表格同步去掉 `low/high/max/on` 写法。

- **Kimi Code 底部统计信息补齐**：Kimi Code ACP 的 `session/prompt` 只回 `stopReason` 不带 `usage`、也不发 `usage_update` 或逐步事件，导致中间栏底部 dock 的活动胶囊、Token 用量胶囊与上下文占用环都不显示。`harness-engine-acp` 新增可选 `wireStats`（按轮次基线增量读取 `<KIMI_CODE_HOME>/sessions/*/<sessionId>/agents/main/wire.jsonl` 的 `step.begin`/`step.end`，排空延迟落盘尾部行后上报 `step` 与累计 `turnUsage`/`turnTotals` 并回填 `contextUsed`），kimi-code 路由开启 `wireStats: true`；模型思考档位中混进的临时布尔 `on` 也已剔除。验证：`harness-engine-acp` 122 passed / 4 skipped，`harness-bundle` 12 passed，`npm run build` 与发布打包测试通过。
- **Kimi Code 过滤重复 provider 行**：Kimi CLI 的 `config.toml` 同时写有 `kimi` 与 `moonshot-cn` 两条 provider（同一端点与同一把 key），对应两条同名 `kimi-k3.2-flash` 且能力声明不同——实测 `kimi` 行 thinking 仅 off/on、`moonshot-cn` 行广告 low/high/max/on（"on" 为 CLI 合并广告的思考开关），CLI 还会把 `default_model` 翻到 kimi 行，DSH 菜单因此出现「on/off 与四档」两条重复行。kimi-code 路由新增 `unavailableModels: ['kimi/kimi-k3.2-flash']`（引擎既有机制，动态与静态目录同时过滤、默认行自动迁移到剩余行），菜单只保留带档位调节的 moonshot-cn 行。bundle 断言与根/bundle/ACP README 中英同步。验证：bundle+ACP 套件与全量套件通过（数字见 PR）；真实探针按行确认 thinking 选项后落过滤。
- **Kimi Code 模型目录改为实时读取**：bundle 的 kimi-code 路由从「根级 `-m` 预选 + 静态 6 模型」切换为 `configOptions` 映射 `model` 与 `thinking` + `modelsFromAcpConfigOptions`：实测 Kimi Code 2.11.1 已在 `session/new` configOptions 广告实时目录（CLI `config.toml` 的 provider/model 键与 low/high/max 思考档位），bundle 同时监听 `KIMI_CODE_HOME` 的 `config.toml`（本机 `D:/01_DevTools/kimi-data/config.toml`）变化自动重探，模型菜单跟随 CC Switch 的供应商/模型切换。静态回退更新为 `moonshot-cn/kimi-k3.2-flash`（默认）与 `kimi/kimi-k3.2-flash`（1M 上下文、text/image、low/high/max），旧的 K2.8/K2.7/K3 系列（K3 已于 2026-12-18 退役）不再出现；根级 `-m` 预选移除（旧路由传路由 id，CLI 无此别名，实际总是落回默认模型，预选从未生效）。`harness-engine-acp/tests/model-catalog.spec.ts` 新增 Kimi 形状 configOptions 用例；bundle 补丁断言同步；根 README、bundle 与 ACP README 中英同步。验证：bundle+ACP 套件 127 passed / 4 skipped，全量套件 exit 0；`kimi acp` 真实握手广告两行 kimi-k3.2-flash 与 thinking low/high/max，`set_config_option model=moonshot-cn/kimi-k3.2-flash` 成功，一轮在线 prompt 回复 `正常`（stopReason end_turn）。
- **ACP effort 选项缺失时跳过而不是启动失败**：真实 agy 对 `gemini-4-helium` 等固定 effort 模型，在 `session/set_config_option` 选定模型后的回显 `configOptions` 里会移除 `thought_level`（该模型没有思考档位维度），`harness-engine-acp` 旧逻辑将其判为 `option "thought_level" was not advertised` 并以 `HARNESS_ENGINE_START_FAILED` 拒绝启动，导致 Antigravity 默认模型每次会话都失败。现在选定模型后的回显缺少配置的 effort 选项时记录 warning、跳过 effort 设置并继续启动；`modelReceipt.requested.reasoningEffort` 保留请求值，`accepted`/`completed` 回执改为不携带 effort 字段。argv 传模型时 `session/new` 缺少 effort 选项同样跳过；effort 选项存在但未提供请求值（`does not offer`）仍保持 fail closed。ACP README 中英两份同步该契约；`harness-engine-acp.spec.ts` 将「effort 选项缺失」拆为启动成功用例与直接 `openAcpConversation` 的回执断言，新增 argv 路径用例。验证：ACP 套件 114 passed / 4 skipped，只读 tsc 0 error。

## 0.5.0 — 2026-12-28

- **稳定版发布**：六个发布包统一从 `0.5.0-alpha.2` 提升为稳定版 `0.5.0`（去掉 alpha 预发布后缀），包含 DSH 0.4.0-rc.1 兼容、发布打包修复及下方全部累积修复；`engines-v0.5.0` 的六个 Release 资产由 `scripts/release-pack.mjs` 从该提交重新生成（宿主包仍为 `^0.4.0-rc.1` / `^4.2.0` / `^3.20.0`，仓库成员为精确 `0.5.0`）。
- **ACP 子代理派发跟踪与只读子 transcript**：`harness-engine-acp` 新增 `AcpSubagents`，仅识别携带 `_meta.lody.task`（`kind:'subagent'`，Agent/Task）或 `_meta.subagent` 标记的工具调用，将其投影为「子智能体」派发行并提供只读子 transcript；对话关闭时 `settle()` 收尾，向宿主暴露 `subagents` 快照与 `observeSubagentSessions` 订阅。新增 `subagent-tracker.spec.ts` 11 例；ACP/Claude/Codex/Pi README 同步说明（其余引擎无行为变更）。
- **ACP 旁白折叠进 reasoning**：`harness-engine-acp` 的 `narrativeEvent` 将 `commentary` 段改以 `kind:'reasoning'` 发出，仅仍在最终回答中保持 `kind:'text'` + `phase:'answer'`；相邻 thought 与 commentary 由宿主按类型合并为连贯 reasoning 块。`narrative.ts`、`harness/src/types.ts` 同步注释，`specs/parity-v2-contract.md` 记录 v2.1 决策 1A；更新 ACP narrative 测试与 `narrative-segments.spec.ts`。
- **移除外部引擎后台任务行**：客户端不再注册 `harness-process` 活动行及其图标、悬停/展开详情与 stop 回调，只保留原生样式的 `harness-agents` 子智能体活动；删除 `processDescription` 与后台任务 children 文案，运行时投影不再为外部引擎展示「后台任务」。`scripts/verify-client.mjs` 同步断言无 `harness-process`、改用 `harness-agents` 且无子代理时快照为空；`processes.client.spec.ts` 相应改写；根 README 同步侧栏活动说明（「后台任务」留给宿主原生面板）。
- **外部工具卡片与记录去引擎身份**：`dsh-harness` 的 `native-tools`/`engine-stream`/`subagent-sessions` 不再把 `engine`/`engineName` 写入 `harness_external` 调用参数与子会话 transcript 记录，只保留 action/kind/tool/input/description 等工具事实；客户端 `ExternalToolCard`、`external-tool-model` 与 `tool-locales` 移除引擎徽标、字段与 `tool.engine.*` 文案。同步更新 harness、ACP、Claude 与客户端组件测试断言。
- **MCP SDK 声明、schema 加固与程序串行化**：`harness/src/mcp.ts` 按当前会话可见工具生成 SDK 绑定，经 `captureTools()` 供系统提示词声明由 `run_code`/`cua_run_code` 调用的绑定；系统提示词移除 `tools:ptc-only` 段并改用精确 MCP 工具名与参数说明（Windows 追加 PowerShell/Get-Content -Encoding utf8/rg 提示）。MCP 输入 schema 经 zod 规范化，坏 schema 单独降级隔离，工具枚举因重名失败时按允许列表或上次可见名称逐个核验；`run_code` 与 `cua_run_code` 各有按会话队列（普通工具与其他会话仍并行），排队期间权限变化、工具被替换或连接关闭会拒绝待执行调用，不自动重放。两 README 的 MCP 段改为程序声明/`mcp.tools` 收窄与队列语义。验证：harness 套件 0 failed，详见 PR。
- **工具结果缺失与首终结状态**：`dsh-harness` 的引擎工具记录新增 `unreported` 终态；本轮正常完成（非取消）仍缺最终报告时，工具结果以说明性文本收尾（`本轮已结束，引擎未报告该工具的最终结果。`），带 error 或非零 exitCode 的缺失报告判为失败并给出退出码；`engine-stream` 仅对正常完成且未取消的轮次使用 `unreported`，中断仍为 `failed`；`engine` 路由用跨步骤的 `settledTools` 集合保留每个 callId 的首次终结结果并忽略迟到/矛盾事件，回合结束时以 `unfinishedToolFailed` 决定未关闭卡片状态。新增回归：缺失最终通知与失败命令的区分、跨步骤首终结结果。两 README 同步失败恢复语义。

## 0.5.0-alpha.2 — 2026-12-28

- **DSH 0.4.0-rc.1 兼容升级与发布版本推进**：六个发布包统一声明 `engines.dsh: ^0.4.0-rc.1`（原 `^0.3.0-rc.3`），根 README 兼容声明同步；六包版本统一从 `0.5.0-alpha.1` 推进到 `0.5.0-alpha.2`（原 `engines-v0.5.0-alpha.1` tag/Release 已被旧兼容版占用，本次发布包含下方 DSH 0.4.0-rc.1 适配）。已逐项核对 DSH 0.4.0-rc.1 升级指南与宿主源码，行为适配见本节的其余条目。
- **发布资产依赖修复与可复现打包**：新增 `scripts/release-pack.mjs`，从已提交源码确定性生成六个 Release tgz。修正旧打包把所有 `workspace:` 依赖解析为仓库版本的问题：仓库成员 `dsh-harness`/`dsh-harness-engine-*` 使用 `0.5.0-alpha.2`；宿主包 `@deepseek-ai/dsh-*`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery` 分别使用 `^0.4.0-rc.1`、`^4.2.0`、`^3.20.0`，且 `dependencies` 中 workspace 宿主包迁入 `peerDependencies`；bundle 成员依赖保持相对 `file:dsh-harness-release/<name>-0.5.0-alpha.2.tgz`。脚本内置 manifest/归档布局自检并拒绝未知 workspace 依赖；新增映射与确定性测试。`engines-v0.5.0-alpha.2` 的六个资产已用新脚本重新生成并替换，详见 Release notes。
- **`dsh-harness` 宿主类型与锁定守卫**：在插件自己的 `SessionProjectionMap` 声明中补回 `modelSelectionLock: SelectionLock | null`（DSH 0.4 宿主不再声明该 key），`bindingProjection` 继续注册并向客户端发布锁定视图；在 `@deepseek-ai/cordis` 的 `Events` 本地声明旧宿主事件 `api-session/model-selecting` 的拒绝监听（0.4 已移除该事件，改由 `agent.model.select` 守卫拒绝不同选择）。新增 2 条回归测试：插件自有投影在未锁定/已锁定时分别发布 `null` 与 `{ selection }`；不派发旧事件时 `agent.model.select` 在绑定前可切换、绑定后抛「已锁定」且当前选择不变，旧事件兼容拒绝保留。harness 套件 349 passed / 3 failed（3 个失败为 main 既有 WIP 测试期望，与本次无关），只读 tsc 0 error；详见 PR。
- **客户端 Cordis 关联服务 key 迁移为冒号**：`harness/src/client/index.ts` 的 `inject` 与 `scripts/verify-client.mjs` 的 mock 服务提供改为 `remote:session`、`remote:models`、`remote:subagents`、`remote:agentTeams`（DSH 0.4 关联子服务新约定；`'remote'` 父服务与 `ctx.remote.*` 属性访问不变，兼容旧宿主）。同步重建 `harness/lib/client.js`。验证：0.4.0-rc.1 的 cordis/client-store/picker 下 `verify-client.mjs` 通过、只读 tsc 0 error、全量测试无新增失败；详见 PR。
- **协作模式行保存宿主新会话默认值**：插件在模型菜单替换宿主原生条目的「协作模式」行对齐 DSH 0.4：`remote.agentTeams.setEnabled` 成功切换当前会话后，通过宿主 `configForms` 服务对 `agent-team` 表单调用 `set('defaultEnabled', enabled)`，把选择保存为新根会话默认值（重启后仍生效）。`setEnabled` 失败仍返回原错误且不写默认值；`configForms`/表单缺失时保持旧行为；默认值保存返回 false 或拒绝时记录 warning 并返回本地化 `team.defaultFailed` 提示（当前会话切换保持生效）。`scripts/verify-client.mjs` 增加集成断言，覆盖 true/false 写入、表单缺失兼容、false/拒绝告警与 `setEnabled` 失败不写默认值；两个 README 说明该行为及与插件 `harness.config.sessionDefaults` 的关系。验证：在 0.4.0-rc.1 的 cordis/client-store/picker 下 `verify-client.mjs` 退出码 0，只读 tsc 0 error，全量测试 605 passed / 3 failed（3 个为 main 既有 WIP 期望失败）；详见 PR。

## 0.5.0-alpha.1 — 2026-12-26

- **原生多步过程架构（v2）**：`dsh-harness` 新增内部 `engine-stream` 与 `subagent-sessions` 桥接层。适配器证明内部模型请求边界后，宿主按真实请求写入原生 `step/start → assistant/message → step/end`，工具卡与 result 归属实际步骤，最终答复独立交付；不再把一个外部回合的思考、旁白和工具预先拼成单一文本回复。中间正文/推理在所属步骤内按协议顺序保留，折叠外观由 DSH 原生过程步骤呈现；`phase` 用于分段，不新增持久化块类型。取消时保留宿主已落盘前缀与适配器在 abort 前生成的尾段：已完成的工具后旁白、运行中工具旁旁白都不会因新步骤未被拉取而丢失；内容以 `interrupted:true` 在同一 turn/step、`step/end`/`turn/end` 之前持久化，宿主已写前缀时可能为宿主前缀加补写后缀两条 interrupted 消息，文本各出现一次。空闲/路由关闭先有界等待适配器 close 并保留监听，后台子会话会合拢日志，不再永久留下开放 turn。
- **真实只读子代理会话**：Codex 嵌套线程与 Claude 顶层 Agent/Task 的 prompt、思考、正文、工具卡/结果和终态写入确定性子会话 UUID 对应的真实原生 Session；父会话只保存引用/粗粒度状态，过程面板对已知真实子会话提供原生跳转，不能映射为原生会话的引擎保留真实展开而不伪造入口。Codex 隐藏命令、查询、MCP 名、路径和输出，只向父状态暴露「执行命令」「搜索网页」等固定粗类别；Claude 子正文与参数只走子频道。结束的 completed flight 可在同一 child Session 中开启新原生 turn（Codex resume/followup、Claude 同 task_id 恢复），保留一个 descriptor/catalog 项，过滤旧 flight 迟到事件；永久 closed/failed/stopped 子线程不复活。
- **`harness-engine-codex`**：按协议明确的 `commentary` / `final_answer` 分段；可见 commentary 现在是原生过程步骤中的正文，不再采用 alpha.1 将 commentary 映射为折叠 reasoning 的做法。嵌套子线程并行隔离、状态/token 元数据与父私有日志隔离；真实 child 日志覆盖工具命令原文，但父摘要已脱敏。已知限制：app-server 0.180 不提供逐请求边界通知，连续仅工具请求可能合并到同一 DSH step，不能证明时不猜拆；无新 prompt 的同子线程续跑可能沿用上一文本段；未连接真实 Codex 服务做在线验证。
- **`harness-engine-claude`**：协议 thinking 保持推理，正文按真实 stop/tool 边界分为过程旁白或最终答复；新增默认 `--forward-subagent-text` 与 `initialize.forwardSubagentText:true`（旧 CLI 不支持时启动失败）。连续仅工具请求通过强边界各成原生 step；修复完成通知抢跑、同 `task_id` 恢复丢新 prompt/旧 flight 污染、最终正文重复写入、后台子代理关闭未收尾。已知限制：只消费带 `parent_tool_use_id` 的完整转发消息，早到子文本尚未缓冲，嵌套子代理的内层未建立独立子会话；任意已转发子文本会抑制启动/通知中的异构最终报告，真实 2.1.351 是否总同时转发最终正文未付费验证。
- **`harness-engine-acp`**：新增按协议顺序的叙述状态机，思考不伪造成正文，旁白在工具/新消息边界切段，取消、宽限超时、错误与进程退出前释放已生成前缀；取消后迟到分片不重复落盘。最终回答与部分过程正文仍缓冲到边界或结算，不是逐 token 实时流。ACP 通用协议没有结构化子代理会话频道，不伪造子代理跳转。另纳入 ZCode 初始 200K 占位 `usage_update.size` 不覆盖已选模型配置容量的用量修正（中英文 README 同步）。`harness-engine-pi` 保持 0.4.0-alpha.2 的健壮性修复，无新增子会话通道。
- **验证与边界**：`npm run build` 全六包通过；全套测试 39 files passed / 6 skipped，603 passed / 7 skipped（610，约 69s）；分包 harness 347、ACP 99 passed/4 skipped、Claude 56 passed/1 skipped、Codex 67 passed/1 skipped。两轮独立只读验收结论均为 PASS_WITH_MINOR（原 blockers 关闭，剩余为下述披露限制）。构建/自动测试使用本地宿主工作区 rc.2；已对生产桌面 rc.5 宿主源码静态核对取消结算顺序，但未在 rc.5 运行时重跑，也未做真实付费 Codex/Claude/ACP 会话与桌面 GUI 全流程验收。真实用户 steer 与引擎最终步几乎同时到达的竞态未新增真实 rig 回归；子会话句柄保留至引擎卸载。
- **安装候选运行时补验（2026-12-26）**：隔离 headless 宿主加载桌面 profile 安装的六包，真实 ZCode 内置路由 `zcode-bigmodel\glm-5.4` 在线返回 `PONG`；另一回合实际投影 `harness_external` 的 `echo ALPHA` 工具卡/完成结果、原生推理与中间旁白，随后独立原生 step 2 交付最终 `BETA`，最终文本不含中间过程。之后在恢复未插桩模块的同一安装候选启用 `harness.mcp.enabled:true` 并保留默认全量工具暴露：最小请求返回 `PONG`，真实主机 `read` 经 MCP 读取探针文件并以原生工具卡结果驱动独立最终步 `MCP_READ_OK_7f3a`（退出 0、10.8s）；初版报告记载的两次启用启动失败经复测更正为外部 ZCode backend 间歇启动问题，根因未定。真实 Codex app-server（`gpt-6.1-sol`）与真实 Claude Code（`claude-fable-5-2`）另各完成单步 `PONG`，并各完成启用 MCP 的真实多步工具回合：工具卡实际结果均为 `echo ALPHA` 的输出，中间旁白留在 step 1，最终答复独立 step 2（Codex 实际 `BETA.`、17.5s；Claude `BETA`、15.5s），exit 均 0。真实 Pi 启动尝试由候选映射为原生 `HARNESS_ENGINE_AUTH_REQUIRED`（exit 1、约 3.1s，无回复，不记在线通过）。完整证据、临时 peer 代理边界、fresh profile 模型覆盖及仍缺的桌面 GUI、Pi 在线、真实嵌套子代理/取消验收见 `specs/parity-v2-runtime-verification.md`。

## 0.4.0-alpha.2 — 2026-12-26

- `harness-engine-pi` 健壮性与原生工具详情对齐：工具事件携带 `toolKind`；失败工具不再展示未应用的 diff；`prompt` 返回 `disposition: "handled"` 时正确结束而不等待不会到来的 `agent_settled`。`parentToolCallId` 嵌套工具调用仍是普通工具卡而非子代理。Pi 协议无子会话事件流，不伪造子代理跳转。回归：Pi 包 22 passed / 1 skipped（opt-in live）；本版为小型补丁版本，不包含仍在开发的 v2 过程/子代理架构。

## 0.4.0-alpha.1 — 2026-12-26

- 修复 Grok Build 菜单中 Grok 4.7 的上下文只显示 256K 的问题。本机 Grok Build 2.0.21 的真实 ACP `models.availableModels` 元数据区分启动档位与最大支持档位：Composer 2.5 的 `totalContextTokens` 为 200000，`default`（Grok Build Auto）为 256000 且未公布其他档位；Grok 4.7 的 `totalContextTokens` 为 256000、`contextWindows` 为 `[256000, 500000]`。现在 `harness-bundle` 的静态模型目录为 Grok 4.7 声明 `contextWindow: 500000`，并同步 bundle 窗口回归与 ACP 可选真实 Grok 冒烟的目录输入；Auto 256000 与 Composer 2.5 200000 保持不变。ACP 2.0.21 只暴露 `model`、`reasoning_effort`、`fast`，不提供 `/context-window` 设置，目录值表示最大支持窗口；运行时若 CLI 上报 `usage_update.size`，ACP 适配器仍以该实际活动窗口计量，不被静态上限覆盖。未改 Grok 用户配置、认证或凭据。bundle 套件 12 passed；ACP 普通套件 68 passed / 4 skipped（72），全套 382 passed / 7 skipped（389）；`git diff --check` 通过。中英文 ACP README 同步说明。
- 修复 ZCode 的 GLM 模型上下文窗口缺失而回落 200K：`harness-bundle` 的 ZCode 默认回退行 `zcode-bigmodel\glm-5.3-flash` 声明 `contextWindow: 1000000`，`dsh-harness-engine-acp` 将默认策略行的 `contextWindow` 继承给 `configOptions` 实时目录中的其他未知行（与输入模态策略一致；effort 仍只按各模型实测/静态声明）。本机配置的四个模型 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4` 均按 1,000,000 token 窗口进入 DSH 菜单；静态回退仍只有 `glm-5.3-flash`，不会混入 Coding Plan/模板模型，也不改动用户配置。新增 bundle 窗口断言、ACP 策略继承单元测试和真实适配器四行 1M 断言；ACP 普通套件 68 passed / 4 skipped（72），真实 ACP 套件 70 passed / 2 skipped（72），bundle 12 passed，全套 382 passed / 7 skipped（389）。中英文 README 同步。
- 修复外部 Codex 会话的中间思考/进度过程只能作为正文固定展开：适配器按 `item/started` 的 `phase: commentary` 与 `itemId` 将流式中间增量归入原生 `reasoning` 块，由 DSH 显示为可折叠的「思考」行；最终答复仍为正文，完成事件不重复追加。新增对应 mock 回归；Codex 套件 31 passed / 1 skipped（32），全套 381 passed / 7 skipped（388）。中英文 README 同步。
- ZCode 模型目录与 cc-switch 实时同步：`harness-engine-zcode` 开启 `modelsFromAcpConfigOptions: true`，并设置 `modelCatalogSelectionFile: '~/.zcode/v2/provider_config.json'`（同时由 `modelCatalogWatchFile` 监听）。只显示 cc-switch enabled `providerRules` 中按 `modelOrder`/`personalModelIds` 列出的供应商模型，按 cc-switch 顺序并以模型 ID 命名；当前本机为 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4`，不显示 Coding Plan 或模板内置大写 `GLM-5.3`/`GLM-5.3-Flash`。cc-switch 增删模型、重排或切换 ZCode 供应商后自动重探并发出 `llm/models-updated`；探针依次以每个启用配置模型为种子逐个探测，移除旧首行也能刷新，并为每个模型行学习各自的实测思考档位（本机三个 GLM-5.3 变体为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled）；每个探测周期结束一次性发布完整目录，全部配置模型探测完成前不发布中间目录也不修正已保存的默认 effort；档位变化重探后刷新并修正失效的默认 effort；适配器确认不再提供档位时清空旧词表与失效的默认 effort。真实会话先切换目标模型再按该模型回显的 thought 档位校验 effort（GLM-5.4 的 enabled/disabled 可启动，GLM-5.3 flash 的 enabled 被拒）；选择文件驱动的探测周期一律只暂存、完成才发布（含周期开始时配置无效/缺失/空、探测中途才写成有效配置的情况）；中途配置变化丢弃旧暂存并立即按新配置重探，除 fs.watch 外每秒比较配置原文以自愈漏事件/原子替换/半写恢复。静态回退改为非 Coding Plan 的 `zcode-bigmodel\glm-5.3-flash`（无 effort 声明）；显式清空模型列表保留上次有效目录（冷启动用静态回退），不破坏 DSH roster；日志仅记录错误码。中英文 README 与补丁测试同步更新。ACP 普通套件 67 passed / 4 skipped（71）；bundle 套件 12 passed；启用真实适配器的 ACP 套件 69 passed / 2 skipped（71），真实冒烟读到 cc-switch 的 4 个模型且四行均带各自实测档位（GLM-5.3 三个变体 low/high/max 默认 max，`glm-5.4` disabled/enabled 默认 enabled），真实无 prompt 启动 GLM-5.4 enabled/disabled 均回显成功、flash+enabled 被拒；全套 380 passed / 7 skipped（387）。

## 0.3.0-alpha.34 — 2026-12-19

- 接入 Skills 控制台能力目录：harness 按引擎过滤 DSH 回环 MCP 工具并注入策略化的统一技能段；Claude Code、Codex、Pi 适配器分别隔离原生技能与原生 MCP，并只在策略允许时透传原生 MCP / `--skill`。
- DSH 原生及所有外部引擎的 DSH 桥接 MCP 可按引擎开关；Claude Code / Codex / Pi 的原生 MCP 与文件型技能可按引擎开关；ACP 七引擎的原生项显示为只读。
- 新增核心与适配器测试；全套 367 passed / 5 skipped，六包构建通过。

## 0.3.0-alpha.33 — 2026-12-19

- 修复新空白会话中「模型 DeepSeek-V4.1-Flash Max，引擎行却显示 Claude Code 已选择」的错配：引擎行、引擎面板与会话顶栏改为读取与宿主原生模型按钮相同的 `ModelDirectory.store.current`，不再使用可能过期的独立 `catalog.default`；并补齐设置与凭据事件的名册缓存刷新。
- 新增过期默认值、宿主当前选择为空、EMPTY 回退、store 订阅及会话顶栏一致性回归测试；全套 336 passed / 5 skipped。

## 0.3.0-alpha.32 — 2026-12-19

- 修复外部引擎会话在 DSH 输入框下缺失统计：Harness 新增 `plugin:harness/step` 与 `harnessStats` 投影，按内部模型请求累计轮次、步骤、LLM 耗时、首 token 延迟、tok/s、token 总量与缓存命中；客户端只对外部会话把原生 `sessionStats`/`tokenUsage` 读取映射到该投影，复用原生 StatsPills。
- Claude Code 对每个顶层 `message_start → message_stop` 上报步骤，以 `result.usage` 提供整轮累计桶；Pi 在每次 `message_end` 上报步骤与累计桶。`assistant/message.usage` 仍保留最近一次请求的 usage 供上下文占用使用。
- 升级前仅有 `plugin:harness/turn`、没有逐请求明细的旧轮次不进入新投影。新增统计投影、客户端读取接线、实时更新、同轮多步与无步骤回退、Claude/Pi 事件测试；全套 332 passed / 5 skipped。

## 0.3.0-alpha.31 — 2026-12-18

- 修复 MiniMax Code 选择推理强度 max 后报 `Invalid params: Thinking effort is not advertised for the selected model: max` 的问题。ACP 在选中 `custom_provider:*` 模型后会移除 `thinkingEffort` configOption，alpha.30 却从静态回退继承 6 档并让 DSH 显示；现在 `acpModelsFromSession` 对 `custom_provider:*` 模型不再继承 efforts（若有 `thinking.effortOptions` 才使用），bundle 的 4 个 CC Switch 静态回退也不带 efforts/defaultEffort。
- Harness 监听 `llm/models-updated`：当目录不再广告某 Agent 已选中的 reasoning effort 时自动清除该 Agent 的 effort 选择；已绑定会话允许仅移除失效 effort 而不改变 provider/model，guardStep/runTurn/refusal 保留绑定但放行该清理。agentDefaultModel 若保存了不再支持的 effort 也会回写为无 effort。
- 新增集成测试：在 live catalog 中先给自定义模型 `low,max` efforts，绑定到 max，再移除 effortOptions；断言选择被清掉、绑定保留、下一轮实际以无 effort 成功启动并由 mock 返回。全套 320 passed / 5 skipped。

## 0.3.0-alpha.30 — 2026-12-18

- 让 MiniMax Code 模型菜单与 CC Switch 的模型配置一致：ACP `availableModels` 中若带 `_meta.minimax-code/model.providerId=custom_provider:*`（CC Switch 自定义供应商），只保留这些自定义供应商模型，不再混入 5 个 MiniMax 内置模型；当前本机显示 4 项：MiniMax-M4、MiniMax-M3.1-Flash、MiniMax-M3、MiniMax-M4-Highspeed。
- 没有任何 custom_provider 条目时仍保留 ACP 全量目录。ACP `currentModelId` 属于被过滤掉的内置模型时，按同名模型后缀选择自定义模型为默认（当前从 `minimax/MiniMax-M3.1-Flash` 转为 `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`）；若 DSH 已保存的全局默认模型被过滤掉，也会自动迁移到该同名自定义模型并发出刷新，避免新会话默认悬空。
- MiniMax bundle 的静态回退由 9 项缩减为 CC Switch custom_provider 的 4 个模型，默认标记移到 custom MiniMax-M3.1-Flash；静态回退只用于探测完成前或失败时。更新测试与中英文文档。全套 319 passed / 5 skipped。

## 0.3.0-alpha.29 — 2026-12-18

- 修复 alpha.28 的默认模型变化检测：`ingest` 改用包含 `default` 标记的 `modelCatalogKey(liveModels)` 比较，CC Switch 只切换 `currentModelId`（模型列表不变）时也会发出 `llm/models-updated` 并刷新 DSH 引擎默认模型。
- 卸载时设置 disposed 并丢弃排队探针，避免清理后的后台 ACP 进程；补默认模型单独变化的集成断言与 harness README 动态目录说明。

## 0.3.0-alpha.28 — 2026-12-18

- MiniMax Code 模型目录改为动态同步：bundle 开启 `modelsFromAcp: true` 并监听 `~/.minimax/config.yaml`。插件启动时及该文件变化后，用短生命周期 ACP 探针读取 `session/new` 的 `models.availableModels`，生成 DSH 路由目录并发出 `llm/models-updated`；CC Switch 增删模型、改名、修改上下文/推理档位或当前默认模型后，DSH 模型菜单自动刷新，不再需要改静态列表或重新发版。
- 静态 9 个 MiniMax 模型保留为探针完成前或失败时的回退。ACP `_meta.minimax-code/model` 的 `contextLimit`、`thinking.effortOptions`、`thinking.defaultEffort` 优先；缺失时继承对应回退模型；`currentModelId` 成为 DSH 路由默认模型。
- ACP 引擎层新增可复用配置 `modelsFromAcp` 与 `modelCatalogWatchFile`；新增 `onModels` 观察回调、availableModels 规范化、启动/文件变化刷新与回退测试。全套 318 passed / 5 skipped。

## 0.3.0-alpha.27 — 2026-12-18

- 修复新会话模型菜单里「模型显示 M3.1-Flash、引擎却显示 DeepSeek Harness」的错配：引擎行、引擎面板、会话头和模型可见范围现在合并缓存的 `catalog.engines` 与实时 `harnessEngines` 投影（实时候选覆盖同 id 字段）；catalog 缺项时可从实时投影补齐 MiniMax Code 等引擎。
- 模型可见范围同样使用合并后的引擎目录，不再因过期目录把 MiniMax Code 归到原生引擎；roster 刷新失败时保留上次成功的引擎目录，避免清空。
- 回归测试覆盖「catalog 的 engines 只有原生行、实时投影包含 Claude Code」时引擎行显示 Claude Code、引擎列表仍能选到它，以及合并去重和可见 provider 计算。

## 0.3.0-alpha.26 — 2026-12-18

- 按 MiniMax Code 0.8.9 的 ACP `session/new` 实际声明同步模型目录到 9 个：保留 5 个内置模型（M4、DeepSeek-Flash-1214、M3.1-Flash、M3、M3 · thinking），补入 CC Switch 自定义供应商 `custom_provider:mini-max-payg` 的 4 个模型（MiniMax-M4、MiniMax-M3.1-Flash、MiniMax-M3、MiniMax-M4-Highspeed），显示名与 ACP 一致。新会话模型选择器现在能看到并选择用户配置的模型。
- 默认仍为 `minimax/MiniMax-M3.1-Flash`；新增模型沿用 efforts `[default, low, medium, high, xhigh, max]` / defaultEffort `default` / text,image。`custom_provider:mini-max-payg/MiniMax-M4-Highspeed` 已通过真实 ACP `session/prompt` 返回 `end_turn`（正常）。

## 0.3.0-alpha.25 — 2026-12-18

- 协作模式菜单行改用 `@deepseek-ai/dsh-client-ui-primitives/client` 的原生 `Switch` 控件：去掉文字版「协作模式 开启/关闭」的整行 menuitem，按宿主 TeamModePane 的 row 布局与整行点击/hover 规则排列（标签 + Switch）。
- Switch 的 `checked` / `disabled` / `aria-checked` 与 `aria-busy` 承接开启、锁定、读取中、保存中和宿主 owner lock；子代理会话隐藏该行，Tooltip 继续说明原因，失败走宿主 reportFailure。

## 0.3.0-alpha.24 — 2026-12-18

- 锁定后的宿主模型选择按钮恢复原生悬停按钮框和 Tab 焦点（移除 `pointer-events:none`、`tabIndex=-1` 与 blur），文字和徽章保持原色；仍以捕获阶段拦截 click/Enter/Space，不打开模型菜单。
- 点击或键盘激活锁定按钮时，用原生 Toast（warning 图标，约 4 秒）提示「引擎和模型已锁定。需要切换时，可带着历史记录新建会话。」，提示以 `[data-composer-card]` 为锚点；解锁时提示随锁定状态清除。
- 保留 `aria-disabled` 和 observer 重封；解锁时恢复原 aria 状态。热重载时清理 alpha.23 遗留的 `pointer-events:none` 与 `tabindex=-1`，无需退出当前会话。

## 0.3.0-alpha.23 — 2026-12-18

- 锁定状态的宿主模型按钮效果带上每次插件重载都会刷新的 epoch：重载 alpha.23 时旧 disabled 样式会立即清理，改为保持原色的 pointer-events:none + aria-disabled + tabIndex=-1 禁用；无需退出当前会话。

## 0.3.0-alpha.22 — 2026-12-18

- 锁定后的模型选择按钮不再使用原生 disabled 变暗：文字、徽章保持原色。改为 pointer-events:none、aria-disabled 与 tabIndex=-1，并拦截 click/Enter/Space；悬停不再出现背景框，也无法展开菜单。解锁或新建会话时恢复可点击。

## 0.3.0-alpha.21 — 2026-12-18

- 顶栏路由详情把引擎、模型、推理强度渲染为三个独立段，用 8px 间距分隔，不再用圆点连接；悬停提示和无障碍摘要也采用逗号分组，并放宽标签最大宽度。
- 会话锁定后，输入区的宿主模型选择按钮置灰且不可点击（与相邻禁用控件一致）；切换/新建未锁定会话时恢复。

## 0.3.0-alpha.20 — 2026-12-18

- 上下文容量徽标改为整数 K/M（如 1048576 → `1M`、262144 → `262K`），不再显示原始 token 数和精确小数；模型设置的上下文窗口也用同样的整数单位。徽标解析继续兼容旧精确格式。
- 同步 Kimi Code 的本地模型清单到 6 个当前模型（K2.8 Preview、K2.7 Code Highspeed、K3、K3-256k、K3.1 Pro、K3.1 Pro Highspeed）；K2.7 Code Highspeed 与 K3-256k 的上下文更正为 262144（262K），默认模型改为 Kimi CLI 当前的 K2.8 Preview，并补齐推理档位。
- Kimi Code 403「当前订阅无权使用 Kimi Code」是服务端订阅权限拒绝（默认模型同样复现），不是 DSH 调用或模型映射错误；界面会保留原始错误。

## 0.3.0-alpha.19 — 2026-12-18

- 使模型菜单的「协作模式」行对齐原生 `.cell`：13px/20px 字体、右对齐值、原生 hover/focus 背景、同圆角与内边距；「已锁定」保留 disabled 语义但不再整行灰化，与相邻模型/引擎条目一致。

## 0.3.0-alpha.18 — 2026-12-18

- 自研控件的悬浮提示改用与 DSH 原生同款的 Tooltip：模型菜单的「协作模式」行与「引擎」行、引擎设置的上下文窗口、会话路由标签、引擎控制台刷新按钮和任务会话 ID 不再使用浏览器默认的方形 `title` 提示框。
- 新 Tooltip 使用原生相同的 token、圆角、间距、`transform` 定位与 `data-side`/`data-align`，保留悬停、键盘聚焦与 Escape 关闭。

## 0.3.0-alpha.17 — 2026-12-18

- 协作模式移入模型/引擎选择列表：一个可见的「协作模式」行直接开关，锁定后显示「已锁定」并禁用；移除底部状态栏的 14px 图标，删除手动「锁定当前选择」按钮。发送首条消息时自动锁定引擎、模型、推理档位与协作模式。
- 健康检测：进入引擎控制台自动运行一次；默认只显示汇总与需留意/需处理项，点「查看全部」展开；展开后的列表限高滚动，不再把整页拉长。
- 健康诊断不再把只由 CLI 管理网络的 ACP 引擎判定为「未配置服务地址」，新增「未验证」中性状态，不把未验证字段算作异常。
- Pi：检测循环没有注入 CC Switch 的 DSH_PI_API_KEY 时，不再把 CLI 列表为空误报为模型缺失；Codex 使用自定义供应商凭据时不再用 login status 误报未登录。
- 同步仓库元数据到独立仓库 XiaoleC05/dsh-harness-engines；本仓库恢复为引擎套件的源码与发布源。

## 0.3.0-alpha.16 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.16`。
- OMP 的 `harness-engine-oh-my-pi` 行 `args` 新增 `--approval-mode always-ask`（`omp --mode acp --approval-mode always-ask`）：写工具会发出 ACP `session/request_permission`，取消请求后文件不落盘；读工具仍直接允许、不发权限请求。
- MiniMax Code 的 `permissionMode` 文案更正：该 configOption 不由 DSH 权限预设控制，当前本机 config 设为 `default(Ask)`，但工作区内写入仍自动完成、无需 ACP 权限请求；不再把“当前 auto”写成固定事实。本次仅改文案，不改本地配置。

## 0.3.0-alpha.15 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.15`。
- 接入 Oh My Pi 19.7.1：`harness-engine-oh-my-pi` 以 `command: omp`、`args: [--mode, acp]` 启动，`configOptions: { model: model, effort: thinking }`、`resume: [load]`，route env 无；42 个模型默认 `cc-switch-aicode-with/gpt-6.2-sol`，`efforts: [off, auto, low, medium, high, xhigh, max]`、`defaultEffort: high`、`inputModalities: [text, image]`。
- 接入 MiniMax Code 0.8.9：`harness-engine-minimax-code` 以 `command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]` 启动（不用 `mcode.cmd`），`configOptions: { model: model, effort: thinkingEffort }`、`resume: [load]`，route env 无；5 个模型默认 `minimax/MiniMax-M3.1-Flash`，`efforts: [default, low, medium, high, xhigh, max]`、`defaultEffort: default`、`inputModalities: [text, image]`；`permissionMode` 当前 `auto` 是 MiniMax 自己的 configOption，不受 DSH 权限预设控制。
- 两者的默认模型真实 ACP prompt 已验证 OK（`end_turn`）；`resume: [load]` 尚未实测。引擎中心两项改为 integrated。

## 0.3.0-alpha.14 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.14`。
- ZCode 改指向独立 `zcode-cli`：`routes.zcode.env` 的 `ZCODE_BIN` 改为 `D:/01_DevTools/dsh-engine-clis/zcode-cli/glm/zcode.cjs`，`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 改为 `D:/01_DevTools/dsh-engine-clis/zcode-cli/config/provider/zcode-builtin.json`；`ZCODE_NODE` 及其他配置不变。
- 该独立 headless CLI（`zcode.cjs` 0.18.0）及 config provider 文件从 ZCode 4.0.0 安装包抽出，不再依赖 ZCode Desktop 或 TUI 安装；中英文引擎中心文案与 README 同步改为 `zcode-cli`，无需安装或运行桌面程序/TUI。

## 0.3.0-alpha.13 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.13`。
- 新增 `harness-engine-zcode`：通过第三方 Apache-2.0 适配器 `acp-extension-zcode` 0.91.0 接入，`command: node` 直接运行适配器 `dist/cli.js`。route env 提供 `ZCODE_BIN`（ZCode Desktop 4.0.0 的 `resources/glm/zcode.cjs`，headless CLI 0.18.0）、`ZCODE_NODE`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`；`configOptions: { model: model, effort: thought }`、`resume: [load]`。
- `routes.zcode.models` 使用 YAML 单引号保留反斜杠的模型 id `account:bigmodel-individual-coding-plan\GLM-5.3`（默认），name `GLM-5.3`；`efforts: [low, high, max]`、`defaultEffort: max`、`inputModalities: [text, image]`。引擎中心 ZCode 改为 integrated，提供适配器/桌面依赖安装与 `zcode login` 引导。
- 注明该适配器不是 ZCode 官方 ACP；未登录时真实 DSH open 能到 initialize/session new，但在 `session/set_config_option` 模型选择阶段失败（`Cannot read Desktop credential configuration` / `no registry snapshot`），需登录后验证。

## 0.3.0-alpha.12 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.12`。
- 修复 OpenCode 工具权限：`routes.opencode.env` 增加 `OPENCODE_CONFIG_CONTENT`，将 OpenCode 自身 `permission` 的 `edit`、`write`、`bash`、`webfetch` 设为 `ask`（`read` 保持默认允许）；其他引擎 route 不变。原始 ACP 探针中写工具会发出 `session/request_permission`，客户端拒绝后 `stopReason=cancelled` 且文件未落盘。
- 现有 DSH `AcpConversation` 按会话权限预设应答 OpenCode 的权限请求：`workspace-write` 询问（ask）、`danger-full-access` 允许（allow）、兜底拒绝（reject）。该配置是 OpenCode 自身的工具 permission 策略，不是 build/plan mode 语义。
- 说明：未在真实 DSH UI 中实际触发并确认审批提示，UI 交互待实机验证。

## 0.3.0-alpha.11 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.11`。
- 新增 `harness-engine-kimi-code` 运行行：`engine: kimi-code`、`displayName: Kimi Code`、`preset: harness-kimi-code`、`command: kimi`、`args: [acp]`、`modelArgs: { insertAt: 0, model: ['-m', '{model}'] }`、`resume: [load]`；不声明 `configOptions`、`efforts` 或 `authenticate`。`routes.kimi-code` 按本地配置列出 3 个模型：`kimi-code/k3`（默认）、`kimi-code/kimi-for-coding`、`kimi-code/kimi-for-coding-highspeed`；`contextWindow: 1048576`、`inputModalities: [text, image]`、不声明 efforts。
- 引擎中心 Kimi Code 改为 integrated（`checkName: Kimi Code`），配置/检测/实测入口启用；安装指引含官方脚本、`kimi --version`、`kimi login`，文案说明未登录时 `session/new` 要求认证，先运行 `kimi login` 或 `kimi acp --login`，并注明 3 个模型由根级 `-m` 预选。Oh My Pi 与 MiniMax Code 仍为 catalog-only，但新增真实官方安装/验证/登录引导；ZCode 仍为 catalog-only；OpenCode 行为不变。
- 说明：本轮未登录，未验证登录后的 `session/new`、真实模型调用，以及 Kimi ACP 是否实际接受根级 `-m`；这些需登录后验证。

## 0.3.0-alpha.10 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.10`。
- 新增 `harness-engine-opencode` 运行行：`engine: opencode`、`displayName: OpenCode`、`preset: harness-opencode`、`command: opencode`、`args: [acp]`、`configOptions: { model: model }`（不映射 effort）、`resume: [load]`。
- `routes.opencode` 按 OpenCode 2.6.1 ACP 实测广告列出 11 个模型，默认 `opencode/big-pickle`，输入模态 `[text, image]`，未知的 `contextWindow` 省略且不声明 `efforts`/`defaultEffort`。
- 引擎中心 OpenCode 改为 integrated 并启用配置、检测、实测入口，安装命令为 `npm install -g @opencode/cli`、`opencode --version`，文案提示用 `opencode auth login` 登录并说明未验证登录后的模型可用性；Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode 仍为 catalog 并保持禁用。

## 0.3.0-alpha.9 — 2026-12-18

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.9`。
- 引擎中心为已注册的 6 个引擎提供显式会话选择与模型实测：打开页面不调用，未选会话时按钮禁用并解释；默认当前引擎，可选目标引擎/模型，仅显式点击后发送固定短句。新增宿主 `probe-receipt` RPC，返回 `accepted`、`completed`、`upstreamConfirmed`、`message`：`accepted` 表示会话/CLI 接受选择意图，`completed` 表示收到完成回复，`upstreamConfirmed` 恒为 false；没有独立上游证据时提示“请求成功，模型身份未独立验证”，不把前两阶段当成上游确认。加载、取消、错误/超时保留上一次结果并防重复提交；旧 `probe`/`Operations` 兼容；仅介绍 5 个引擎保持禁用。不写 profile/配置或会话绑定，不调用模型测试以外的网络。

## 0.3.0-alpha.8 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.8`。
- 引擎中心配置动作：已注册的 6 个引擎在详情页点击「配置引擎」时，先关闭插件详情页，再通过注入的宿主公开 `layout.selectPanel` 打开现有 Harness 引擎/模型控制台；配置由现有控制台负责，本页不写 profile、不触发检测、不发送 prompt 或模型请求。未接入的 5 个仅介绍引擎保持禁用并说明尚未接入；实测模型仍禁用；宿主未提供导航回调时禁用并说明原因。

## 0.3.0-alpha.7 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.7`。
- 引擎中心接入显式环境检测：仅已注册的 6 个引擎（DeepSeek Harness、Claude Code、Codex、Pi、Antigravity、Grok Build）在显式点击后复用 `actions.request('check')`，传入 `AbortSignal`，按引擎显示 `installed`、`auth`、`network`、`models` 与检测时间，并处理加载、取消、错误及缺少返回行；未接入的 OpenCode、Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode 保持禁用并说明仅介绍；配置引擎与实测模型仍禁用；不发送 prompt、不调用 `probeModel` 或主模型请求、不改设置或绑定。

## 0.3.0-alpha.6 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.6`。
- 插件页新增「引擎」中心标签：通过公开 `plugins.tab` 与 `openPage` / `closePage` 提供 11 种引擎（DeepSeek Harness、Claude Code、Codex、Pi、Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode）的介绍、核心特点、适用场景、能力与限制；所有条目默认「未检测」，打开介绍不启动 CLI、不联网、不发模型请求。支持宿主原生详情与返回；浏览、CLI 安装、配置引擎、检测环境、实测模型相互分离；配置/检测/实测首版禁用并说明原因，CLI 安装仅展示静态官方命令或说明，不执行安装或调用宿主插件安装。
- CC Switch 映射扩展 `opencode`、`omp`、`kimi`、`mcode`：`opencode` 使用 `settings.currentProviderOpencode` 设置指针，`omp`/`kimi`/`mcode` 仅按唯一 `is_current` 判定当前供应商；未新增可运行引擎行或假模型。

## 0.3.0-alpha.5 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.5`。
- 锁定与默认同步加固：`modelSelectionLock` 未加载时引擎与协作控件显示等待并禁用；绑定记录可选 `collaboration` 快照，团队切换与 pre-step 在快照漂移时 fail-closed；新会话默认只应用到新建的空白根会话，并先校验模型再修改协作。
- ACP：规范化 CC Switch 的 `agy` 配置根目录，显式覆盖不再被回退；创建、恢复与加载路径严格校验 model/effort 的 `set_config_option` 回执，缺失、未声明或不匹配时 fail-closed，并记录 accepted/completed 回执。
- CC Switch：供应商列表返回稳定 provider id 与 appType（保留旧 switch 字段兼容）；当前供应商只从有效 settings 指针或唯一 `is_current` 行判定；UI 使用 provider id 作键，并覆盖四种应用、歧义及凭据边界测试。

## 0.3.0-alpha.4 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`，统一升至 `0.3.0-alpha.4`。
- ACP `unavailableModels` 默认排除 `gemini-4-argon`，动态目录与静态回退都过滤；字段缺失时补齐默认值，显式 `[]` 可恢复，覆盖默认模型晋升、监听刷新与旧绑定会话路径。
- 外部引擎遵守回答模式硬边界：Chat/Plan 或状态不可读时 fail-closed，不启动新进程、不复用旧会话，拒绝权限请求并丢弃旧会话；Agent/Debug 保持原有行为。

## 0.3.0-alpha.3 — 2026-12-17

## 0.3.0-alpha.3 — 2026-12-17

- 同版包：`dsh-harness-bundle`、`dsh-harness`、`dsh-harness-engine-acp`、`dsh-harness-engine-claude`、`dsh-harness-engine-codex`、`dsh-harness-engine-pi`。
- 六个包补齐 MIT `LICENSE` 与 `engines.dsh: ^0.3.0-rc.3`；repository 指向 monorepo `packages/harness-engines`。
- 引擎与模型显式锁定；锁定后列表只读，Dock 精简为协作图标并保留最近有效状态。
- Antigravity 模型目录按 `config.json` 动态推导，保留四族静态回退。
- 多模型协作接入 Harness 的外部模型目录与协作 RPC；修复可选服务注入。

### 已知限制与验证

- 2026-12-17 直接运行 `D:\02_AI_Tools\agy\cli\agy.exe acp`，依次执行 `initialize`、`session/new`、`set_config_option(model, thought_level=low)` 与 `session/prompt("只回复 OK")`；没有经过 DSH，没有工具调用，没有附件。
- `gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon` 均 `stopReason=end_turn` 并回复 `OK`。usage：hydrogen `6920/30`（total `6950`）；neon/carbon `11273/1`（total `11274`）。
- `gemini-4-argon` 返回 `400 model_deprecated`（`The requested model has been deprecated and is no longer available`），没有 usage。
- agy ACP 日志显示每次 prompt 对 hydrogen/neon/carbon 都会发出两个 Gateway 请求：一个始终为默认 `gemini-4-hydrogen`，另一个为所选 family；argon 同样先发 hydrogen，再发 argon 并以 400 失败。
- 已知限制：四族并非全部有效（argon 不可用），且 agy ACP 内部还会固定请求一次默认模型。以上是 agy ACP 直接调用证据，**不是 DSH 端完整真实调用回归**（DSH UI 未点测），也不代表上游模型身份已独立验证。
