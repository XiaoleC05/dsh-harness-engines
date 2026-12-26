# 外部引擎原生体验对齐：工具卡与会话面板

## 目标
让 ACP、Claude Code、Codex、Pi 等外部引擎在不改动 DSH 宿主源码的前提下，复用宿主原生渲染原语，提供与原生 DSH 对齐的工具调用详情与右侧会话面板活动详情。

## 方案与取舍
- 方案 A（采用）：保持合成工具名 `harness_external` 与现有审计/投影语义，扩展其参数与结果 `meta.harnessExternal` 携带结构化事实；在 harness 客户端注册 keyed toolview `harness_external`，用 `@deepseek-ai/dsh-client-ui-primitives/client` 的原生 `TerminalBlock`、`DiffBlock`、`ReadBlock`/`SearchBlock`、`CodeBlock` 等原语绘制；右侧面板继续通过既有 `sessionPanelActivities` 与原生 item 插槽（details/content）增强。
- 方案 B（放弃）：把外部工具伪装成 `bash`/`read` 等原生 wire name 直接走原生 toolview。丢失引擎身份与合成调用语义，参数形状不完全兼容，后续宿主映射变更易碎。
- 方案 C（放弃）：修改宿主或复制宿主 toolview/chat 源码。侵入公共接口、构建产物与升级路径，违反最小改动。

## 范围
- 共享协议：`harness/src/types.ts`（工具事件细节）、`harness/src/preferences.ts`（EngineTool/HarnessSubagent/EngineProcessStatus）、`harness/src/native-tools.ts`、`harness/src/engine.ts`。
- 适配器：`harness-engine-codex`、`harness-engine-claude`、`harness-engine-acp`、`harness-engine-pi` 的工具事件与子代理元数据；不改引擎驱动协议。
- 客户端：`harness/src/client/external-tool-model.ts`、`ExternalToolCard.tsx` 及 CSS、注册 `tool.call.toolview`；`harness/src/client/processes.ts` 与 ProcessDetails 组件/CSS、注册活动 details/content 插槽；locale 文案。
- 测试：各包既有 spec + 新增客户端/主插件/适配器回归测试。

## 非目标
- 不替换/翻译引擎自身命令行工具为宿主的 MCP 工具，不改变 dsh.* 原生工具调用记录与展示。
- 不伪造引擎没有的能力：无差异、无退出码、无子代理时不显示假数据；缺失时诚实降级到通用结构化卡片/行。
- 不修改桌面端 asar、不覆盖工作区外已安装 profile（需用户另行确认）。

## 共享协议
### 工具事件 `HarnessEngineEvent` (kind: 'tool')
保持 `callId/title/toolKind/status` 兼容；新增可选 `detail?: HarnessEngineToolDetail`：
- `name?: string` 引擎原始工具名；
- `input?: unknown` JSON-safe 调用输入（引擎原始 args/rawInput）；
- `output?: string` 结果文本；`rawOutput?: unknown` 结构化原始结果；
- `exitCode?: number`、`signal?: string`；
- `diffs?: { path: string; oldText: string | null; newText: string }[]`；
- `locations?: { path: string; line?: number }[]`；
- `description?: string` 简短人类描述/摘要；`error?: string` 错误摘要。
适配器在每次状态事件提供当前已知的完整 detail 快照（至少结束事件同时带上 input + output/diff/exitCode）；不得包含引擎私有推理或未要求保留的子代理 prompt。失败的编辑/写入不输出 diffs（未实际应用的请求参数或 structuredPatch 不得呈现为已应用变更）；MCP/动态工具的结构化结果中的图片/音频 base64 或 data URL 二进制载荷须替换为不含原文的占位摘要。已是 completed/failed 的工具，其迟到或降级更新在同一轮内被忽略，不得重新打开或降级。

### 合成调用与结果
`beginExternalTool(session, engine, tool)` 继续写 `harness_external`：
- 基础参数保持 `{action, engine, kind?}`（无 detail 时字节兼容既有测试）；有 detail 时追加可选 `tool`(=detail.name)、`input`、`description`、`engineName`。
- 参数 JSON.stringify 必须安全（去除循环/BigInt/undefined）；input 限制在约 24KB 内、字符串与数组有界并标截断标记。
- `finish(status, detail?)`：完成/失败时追加 `tool/result`（一次）。有用真实输出时 content 文本为真实 `output`（无输出时可保留原占位文案）；`isError = status==='failed'`；`meta.harnessExternal = { detail }` 保存最终 detail（JSON-safe、有界：output/rawOutput 约 32KB）。
- 中间非终态更新仅更新内存中的活动状态与待写 result 详情，不重复追加 tool/result；轮次结束仍关闭所有未完成卡片。

### 实时状态
`EngineTool` 保持 id/title/status，新增可选 `name/kind/summary/startedAt/finishedAt/exitCode/error/outputPreview/diffs`（outputPreview 有界 ≤ 约 4000 字符并保留头尾；diffs 实时最多 8 条、每条 old/new ≤ 约 3000 字符）。`processStatus` 返回实时完整字段；写入持久化 `plugin:harness/turn` 的 tools 仍只含 `{id,title,status}`，避免会话日志膨胀。
`HarnessSubagent` 新增可选 `role/model/tokens/parentId/lastActivity/background`，已有 `startedAt/finishedAt/durationMs` 若已有保持；`startedAt/finishedAt` 为 epoch ms，`durationMs` 由适配器或派生。`HarnessSubagent` 可含引擎标识由主插件补充，不要求适配器填 engine。
`EngineProcessStatus` 新增可选 `engineName/provider/model/reasoningEffort/startedAt/lastActiveAt/turnTokens/turnDurationMs`。`engine.ts` 维护本轮开始时间、最近事件时间、本轮 token 总数（usage 事件累计 input+output，开始新一轮归零）与最近结束轮次的 duration/tokens；`busy` 期间 `startedAt` 为本轮开始，否则 `startedAt/lastActiveAt` 反映最近活动；进程状态同时返回进行中与最近工具（上限 64，展示端取最近 8 条）。

### 右侧面板条目
`processes.ts` 通过 `sessionPanelActivities.register` 注册 `harness-agents`（order 205，标题 子智能体）与 `harness-process`（order 305，标题 后台任务），并为两个 id 注册 icon、hover `activity.item.details`、展开 `activity.item.content` keyed 插槽。条目字段：
- 子代理：`id/text/status/time/details{title,statusText,description,usage{tokens,durationMs}}/action:{kind:'expand'}`；运行中/等待/完成/失败/停止映射保留；description 含引擎、角色、模型、当前活动、后台/来源（有值才显示）；tokens/duration 仅真实可用时传入。
- 进程：`id='process'`，状态 busy 或 children>0 时 running，否则 inactive；`text` 含引擎名与忙碌时当前工具（或子进程数）；`time` 用 startedAt/lastActiveAt；`action:{kind:'expand'}`；仅活跃时 `onStop`（沿用 RPC stop）；`details` 标题/状态文本/描述（引擎、模型/provider、当前工具摘要、子进程数、上下文用量、模式、计划）与真实 usage。
- hover details 插槽：引擎/模型/状态、当前/最近工具的活动列表（状态图标、名称、摘要、退出码/耗时）、计划/上下文或子代理元数据；无数据不渲染。
- 展开 content 插槽：原生风格详情面板，展示最近工具的状态、摘要、输出预览、真实退出码与真实差异（有 diffs 时用 DiffBlock，execute 用 TerminalBlock）；子代理显示角色/模型/状态/时长/tokens/最近活动。空闲/未绑定/无子代理时渲染空或最小占位，不崩溃。

## 验收标准（AC）
- AC-1 结构透传：四个适配器对各自真实事件生成含结构化 detail 的 tool 事件；覆盖 Codex commandExecution(命令/cwd/聚合输出/退出码)、fileChange(diff/changes)、mcpToolCall(arguments/result)；Claude tool_use input + tool_result 文本/结构化输出/错误/diff；ACP rawInput/rawOutput/content(text/diff/terminal)/locations；Pi start args + end result/details/isError + update 部分输出。自动化测试断言字段存在且非私有。
- AC-2 外部工具卡：合成工具调用参数包含 action/engine/tool/input 等，结果写入真实输出与 `meta.harnessExternal`；无 detail 的旧行为与 dsh.* 原生工具保留不变；`finish` 幂等且轮次结束关闭卡片。
- AC-3 工具卡渲染：注册 keyed toolview `harness_external`；客户端组件测试覆盖 execute（TerminalBlock 命令/输出/退出码/运行中）、edit/write（DiffBlock 差异）、read（有真实 totalLines 时保留窗口提示）、search、web、generic/未知工具；展示引擎徽标、状态、耗时、错误；可展开查看原始输入/输出；缺字段/长文本/非 JSON 参数/无 meta 时诚实降级；运行中显示进行态；失败编辑不合成或展示已应用 diff/增删统计。
- AC-4 右侧条目：processes 单元测试断言两个 section 的条目字段（time/details/usage/action/onStop 仅活跃）、子代理状态映射与进程 running/inactive/children 切换、文本中当前工具摘要。
- AC-5 右侧详情 UI：组件测试覆盖进程 hover 详情、展开面板（工具列表/输出/差异/退出码/计划/上下文/模式）与子代理详情；空状态安全；复用原生 primitives 样式 token。
- AC-6 构建与回归：相关包测试与全量 `npm test` 通过；`npm run build` 成功并更新 `harness/lib` 客户端产物；`npm run verify:client -- --app "D:\02_AI_Tools\DeepSeekHarness\resources\app.asar\dsh"` 通过；真实 `harness` 客户端 bundle 注册新插槽且无新增外部依赖；既有未提交改动完整保留；无硬编码凭据。
- AC-7 独立验收：review_agent 依据本规格与 AC 重跑检查，首行 VERDICT；阻塞修复，未验证项在交付报告标明。

## 约束
- 保留工作区已有大量未提交改动；不 reset/checkout 覆盖；不触碰工作区外文件；不杀进程/不重启桌面端。
- 只使用现有依赖（`@deepseek-ai/dsh-client-ui-primitives/client` 等已链接包）；客户端注册遵循现有 `locale: NS` 与 slots 用法；保持宿主 rc.2/rc.5 兼容（既有插槽与 primitives API 已确认一致）。
- 子代理隐私：Codex 不保留 prompt/reply；Claude 不存 prompt/description/summary 原文；只保留角色/模型/时间等元数据。

## 风险与回滚
- 真实桌面端运行 rc.5，而本地构建基于 rc.2；仅使用两边一致的公开插槽/primitives，最终以 rc.5 验收脚本校验构建产物可加载。
- 工具输入/输出可能很大或含敏感内容：合成参数与结果做大小上限与深拷贝；不自动写日志。
- 未安装到 profile 前真实 GUI 行为不改变：交付时说明需用户批准安装并刷新/重启；可回退为重新安装旧 tgz 或使用未改动的构建前快照。
