# 变更日志

六个发布包（`dsh-harness-bundle`、`dsh-harness` 与四个 `dsh-harness-engine-*`）保持同一版本。发布入口为 `harness-bundle`，其 [专用 CHANGELOG](harness-bundle/CHANGELOG.md) 与发布工具读取的版本标题同步。

## 0.5.1 — 2026-12-29

- **完全剥离 Workbench，发布改为单个自包含压缩包**：移除客户端侧栏对 `__DSH_WORKBENCH_ACTIVE__` 与 `dsh-workbench:presence` 的检测联动（侧栏入口由本插件自行注册）；`scripts/release-pack.mjs` 不再产出依赖 `dsh-harness-release/` 外挂目录的六个 tgz，改为输出单个自包含 `dsh-harness-bundle-<version>.tgz`（五个成员包以精确版本依赖与 `bundleDependencies` 内嵌于 `package/node_modules/`），仍保持字节级确定性；README 安装说明改为单包 `dsh plugin add -w` 直接安装。
- **补丁发布 0.5.1**：六个发布包统一为 0.5.1，包含 Kimi Code 实时用量/上下文与后台通知回合处理、顶层多调用聚合识别，以及外部引擎上下文上限防护；`engines-v0.5.1` 的自包含压缩包资产由 `scripts/release-pack.mjs` 生成。
- **Kimi 长工具期间提前显示用量并承接后台通知回合**：`wireStats` 配对 `usage.record` 提前发出单次 step 与上下文读数，支持缺失 usage 回填与无 `token_counting` 回退；新提示前等待 Kimi 后台通知 turn 并将步骤带入下一轮，并发忙拒绝在 wire 空闲后重试；顶层 `response.usage` 的 `_meta.usage.modelCalls`/`_meta.modelCalls` 也按整轮聚合计费。
- **外部引擎上下文读数不超过窗口**：`processStatus` 丢弃超窗口占用、配置窗口大于过期上报窗口时采用配置窗口；客户端上下文表把引擎读数与宿主估算限制在窗口内；仅含计费的 usage 事件保留同轮已落定的单次占用。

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
- **验证与边界**：`npm run build` 全六包通过；全套测试 39 files passed / 6 skipped，603 passed / 7 skipped（610，约 69s）；分包 harness 347、ACP 99 passed/4 skipped、Claude 56 passed/1 skipped、Codex 67 passed/1 skipped。两轮独立只读验收结论均为 PASS_WITH_MINOR（原 blockers 关闭，剩余为下述披露限制）。构建/自动测试使用本地宿主工作区 rc.2；已对生产桌面 rc.5 宿主源码静态核对取消结算顺序，但未在 rc.5 运行时重跑，也未做真实付费 Codex/Claude/ACP 会话与桌面 GUI 全流程验收。真实用户 steer 与引擎最终步几乎同时到达的竞态未新增真实 rig 回归；子会话句柄保留至引擎卸载。细节与 A1–A12 契约见 `specs/parity-v2-contract.md`。
- **发布后安装候选运行时补验（2026-12-26）**：见 [运行时报告](specs/parity-v2-runtime-verification.md)。用桌面 profile 实际安装的 `0.5.0-alpha.1` 六包，在隔离 headless 宿主以实时可用的 ZCode `zcode-bigmodel\glm-5.4` 完成多轮真实在线回合：最小请求退出 0、最终文本 `PONG`；工具回合退出 0，step 1 含 `harness_external` 的真实 `echo ALPHA` 工具卡/完成结果、原生推理与中间旁白 `Checking the probe workspace.`，step 2 单独生成最终答复 `BETA`，`final.text` 只含最终答复。证明核心分步桥接在安装产物上可工作，不等同于桌面 GUI 可视验收。边界：临时宿主为共享 Host 类身份对 peer 使用仅存于探针的 ESM 代理；未改发布资产。全新临时 profile 需显式配置实时广播模型，未修改静态默认。`mcp.enabled:true` 初测两次在模型选择阶段报外部 backend reader exited/Internal error；随后恢复未插桩模块复测，默认全量工具暴露可正常得到 `PONG`，真实主机 `read` 经 MCP 读取探针文件落入 step 1 原生工具卡（结果含 `MCP_READ_OK_7f3a`），step 2 单独交付最终 `MCP_READ_OK_7f3a`（退出 0、10.8s）。因此更正初判：MCP 注入已实际通过，早先失败更像外部 backend 间歇启动问题，根因仍未定。另以真实 Codex app-server（会话 binding `engine=codex`、`gpt-6.1-sol`）与真实 Claude Code（`engine=claude-code`、`claude-fable-5-2`）各完成单步无工具在线 `PONG`（exit 0，约 11.4s / 8.7s）。再各完成一次启用 MCP 的真实工具回合：Codex 原生 `commandExecution` 执行 `echo ALPHA`，工具卡结果 `ALPHA\r\n`，中间旁白 `Checking the Codex probe workspace.` 属 step 1，最终 step 2 为模型实际输出 `BETA.`（exit 0、17.5s）；Claude 原生 `Bash` 执行同命令，结果 `ALPHA`，旁白 `Checking the Claude probe workspace.` 属 step 1，step 2 最终 `BETA`（exit 0、15.5s）。两次 `final.text` 均不含工具卡或中间旁白，详情见报告。Pi 真实尝试在 bundle provider 上返回原生 `HARNESS_ENGINE_AUTH_REQUIRED`（exit 1、3.1s，未得到回复，不记在线通过）。未重启占用中的桌面进程，GUI、取消可视、子会话导航、Pi 在线及真实嵌套子代理、取消尾段或其他高级流程仍未验证。

## 0.4.0-alpha.2 — 2026-12-26

- `harness-engine-pi` 健壮性与原生工具详情对齐：工具事件携带 `toolKind`；失败工具不再展示未应用的 diff；`prompt` 返回 `disposition: "handled"` 时正确结束而不等待不会到来的 `agent_settled`。`parentToolCallId` 嵌套工具调用仍是普通工具卡而非子代理。Pi 协议无子会话事件流，不伪造子代理跳转。回归：Pi 包 22 passed / 1 skipped（opt-in live）；本版为小型补丁版本，不包含仍在开发的 v2 过程/子代理架构。

## 0.4.0-alpha.1 — 2026-12-26

- 修复 Grok Build 菜单中 Grok 4.7 的上下文只显示 256K 的问题。本机 Grok Build 2.0.21 的真实 ACP `models.availableModels` 元数据区分启动档位与最大支持档位：Composer 2.5 的 `totalContextTokens` 为 200000，`default`（Grok Build Auto）为 256000 且未公布其他档位；Grok 4.7 的 `totalContextTokens` 为 256000、`contextWindows` 为 `[256000, 500000]`。现在 `harness-bundle` 的静态模型目录为 Grok 4.7 声明 `contextWindow: 500000`，并同步 bundle 窗口回归与 ACP 可选真实 Grok 冒烟的目录输入；Auto 256000 与 Composer 2.5 200000 保持不变。ACP 2.0.21 只暴露 `model`、`reasoning_effort`、`fast`，不提供 `/context-window` 设置，目录值表示最大支持窗口；运行时若 CLI 上报 `usage_update.size`，ACP 适配器仍以该实际活动窗口计量，不被静态上限覆盖。未改 Grok 用户配置、认证或凭据。bundle 套件 12 passed；ACP 普通套件 68 passed / 4 skipped（72），全套 382 passed / 7 skipped（389）；`git diff --check` 通过。中英文 ACP README 同步说明。
- 修复 ZCode 的 GLM 模型在 DSH 新会话只按 200K 上下文显示/计量的问题。智谱官方文档标称 GLM-5.3、GLM-5.3-Flash / FlashX 支持 1M 上下文；本机 ZCode 随附 `zcode-builtin.json` 的 `modelConfigRules.modelRules` 以 `.*glm-5\.3.*` 声明 `contextWindow: 1000000`，`provider_config.json` 为 `glm-5.4` 显式声明 `1000000`。ACP 的 `configOptions` 实时目录此前只从精确匹配的静态行继承 `contextWindow`，而 bundle 的 ZCode 默认回退行 `glm-5.3-flash` 未设置窗口，导致实时目录全部缺少窗口并回落宿主默认 200K。`dsh-harness-engine-acp` 现在让实时目录中的未知行继承默认策略行的 `contextWindow`（与输入模态的策略继承一致，effort 仍只采用各模型自己的实测/静态值，绝不跨模型继承）；`harness-bundle` 的 ZCode 默认回退行声明 `contextWindow: 1000000`，因此本机 cc-switch 配置的 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4` 四行均携带 1,000,000 token 窗口，单条静态回退仍只含 `glm-5.3-flash`。没有修改上游 ZCode、用户配置或凭据，也不把未声明的其他模型猜成 1M。新增 ACP 动态目录默认策略继承单元测试、bundle 默认策略窗口断言，并扩展可选真实 ZCode 目录冒烟断言四行均继承 1M；ACP 普通套件 68 passed / 4 skipped（72），启用真实适配器的 ACP 套件 70 passed / 2 skipped（72），bundle 套件 12 passed，全套 382 passed / 7 skipped（389）。中英文 README 同步。
- 修复使用外部模型时模型的中间思考/进度过程只能作为正文一直展开的问题（当前桌面的 Codex gpt-6.3-astra 会话复现）。Codex app-server 在 `item/started` 的 assistant 文本条目上携带 `phase`（`item/agentMessage/delta` 本身不带阶段）；适配器此前把所有流式 `agentMessage` 增量都发为普通 `text`，使协议标为 `commentary` 的中间进度混入最终答复，无法收起。`dsh-harness-engine-codex` 现在按 `itemId` 记住 `started` 阶段的 `commentary` 条目，把它的流式增量发为原生 `reasoning` 事件，由 DSH 渲染为可折叠的「思考」行；`final_answer`、`partial_answer` 与未标注阶段（含旧版/未流式补全）的条目仍为普通正文，已流式内容不在完成事件重复追加。其余外部适配器的推理事件本就映射为原生 `reasoning`，本次不改变其语义。新增 mock Codex 的同一回合 `commentary` 与 `final_answer` 双流式回归，断言正文只含最终答复、可折叠推理块只含中间过程且流式与完成不重复；Codex 套件 31 passed / 1 skipped（32），全套 381 passed / 7 skipped（388）。
- 修复 ZCode 配置后 DSH 只显示 GLM-5.3 的问题。ZCode 适配器 0.91.0 的 `session/new` 只广告 3 个初始模型，完整目录（BigModel Coding Plan 的 2 个模型、模板内置的 2 个模型，以及 cc-switch 当前供应商 `zcode-bigmodel` 的 6 个模型）只在选模后回显的 `configOptions.model` 中返回；ACP 引擎此前只读 `models.availableModels`，且启动校验只认初始广告列表。
- `dsh-harness-engine-acp` 新增可选配置 `modelsFromAcpConfigOptions`（默认 `false`）：探针在启动期 model/effort 设置完成后读取最终 `configOptions` 快照，按模型选择器顺序生成实时目录并使用广告名称。未配置 `modelCatalogSelectionFile` 时仅当前选中模型采用实测 `thought` 档位，其他未知模型不声明 effort，命中静态回退的模型保留原配置；配置选择文件时则逐个探测每个启用配置模型并把各自实测档位合并到对应行（见下），避免对 `glm-5.4` 这类模型广告不支持的 low/high/max。已进入实时目录的模型即使不在 `session/new` 初始列表也允许请求，但回显值仍必须精确匹配；未知模型值与不支持的 effort 仍被拒绝。真实会话启动先切换并校验目标模型，再按目标模型回显的 thought 档位校验 effort（GLM-5.4 接受 enabled/disabled，GLM-5.3 flash 反向拒绝 enabled）；适配器确认不再提供档位时清除该模型旧缓存并修复失效的已保存 effort。
- `dsh-harness-engine-acp` 新增可选配置 `modelCatalogSelectionFile`（默认不启用），与 `modelsFromAcp` 或 `modelsFromAcpConfigOptions` 配合使用：读取 ZCode `provider_config.json` 中 enabled `providerRules` 的 `config.modelOrder` 与 `config.personalModelIds`，按 `providerId\modelId` 精确白名单过滤并重排实时目录，名称采用配置里的模型 ID；探针依次以每个启用配置模型为种子逐个探测（从最新首个模型开始，移除旧首行也能刷新），并为每个模型学习其自身思考档位；整个探测周期结束后才一次性发布目录。文件缺失/无有效规则或配置模型均未被 ACP 广告时保留上次有效目录或静态回退；显式空模型列表保留上次有效目录（冷启动用非 Plan 静态回退），避免 DSH 路由失去默认模型；损坏 JSON 的日志仅记录错误码，不回显配置原文。探测中途配置变化会丢弃旧周期暂存目录并立即重探，避免用旧观测发布缺少新增行档位的中间目录；只要配置了 selectionFile，即使周期开始时文件缺失、半写、无有效规则或为空，该周期也只暂存而不直接发布，探测中途才写成有效配置时同样丢弃旧结果并按新配置模型重新探测；除 fs.watch 外每 1 秒比较配置原文兜底，漏事件、原子替换或半写恢复都能自愈，原文未变不重探；模型选模超时归类为错误并告警而不是静默换种子，并发默认模型修复请求会排队执行且失败不无限重试。
- `harness-bundle` 的 ZCode 行开启 `modelsFromAcpConfigOptions: true`、`modelCatalogSelectionFile` 并监听同一 `~/.zcode/v2/provider_config.json`。ZCode 菜单只显示 cc-switch 当前列出的模型（本机为 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4`），按 cc-switch 顺序并用模型 ID 显示，不再出现 Coding Plan、模板内置 `GLM-5.3`/`GLM-5.3-Flash` 或已删除模型。cc-switch 增删、重排模型或切换供应商后自动重探并发出 `llm/models-updated`；探针依次以每个启用配置模型为种子逐个探测，移除旧首行也能刷新，并让每个模型行都带上自己的实测思考档位（本机三个 GLM-5.3 变体为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled）。探测周期结束一次性发布完整目录，全部配置模型探测完成前不发布中间目录也不修正 DSH 保存的默认 effort，避免未探测行被误判为不支持该档位而清理有效 effort；模型档位变化后重探会刷新词表并修正过期/失效的已保存 effort，默认模型迁移与轮换仍持续生效。静态回退改为非 Coding Plan 的 `zcode-bigmodel\glm-5.3-flash`（名称 `glm-5.3-flash`，无 effort 声明）。同步引擎与 bundle 中英文 README。cc-switch 写入若被 fs.watch 漏掉或恰逢半写，每秒原文比较会自愈；探测中途配置变化丢弃旧周期暂存并立即重探，只发布完整目录。
- 新增 provider_config 成员解析/过滤单元测试、思考档位提取/合并单元测试（仅当前行提取、按模型合并不同词表、清除失效默认档位与空档位缓存）、ZCode 风格 mock 集成测试（只保留 cc-switch 四模型、屏蔽 Coding Plan/模板内置、逐模型探测并学习各自思考档位、目标模型专属 thought 在真实启动链路中接受 enabled/disabled 并双向拒绝另一模型词表、首次发布目录已含最后探测模型的档位、适配器移除档位后清空旧词表并去掉失效已保存 effort、档位变化重探刷新词表并修正过期/失效的默认 effort、默认模型迁移、增删重排与清空/无效配置的安全回退、旧首行移除后重新选到新模型、父目录晚创建时 watcher 重挂、探测进行中改配置丢弃旧暂存且只发布一次完整目录、无 fs 事件时轮询配置原文仍能同步、周期开始时无有效规则且探测中途才写入有效配置也不发布旧回退结果、损坏 JSON 日志不泄露原文）与 bundle 断言；可选真实适配器冒烟 `live-zcode.spec.ts`（设置 `DSH_LIVE_ZCODE` 才运行；本机实跑仅返回 cc-switch 的 4 个模型，无 `account:`，顺序/名称一致，四行均声明各自实测档位：`glm-5.3-flash`/`glm-5.3-flashx`/`glm-5.3-flashx-legal` 为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled；真实适配器无 prompt 启动 GLM-5.4 enabled 与 disabled 均完成模型与档位回显，GLM-5.3 flash + enabled 在发 effort RPC/prompt 前被拒绝）。ACP 普通套件 67 passed / 4 skipped（71）；启用真实适配器的 ACP 套件 69 passed / 2 skipped（71）；bundle 套件 12 passed；全套 380 passed / 7 skipped（387）；`node scripts/build.mjs harness-engine-acp` 通过，桌面 profile 已更新并核验入口哈希。

## 0.3.0-alpha.34 — 2026-12-19

- 接入 Skills 控制台的按引擎能力策略：`dsh-harness` 读取 `<DSH_HOME>/storages/dsh-skills-console/catalog.json`（可由 `capabilities.catalogFile` 覆盖），按当前引擎解析技能、DSH 桥接 MCP 与原生 MCP 开关；目录缺失或损坏时保持旧行为。
- DSH 回环 MCP 桥新增按 Agent 的可见性过滤：列出和调用时都隐藏/拒绝被关闭的 `mcp__<server>__*` 工具；没有任何 DSH 技能启用时隐藏 `skill` 工具。`newInput` 不再转发未过滤的 DSH 技能目录，`instructionsOf` 追加当前引擎启用的统一技能段（名称、描述、绝对 `SKILL.md` 路径或虚拟技能提示）。
- Claude Code 适配器在策略生效时使用 `--disable-slash-commands` 与 `--strict-mcp-config`，仅临时透传启用的原生 MCP 与 DSH 桥；Codex 使用 `-c skills.include_instructions=false` 并按配置逐项 `-c mcp_servers.<name>.enabled=false`；Pi 在 `--no-skills` 下按策略逐项 `--skill <path>` 并由临时扩展注册选中的 MCP。
- 七个 ACP 引擎共享 DSH 桥接过滤和统一技能段；原生 ACP 技能/MCP 仍由各 CLI 发现，Skills 控制台将其标为只读，不宣称可按项关闭。
- 新增 `capability-policy.spec.ts` 与 Claude/Codex/Pi 适配器回归测试；全套 367 passed / 5 skipped，`npm run build` 通过。尚未在真实付费会话中逐引擎调用验证。

## 0.3.0-alpha.33 — 2026-12-19

- 修复新空白会话中「模型显示 DeepSeek-V4.1-Flash Max，但引擎行显示 Claude Code 已选择」的错配。根因是本插件独立缓存的 `catalog.default` 只在 roster/models 事件刷新，没有跟随宿主全局默认模型的 `settings/document-updated` 更新；宿主原生模型按钮读取 `ModelDirectory` 的新默认，而本插件引擎行、引擎面板与会话顶栏仍用旧默认回退。
-- 引擎行、引擎面板与会话顶栏改为读取与宿主原生模型按钮相同的 `ModelDirectory.store.current`（锁定态沿用既有 catalog-scope 包装），不再用独立的 `catalog.default` 判定当前选择；同时补齐 `settings/document-updated`、`credentials/record-updated`、`credentials/reference-updated` 的缓存刷新。
- 新增空白会话中过期 `catalog.default` 与宿主 `current` 相反、宿主 `current` 为空、EMPTY 回退、store 订阅重渲染以及顶栏一致性回归测试；全套 336 passed / 5 skipped。

## 0.3.0-alpha.32 — 2026-12-19

- 修复外部引擎会话在 DSH 输入框下缺失统计：Harness 新增 `plugin:harness/step` 与 `harnessStats` 投影，按内部模型请求累计轮次、步骤、LLM 耗时、首 token 延迟、tok/s、token 总量与缓存命中；客户端只对外部会话把原生 `sessionStats`/`tokenUsage` 读取映射到该投影，继续使用原生 StatsPills，工具耗时仍取宿主。
- Claude Code 在每个顶层 `message_start → message_stop` 完成时上报内部请求步骤，并用 `result.usage` 提供整轮累计桶；Pi 在每次 `message_end` 上报步骤与累计桶。DSH `assistant/message.usage` 仍保留最近一次请求的 usage 供上下文占用使用。
- 升级前仅有 `plugin:harness/turn`、没有逐请求明细的旧轮次不进入新投影；统计从升级后的轮次累计。新增统计投影、客户端视图接线、轮次进行中更新、同轮多步与无步骤回退、多请求 Claude mock 与 Pi 事件断言测试；全套 332 passed / 5 skipped。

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

- 六个发布包统一到 `0.3.0-alpha.16`（版本与发布资产同步；兼容声明与许可保持）。
- OMP 的 `harness-engine-oh-my-pi` 行 `args` 新增 `--approval-mode always-ask`（`omp --mode acp --approval-mode always-ask`）：写工具会发出 ACP `session/request_permission`，取消请求后文件不落盘；读工具仍直接允许、不发权限请求。
- MiniMax Code 的 `permissionMode` 文案更正：该 configOption 不由 DSH 权限预设控制，当前本机 config 设为 `default(Ask)`，但工作区内写入仍自动完成、无需 ACP 权限请求；不再把“当前 auto”写成固定事实。本次仅改文案，不改本地配置。

## 0.3.0-alpha.15 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.15`（版本与发布资产同步；兼容声明与许可保持）。
- 接入 Oh My Pi 19.7.1：`harness-engine-oh-my-pi` 以 `command: omp`、`args: [--mode, acp]` 启动，`configOptions: { model: model, effort: thinking }`、`resume: [load]`，route env 无；42 个模型默认 `cc-switch-aicode-with/gpt-6.2-sol`，`efforts: [off, auto, low, medium, high, xhigh, max]`、`defaultEffort: high`、`inputModalities: [text, image]`。
- 接入 MiniMax Code 0.8.9：`harness-engine-minimax-code` 以 `command: node`、`args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]` 启动（不用 `mcode.cmd`），`configOptions: { model: model, effort: thinkingEffort }`、`resume: [load]`，route env 无；5 个模型默认 `minimax/MiniMax-M3.1-Flash`，`efforts: [default, low, medium, high, xhigh, max]`、`defaultEffort: default`、`inputModalities: [text, image]`；`permissionMode` 当前 `auto` 是 MiniMax 自己的 configOption，不受 DSH 权限预设控制。
- 两者的默认模型真实 ACP prompt 已验证 OK（`end_turn`）；`resume: [load]` 尚未实测。引擎中心两项改为 integrated。

## 0.3.0-alpha.14 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.14`（版本与发布资产同步；兼容声明与许可保持）。
- ZCode 改指向独立 `zcode-cli`：`routes.zcode.env` 的 `ZCODE_BIN` 改为 `D:/01_DevTools/dsh-engine-clis/zcode-cli/glm/zcode.cjs`，`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 改为 `D:/01_DevTools/dsh-engine-clis/zcode-cli/config/provider/zcode-builtin.json`；`ZCODE_NODE` 及其他配置不变。
- 该独立 headless CLI（`zcode.cjs` 0.18.0）及 config provider 文件从 ZCode 4.0.0 安装包抽出，不再依赖 ZCode Desktop 或 TUI 安装；中英文引擎中心文案与 README 同步改为 `zcode-cli`，无需安装或运行桌面程序/TUI。

## 0.3.0-alpha.13 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.13`（版本与发布资产同步；兼容声明与许可保持）。
- 新增 `harness-engine-zcode`：通过第三方 Apache-2.0 适配器 `acp-extension-zcode` 0.91.0 接入，`command: node` 直接运行适配器 `dist/cli.js`。route env 提供 `ZCODE_BIN`（ZCode Desktop 4.0.0 的 `resources/glm/zcode.cjs`，headless CLI 0.18.0）、`ZCODE_NODE`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`；`configOptions: { model: model, effort: thought }`、`resume: [load]`。
- `routes.zcode.models` 使用 YAML 单引号保留反斜杠的模型 id `account:bigmodel-individual-coding-plan\GLM-5.3`（默认），name `GLM-5.3`；`efforts: [low, high, max]`、`defaultEffort: max`、`inputModalities: [text, image]`。引擎中心 ZCode 改为 integrated，提供适配器/桌面依赖安装与 `zcode login` 引导。
- 注明该适配器不是 ZCode 官方 ACP；未登录时真实 DSH open 能到 initialize/session new，但在 `session/set_config_option` 模型选择阶段失败（`Cannot read Desktop credential configuration` / `no registry snapshot`），需登录后验证。

## 0.3.0-alpha.12 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.12`（版本与发布资产同步；兼容声明与许可保持）。
- 修复 OpenCode 工具权限：`routes.opencode.env` 增加 `OPENCODE_CONFIG_CONTENT`，将 OpenCode 自身 `permission` 的 `edit`、`write`、`bash`、`webfetch` 设为 `ask`（`read` 保持默认允许）；其他引擎 route 不变。原始 ACP 探针中写工具会发出 `session/request_permission`，客户端拒绝后 `stopReason=cancelled` 且文件未落盘。
- 现有 DSH `AcpConversation` 按会话权限预设应答 OpenCode 的权限请求：`workspace-write` 询问（ask）、`danger-full-access` 允许（allow）、兜底拒绝（reject）。该配置是 OpenCode 自身的工具 permission 策略，不是 build/plan mode 语义。
- 说明：未在真实 DSH UI 中实际触发并确认审批提示，UI 交互待实机验证。

## 0.3.0-alpha.11 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.11`（版本与发布资产同步；兼容声明与许可保持）。
- 新增 `harness-engine-kimi-code` 运行行：`engine: kimi-code`、`displayName: Kimi Code`、`preset: harness-kimi-code`、`command: kimi`、`args: [acp]`、`modelArgs: { insertAt: 0, model: ['-m', '{model}'] }`、`resume: [load]`；不声明 `configOptions`、`efforts` 或 `authenticate`。`routes.kimi-code` 按本地配置列出 3 个模型：`kimi-code/k3`（默认）、`kimi-code/kimi-for-coding`、`kimi-code/kimi-for-coding-highspeed`；`contextWindow: 1048576`、`inputModalities: [text, image]`、不声明 efforts。
- 引擎中心 Kimi Code 改为 integrated（`checkName: Kimi Code`），配置/检测/实测入口启用；安装指引含官方脚本、`kimi --version`、`kimi login`，文案说明未登录时 `session/new` 要求认证，先运行 `kimi login` 或 `kimi acp --login`，并注明 3 个模型由根级 `-m` 预选。Oh My Pi 与 MiniMax Code 仍为 catalog-only，但新增真实官方安装/验证/登录引导；ZCode 仍为 catalog-only；OpenCode 行为不变。
- 说明：本轮未登录，未验证登录后的 `session/new`、真实模型调用，以及 Kimi ACP 是否实际接受根级 `-m`；这些需登录后验证。

## 0.3.0-alpha.10 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.10`（版本与发布资产同步；兼容声明与许可保持）。
- 新增 `harness-engine-opencode` 运行行：`engine: opencode`、`displayName: OpenCode`、`preset: harness-opencode`、`command: opencode`、`args: [acp]`、`configOptions: { model: model }`（不映射 effort）、`resume: [load]`。
- `routes.opencode` 按 OpenCode 2.6.1 ACP 实测广告列出 11 个模型，默认 `opencode/big-pickle`，输入模态 `[text, image]`，未知的 `contextWindow` 省略且不声明 `efforts`/`defaultEffort`。
- 引擎中心 OpenCode 改为 integrated 并启用配置、检测、实测入口，安装命令为 `npm install -g @opencode/cli`、`opencode --version`，文案提示用 `opencode auth login` 登录并说明未验证登录后的模型可用性；Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode 仍为 catalog 并保持禁用。

## 0.3.0-alpha.9 — 2026-12-18

- 六个发布包统一到 `0.3.0-alpha.9`（版本与发布资产同步；兼容声明与许可保持）。
- 引擎中心为已注册的 6 个引擎提供显式会话选择与模型实测：打开页面不调用，未选会话时按钮禁用并解释；默认当前引擎，可选目标引擎/模型，仅显式点击后发送固定短句。新增宿主 `probe-receipt` RPC，返回 `accepted`、`completed`、`upstreamConfirmed`、`message`：`accepted` 表示会话/CLI 接受选择意图，`completed` 表示收到完成回复，`upstreamConfirmed` 恒为 false；没有独立上游证据时提示“请求成功，模型身份未独立验证”，不把前两阶段当成上游确认。加载、取消、错误/超时保留上一次结果并防重复提交；旧 `probe`/`Operations` 兼容；仅介绍 5 个引擎保持禁用。不写 profile/配置或会话绑定，不调用模型测试以外的网络。

## 0.3.0-alpha.8 — 2026-12-17

- 六个发布包统一到 `0.3.0-alpha.8`（版本与发布资产同步；兼容声明与许可保持）。
- 引擎中心配置动作：已注册的 6 个引擎在详情页点击「配置引擎」时，先关闭插件详情页，再通过注入的宿主公开 `layout.selectPanel` 打开现有 Harness 引擎/模型控制台；配置由现有控制台负责，本页不写 profile、不触发检测、不发送 prompt 或模型请求。未接入的 5 个仅介绍引擎保持禁用并说明尚未接入；实测模型仍禁用；宿主未提供导航回调时禁用并说明原因。

## 0.3.0-alpha.7 — 2026-12-17

- 六个发布包统一到 `0.3.0-alpha.7`（版本与发布资产同步；兼容声明与许可保持）。
- 引擎中心接入显式环境检测：仅已注册的 6 个引擎（DeepSeek Harness、Claude Code、Codex、Pi、Antigravity、Grok Build）在显式点击后复用 `actions.request('check')`，传入 `AbortSignal`，按引擎显示 `installed`、`auth`、`network`、`models` 与检测时间，并处理加载、取消、错误及缺少返回行；未接入的 OpenCode、Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode 保持禁用并说明仅介绍；配置引擎与实测模型仍禁用；不发送 prompt、不调用 `probeModel` 或主模型请求、不改设置或绑定。

## 0.3.0-alpha.6 — 2026-12-17

- 六个发布包统一到 `0.3.0-alpha.6`（版本与发布资产同步；兼容声明与许可保持）。
- 插件页新增「引擎」中心标签：通过公开 `plugins.tab` 与 `openPage` / `closePage` 提供 11 种引擎（DeepSeek Harness、Claude Code、Codex、Pi、Antigravity、Grok Build、OpenCode、Oh My Pi、Kimi Code CLI、MiniMax Code、ZCode）的介绍、核心特点、适用场景、能力与限制；所有条目默认「未检测」，打开介绍不启动 CLI、不联网、不发模型请求。支持宿主原生详情与返回；浏览、CLI 安装、配置引擎、检测环境、实测模型相互分离；配置/检测/实测首版禁用并说明原因，CLI 安装仅展示静态官方命令或说明，不执行安装或调用宿主插件安装。
- CC Switch 映射扩展 `opencode`、`omp`、`kimi`、`mcode`：`opencode` 使用 `settings.currentProviderOpencode` 设置指针，`omp`/`kimi`/`mcode` 仅按唯一 `is_current` 判定当前供应商；未新增可运行引擎行或假模型。

## 0.3.0-alpha.5 — 2026-12-17

- 六个发布包统一到 `0.3.0-alpha.5`（版本与发布资产同步；兼容声明与许可保持）。
- 锁定与默认同步加固：`modelSelectionLock` 未加载时引擎与协作控件显示等待并禁用；绑定记录可选 `collaboration` 快照，团队切换与 pre-step 在快照漂移时 fail-closed；新会话默认只应用到新建的空白根会话，并先校验模型再修改协作。
- ACP：规范化 CC Switch 的 `agy` 配置根目录，显式覆盖不再被回退；创建、恢复与加载路径严格校验 model/effort 的 `set_config_option` 回执，缺失、未声明或不匹配时 fail-closed，并记录 accepted/completed 回执。
- CC Switch：供应商列表返回稳定 provider id 与 appType（保留旧 switch 字段兼容）；当前供应商只从有效 settings 指针或唯一 `is_current` 行判定；UI 使用 provider id 作键，并覆盖四种应用、歧义及凭据边界测试。

## 0.3.0-alpha.4 — 2026-12-17

- 六个发布包统一到 `0.3.0-alpha.4`（版本与发布资产同步；兼容声明与许可保持）。
- ACP `unavailableModels` 默认排除 `gemini-4-argon`，在动态派生目录与静态回退上统一过滤；字段缺失时补齐默认值，显式 `[]` 可恢复，覆盖默认模型晋升、监听刷新与旧绑定会话路径。
- 外部引擎遵守回答模式边界：Chat/Plan 或回答模式状态不可读时 fail-closed，不启动新进程、不复用已有旧会话，拒绝权限请求并丢弃旧会话；Agent/Debug 保持原有权限预设与引擎行为。

## 0.3.0-alpha.3 — 2026-12-17

- 六个包统一升至 `0.3.0-alpha.3`，补齐各包 MIT `LICENSE` 与 `engines.dsh: ^0.3.0-rc.3` 兼容声明，并把 repository 元数据指向 `XiaoleC05/dsh-workbench` 的 `packages/harness-engines`。
- 显式锁定引擎与模型；锁定后引擎列表只读，底部 Dock 仅保留协作图标，协作状态在投影缺失时保留最近有效值。
- Antigravity 模型目录从生效的 `config.json` 动态推导，支持四个模型族并提供静态目录回退。
- 多模型协作拆分后，Harness 提供外部模型目录与协作 RPC 接线。

### 已知限制与验证

- 2026-12-17 直接用 `D:\02_AI_Tools\agy\cli\agy.exe acp` 执行 `initialize`、`session/new`、`set_config_option(model, thought_level=low)` 与 `session/prompt("只回复 OK")`；无 DSH、无工具、无附件。
- `gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon` 返回 `stopReason=end_turn` 且回复 `OK`；usage 分别为 hydrogen `6920/30`（total `6950`）、neon/carbon `11273/1`（total `11274`）。
- `gemini-4-argon` 返回 `400 model_deprecated`：`The requested model has been deprecated and is no longer available`，无 usage。
- agy ACP 日志显示每次 prompt 都会发出两个 Gateway 请求：一个固定为默认 `gemini-4-hydrogen`，另一个为所选 family；argon 同样先发 hydrogen，再发 argon 并失败。
- 因此四个 family 并非全部有效，且 ACP 内部还有一次固定默认模型请求。这是 agy ACP 的直接调用证据，**不是 DSH 端完整真实调用回归**（DSH UI 未点测），也不表示上游模型身份已独立验证。
