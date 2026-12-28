# 外部引擎原生体验对齐 v2：思考/过程呈现与会话面板契约

> 状态：契约完成（基于 rc.5 只读取证 + 工作区现状核对；未实现任何功能）。
> 证据基线：`D:\12_DevData\dsh-rc5-all-src`（rc.5 原生源码，只读）；`D:\05_Code\dsh-harness-engines`（工作区，行号以当前未提交状态为准）。
> 本文只规定语义契约与验收判定；标注【待实现时验证】的条目不得在实现前当作已证实事实引用。

---

## 1. 原生思考/过程呈现基线（rc.5 已证实）

### 1.1 数据层：会话事件 → Chat 视图节点

原生 Chat 不直接读消息，而是把**持久会话事件**投影为视图节点（`dsh-client-ui-chat/src/client/conversation-nodes/`）：

| 事件（durable，`dsh-session/src/types.ts:282-428`） | 投影产物 | 定义处 |
| --- | --- | --- |
| `step/start {turn, step}` | `assistant-step` 节点开始（id = `"turn:step"`） | `assistant.ts:304-321` |
| `assistant/live-chunk`（仅客户端瞬态，`dsh-api-session-controller/src/client/contract/events.ts:10-23`） | 流式块（text-delta / reasoning-delta / block-start / block-end / usage / finish） | `assistant.ts:322-337` |
| `assistant/message {turn, step, message, stream, usage?, interrupted?}` | 一步的最终块集合（`event-projection.ts:105-122` 把 content 分为 `text/reasoning/image/tool-call/other` 块） | `assistant.ts:173-188, 241-294` |
| `tool/call {turn, step, callId, name, arguments}`、`tool/result {message, error?, meta?}` | 工具行节点 | `tool.ts`（本文未逐行展开，工具卡见 v1 契约） |
| `llm/retry` | 重置该 step 的流式状态 | `assistant.ts:254-256, 313-315` |
| `turn/start` / `turn/end {reason}` | Turn 定位与结束原因（`TurnEndReasonMap`：completed/aborted/blocked/error/max-tokens/interrupted/forked，`types.ts:201-233`） | `turn-process.ts:249-278` |

关键事实：

- **一步 = 一次模型调用 + 它请求的工具执行**（`types.ts:299` 的 `step/start` 注释）；宿主 agent-loop 在每次模型调用前追加 `step/start`（`dsh-agent-loop/src/agent.ts:348`）。
- **"真实 reasoning"** = assistant 消息 content 中的 `reasoning` 类型块（`event-projection.ts:117`）；**中间旁白** = 非最终步 assistant 消息中的 `text` 块；**最终回答** = 最后一个含回复内容、且不含 tool-call 块的 step 的 assistant 消息（`turn-process.ts:157-162` `latestAnswer`：`isFinalAssistant`（`finalNode` 存在）+ `hasAssistantReplyContent`（`contract/assistant-content.ts:9-15`：非 reasoning/tool-call 且 text 非空白）+ 无 tool-call 块）。
- 流式期间 `assistant/live-chunk` 驱动动画，但**一切可见内容必须能仅由 durable 事件重放重建**（`assistant.ts:241-259` `fallbackState` 与 `turn-process.ts:136-149` `fallbackState` 证明历史回放不依赖瞬态事件）。

### 1.2 ReasoningRow（思考行）基线

组件来源：`dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx`（112 行），渲染原语来自 `@deepseek-ai/dsh-client-ui-primitives/client` 的 `DisclosureRow`、`IconThinkOutlineRegular`、`TextShimmer`（`ReasoningRow.tsx:3`）。

- **DOM/aria/data 状态**（`ReasoningRow.tsx:86-94`）：根 `div.css.root` 携带
  - `data-variant="think"`（常量）
  - `data-state="running" | "ok"`（流式尾部 vs 已定稿）
  - `data-expanded`（仅展开时存在）
  - `data-preview`（折叠摘要可见时存在）
  - 运行中额外渲染视觉隐藏的 `row.running` 文案（`:94`）。
- **默认折叠、独立展开**：`useDisclosure` 初始 `expanded=false`（`use-disclosure.ts:11-21`）；`expandOnRowClick`（`ReasoningRow.tsx:104`）；每个 reasoning 块是**独立** disclosure（`AssistantMarkdown.tsx:100-109` 按 block 索引 key）。
- **折叠摘要**：运行中取"最近完成段落首行"（`latestCompletedParagraphFirstLine`，`ReasoningRow.tsx:17-33, 64`），静止取首行（`firstLine`）；`**` 标记被去除（`:65`）；摘要经 `TextShimmer` 渲染（`:73`）。
- **运行中 shimmer**：摘要文字用 `TextShimmer`；流式摘要尾部 48px 渐隐 mask（`ReasoningRow.module.css:59-61`）；`data-streaming` 切换省略号为 clip（`:63-66`）。
- **展开正文**：经标准 Body Slot `conversation.chat.reasoning.body` 渲染，默认工厂为 `ReasoningContent` → `MarkdownText variant="compact"`（`ReasoningContent.tsx:14-17, 24-26`）；正文缩进 `padding-left: calc(22px + delta)`（`ReasoningRow.module.css:73-77`）；展开时 disclosure header sticky（`:17-22`）；折叠态根高度固定 24px（`:6-9`）。
- **正文与思考的分界规则**：
  - 同一 assistant 消息内，`reasoning` 块渲染为独立 Think 行、`text` 块渲染为正文 Markdown（`AssistantMarkdown.tsx:84-97`）；空 reasoning 块跳过（`:99`）。
  - 只有 reasoning 块参与 `groupPart='reasoning'`（并入步骤过程列），只有含回复内容的消息产生 `groupPart='response'` 行（`process-groups.ts:156-163`；`hasAssistantReplyContent` 判定）。
  - `<signature>…</signature>` 前缀的 reasoning 文本被剥离后按普通思考显示（`reasoning-text.ts:8-25`）。
- **展示策略**（`presentation-policy.ts:27-60`）：`settledReasoningPreview` 决定已定稿思考行是否在折叠时显示首行预览（standard/detailed/verbose 开、compact 关，`ReasoningRow.tsx:66-67`）；默认视图模式 `detailed`、`DEFAULT_FOLDED_REPLIES='all'`（`chat-settings.ts:33,55`）。

### 1.3 TurnProcess（整轮"工作过程"折叠控制）

定义：`conversation-nodes/turn-process.ts` + `contract/turn-process.ts`。每 Turn 一份 `TurnProcessSpec`（`contract/turn-process.ts:4-18`）：

```
turn, controlAnchorSeq, processStartSeq, answerAnchorSeq, answerStep,
inlineReasoning, messageCount, toolCallCount, subagentCount
```

由事件累积推导（`turn-process.ts:210-246` `updateProcessState`）：

- 过程证据：可见 assistant 事件（非空 text/reasoning 增量或非空消息块）记 `assistant` 证据（携带 step）；`tool/call`、`tool/result(append)`、`llm/retry` 记 `other` 证据（`:74-89`）。
- `assistantStartByStep[step]` = 该 step 首个可见 assistant 事件的 seq；`otherStartSeq` = 首个工具/重试证据 seq。
- `latestAnswer(turn)`：最后一步的 `assistant-step` 数据，需 `finalNode` 存在、有回复内容、且**无 tool-call 块**；否则 answer = null（`:157-162`）。
- `processSpec`（`:164-208`）：
  - answer = null：`answerStep=null, inlineReasoning=false, processStartSeq=controlAnchorSeq`。
  - answer 存在：`inlineReasoning = answer.blocks 含非空 reasoning 块`；`answerStep = answer.step`；`processStartSeq = turn.start.seq ?? min(otherStartSeq, earlierAssistantSeq)`；`answerAnchorSeq = answer.finalNode.seq`。
- 控制节点：`turn-process` 视图节点锚在 `controlAnchorSeq + CHAT_SYNTHETIC_SEQ_OFFSETS.processControl(-0.1)`、`groupTree='turn'`（`:318-341`；偏移表 `common.ts:15-21`）。
- 渲染（`TurnProcessNodeView.tsx:34-59`）：`<button>` 携带 `data-turn-process={turn}`、`data-turn-process-messages`、`data-turn-process-tool-calls`、`data-turn-process-subagents`、`data-open`、`aria-expanded`（无内容时省略）、`disabled={!canCollapse}`；标签取"工作 X 秒 / 已停止 / 失败 / 工作了"，时长 = `turn.end.time - turn.start.time`（≥1s），停止/失败替换时长（`:20-33`）；无障碍播报 `role="status" aria-live="polite"`（`:36`）。
- **永远展开**（不可折叠）：Turn 仍 open、或 `turn.end.reason ∈ {aborted, interrupted, error}`（`contract/turn-process.ts:53-58`；`TurnProcessNodeView.tsx:19`）。
- **折叠时谁被隐藏**（`ChatNodeSeat.tsx`）：
  - `processMember` = 非回复行、不在 `turn` 层之上、`anchorSeq >= processStartSeq` 且（活轮次 / 无 answer / `anchorSeq < answerAnchorSeq` / 是 answerStep 的 reasoning 行）（`:86-92`）。
  - `replyRow` = 默认策略 `foldedReplies='all'` 时，含回复内容的 response 行**始终可见**（`:82-85`）；`foldedReplies='final'` 时只有最终回答行可见，其余整行隐藏为过程。
  - `processHidden` 折叠时经由 viewport 注入的 `useGroupAction(processHidden, reveal)` 给行元素加 `hidden` 属性并播放折叠动画（`:118-134`；`flow-motion.ts:106-108`），同时标记 `data-turn-process-member` / `data-turn-process-hidden`（`:162-175`）。
  - **最终回答内部的 reasoning**（`inlineReasoning=true`）由 `AssistantNodeView.reasoningHidden`（`AssistantNodeView.tsx:40-47`）经 `ProcessReasoning` 包裹 `data-turn-process-inline` 隐藏（`AssistantMarkdown.tsx:161-169`、`AssistantMarkdown.module.css:58`）。
  - 折叠状态存储：每 Session 视图 store `turnProcesses[]`，按 `(turn, answerStep)` 记忆 `collapsed`（`stores.ts:36-62`）；**手动选择优先**；无手动记录时，最新完成 Turn 保持展开直到下一次输入，更早的 Turn 默认折叠（`turnProcessOpen` 的 `defaultOpen` = bottom seat 的 deferCollapse）。
- **hasContent 判定**（`ChatNodeSeat.tsx:106-109`）：`inlineReasoning` 或（`'all'` 策略下 `hasNonReplyProcess` / 否则 `hasExternalProcess`）才显示可折叠控制；无过程内容的 Turn 控制钮 disabled（`TurnProcessNodeView.tsx:19`）。

### 1.4 步骤过程分组（step-process）

- 同 Turn 内、非回复行的节点按顺序组成过程组，组头按钮显示活动图标 + shimmer 标题 + 细节（`ChatGroupSeat.tsx:96-134`；`data-step-process`、`data-process-activity`、`aria-expanded`、`aria-controls`）。
- 分组策略 `stepGrouping: 'collapsed' | 'history' | 'none'`：compact/standard 全部折叠分组，detailed 仅历史 Turn 分组（活 Turn 平铺），verbose 不分组（`presentation-policy.ts:27-60`；`step-process.ts:14-25`）。
- 关闭的组标题由类别计数合成（如"读取并搜索…"，`step-process.ts:33-50`）；运行中显示当前活动 + `liveProcessDetail` 细节；标题最短驻留 150ms 防闪烁（`ChatGroupSeat.tsx:28, 63-86`）。
- 组体可滚动，带上下渐隐与底栏（`ChatGroupSeat.tsx:179-212`）。
- 一个 `assistant-step` 节点拆两行：reasoning 行并入步骤过程列，reply 行独立在外（`process-groups.ts:156-163`）。

### 1.5 必须由真实原生渲染器完成、禁止自定义 CSS 仿制的清单

以下效果全部依赖原生组件与其 viewport 钩子（`useGroupAction`/`useGroupHeaderAction`/`hidden` 属性/flow-motion 折叠时钟），**任何插件侧手写折叠样式都是仿制品，明确禁止**：

1. ReasoningRow 的 disclosure（`DisclosureRow` + `TextShimmer` + `conversation.chat.reasoning.body` Slot）；
2. `turn-process` 控制钮（`TurnProcessNodeView`）及其 `aria-expanded`/`data-*`/disabled 语义；
3. 整轮折叠的行隐藏（`hidden` 属性 + motion）与"仅最终回答可见/回复保留"判定（`ChatNodeSeat`）；
4. step-process 组头/组体（`ChatGroupSeat`）；
5. `data-turn-process-inline` 的最终回答内 reasoning 隐藏（`AssistantNodeView` + `AssistantMarkdown`）。

Harness 的唯一正确姿势：**让 durable 事件流符合 1.1 的文法**，由原生投影器生成上述节点；或（面板侧）只使用原生公开 slots 注入数据，不复制渲染代码。

---

## 2. 当前 Harness 与原生偏差（文件行号证据）

### 2.1 一轮引擎回合 = 一个 DSH step（结构性偏差）

- Harness 以 `LlmAdapter` 接入宿主（`harness/src/engine.ts:352-355` `EngineRoute.adapter`），宿主 agent-loop 对每次模型调用只写一对 `step/start`/`step/end`（`dsh-agent-loop/src/agent.ts:348`）。外部引擎**一整轮**（含多段推理、多组工具）被聚合为一次"模型调用"：`TurnWriter` 把全程 text/reasoning 事件合并流式块（`engine.ts:230-308`），结算为**单条** `assistant/message`。
- 引擎内部回合证据 `HarnessEngineEvent kind:'step'`（`harness/src/types.ts:260-273`）只被写成 `plugin:harness/step` 插件记录用于统计（`engine.ts:594-605`），不产生 DSH step 边界。
- 工具观察写进当前唯一打开的 step（`native-tools.ts:13-14, 39-47` `steps` WeakMap + `trackStep`）。用户日志中"turn=1、step=1、17 次 `harness_external` 调用同 step、最终消息 14 reasoning + 14 text 交错"即此机制的直接结果（核实成立）。

### 2.2 reasoning 与中间旁白 text 的区别（现状被抹掉）

- 四个适配器都已区分：模型思考流 → `kind:'reasoning'`（ACP `conversation.ts:632`（thought_update）、Claude `:1397,1435`、Codex `:717,769`、Pi `:841`），可见回答 → `kind:'text'`。
- 但两类的**最终载体**同为一体：`TurnWriter.append`（`engine.ts:287-299`）只按"相邻同类合并"切块，工具事件不切块（`engine.ts:247-249` 仅置 `toolOutput`）。于是中间轮的旁白 text（引擎在工具调用之间输出的说明文字）与最终回答 text 落进同一条消息的相邻 text 块。
- 原生中这两类内容在**不同的 assistant 消息（不同 step）**里：中间旁白是更早 step 的消息行（过程成员，随折叠隐藏或按 `foldedReplies` 保留），最终回答是 `answerStep` 的消息行。现状把这一分界折叠进了单条消息，渲染器无从区分。

### 2.3 偏差后果（可观察）

| 原生行为 | Harness 现状 | 根因 |
| --- | --- | --- |
| reasoning 块渲染为原生 ReasoningRow（可折叠、shimmer） | 已成立（块类型正确传导，`event-projection.ts:117`），样式应与原生一致 | 无（保留） |
| 折叠 Turn 后仅剩最终回答（+默认保留的回复行） | reasoning 块可被 `inlineReasoning` 隐藏，但**旁白 text 块永远可见**，与最终正文混排 | 旁白与正文同处一条消息，`AssistantNodeView.reasoningHidden` 只作用于 reasoning 块（`AssistantNodeView.tsx:40-47`），单消息内无 text 折叠机制 |
| 多步 Turn 的每步独立消息行、独立过程组 | 全部 17 次工具调用与全部文本在一个 step、一个过程组 | 2.1 |
| `messageCount` 统计"最终回答前的回复条数" | 恒为 0（唯一消息即 answer，`turn-process.ts:169-176` 过滤 `step < answer.step` 无 Earlier 步） | 2.1 |
| 中间旁白参与 `hasNonReplyProcess` → 显示折叠控制 | 控制钮仅因 inlineReasoning/tool 行而有内容；`'final'` 策略下"仅最终回答"不可达 | 2.1/2.2 |
| 每步 usage/时长进 `assistant-step.timing` | 仅整轮 usage（`TurnWriter` 聚合，`engine.ts:608-620`） | 2.1 |

### 2.4 面板偏差

- 子智能体仅是元数据行：`processes.ts:275-297` 把 `HarnessSubagent`（`preferences.ts:5-24`）投影为 `action:{kind:'expand'}` 的活动项（展开自定义详情面板），**不可跳转**；原生 `dsh-client-ui-subagent` 的条目是 `goto`（打开真实子会话）或 external 静态行。
- 自建 section 与原生平行：`harness-agents`（order 205）、`harness-process`（order 305，uncounted）（`processes.ts:402-439`）；原生 `subagents` 在 200（`dsh-client-ui-subagent/src/client/index.ts:73-74`）。
- 环境区（分支/本地变更）Harness 未参与——但这是宿主级通用能力（见 3.2），本就应自动可用，属于"只需验证"而非 Harness 缺口。

---

## 3. 右侧会话面板基线（rc.5 已证实）

### 3.1 面板结构

- 面板由两部分组成：内建 Environment 区 + 各插件注册的 activity 区。Section 与行皆为公开 slots：`conversation.session.panel.section`（列表）、`conversation.session.panel.environment.row`（列表）、`...activity.item.{status,details,content,actions}`、`...activity.icon`（`dsh-client-ui-session-panel/src/client/slots.ts:16-109`）。
- Environment 区只是行出口：`EnvironmentSection.tsx:12-14` 渲染 `conversation.session.panel.environment.row` 行集合，无行则整区隐藏。
- 活动条目结构：`SessionPanelActivityItem`（`activities.ts:65-113`）：`id/status/text/time?/action?/contextMenu?/onStop?/details?/weight?`；`action` 二选一：`{kind:'expand'}`（展开 `item.content` 抽屉）或 `{kind:'goto', onClick}`（导航并关闭 overlay）（`:29-37`）；status 七态（`:12-27`）；`time` 缺省时 hub 以首次观察时刻兜底（`:269-299`）。
- 活动注册经 `sessionPanelActivities.register`，重复 id 抛错（`:352-378`）；仅当面板/toggle 持有 Session 时才被观察（`:387-410`）。

### 3.2 分支 / 项目目录 / 本地变更的真实数据来源（forge，宿主级通用）

- **项目目录行**（内建 `ProjectRow.tsx:21-35`）：`workingDirectory` 投影 → Session 列表 `byId[sessionId].cwd` → 所在 Workspace 路径，三者取首个可用；宿主 home 缩写为 `~`；点击/菜单开目录上下文菜单（target `{kind:'directory', value:{sessionId, path}}`）。
- **checkout/分支行 + 本地变更行**（forge 插件 `dsh-experimental-client-ui-forge/src/client/EnvironmentRows.tsx`）：
  - 数据来自 Host 流 API `forgePanel.follow(session)`（宿主目录 `dsh-cordis-host-runner/src/api-catalog.ts:2012-2022`）：*"inspects the checkout of **its current directory** using **the Session's permissions and execution world**"*——按 Session cwd、以该 Session 的权限与执行世界做 git 检查、识别 upstream/origin 代码宿主、探测登录、轮询该 Session 绑定的变更请求。**没有引擎绑定条件**：任何 Session（含外部引擎会话）自动适用。
  - `ForgePanelState`（`dsh-experimental-client-ui-forge/src/types.ts:322-340`）：`directory / checkout / repository? / readiness? / changeRequests / worktree / local?`；`ForgeCheckoutState = pending | none | failed(message) | ready{root, branch, linked, commit}`（`types.ts:24-30`）。
  - CheckoutRow（`EnvironmentRows.tsx:71-149`）：面板挂载/窗口聚焦即 `refreshIfStale`（`:79-88`）；`state=null`（首检未完成）返回 null；`checkoutLabel` 为 undefined 且非 failed → 返回 null（`:89-102`）；git 失败 → 警告行 + `ReasonButton` 展示原因；missing worktree → Restore 按钮。
  - LocalChangesRow（`:197-269`）：仅 `checkout.state==='ready'` 显示；统计 `local.files` 的增删行数（0 也显示）；菜单提供查看本地变更 / 创建变更请求（有开放 CR 时隐藏创建项）。
  - ConnectionRow（`:172-187`）：流断开 → `role="status"` 警告行 + Retry；流仅在有订阅者时打开，页面隐藏 30s 后暂停（`source.ts:112-205`）。
  - 变更请求绑定由 `dsh-experimental-forge-session` 从 push 结果/插件记录折叠（`dsh-experimental-forge-session/src/index.ts:54-56, 226-241`），同样按 Session 通用。
- **非 Git 目录预期**：`checkout.state='none'` → CheckoutRow/LocalChangesRow 都不渲染（无行无区），**不显示错误**；仅 git 执行失败（`'failed'`）显示警告行。项目目录行不依赖 Git，任何 cwd 都显示。

### 3.3 原生子智能体列表：数据结构、可点击条件、打开服务

**数据结构**（父会话 durable 投影）：

- 事件：父会话上的 `subagent/catalog`（`dsh-subagent/src/catalog.ts:46-54`），v3 载荷 `{version:3, childId, childCreatedAt, mode:'continuable'|'external', label, name}`（`:32-44`；continuable 的 label 必填，external 的 label 可选；`name` 为兄弟间唯一代理名）。写入函数：`establishCatalogChild(parent, child, descriptor, name)`（`:149-163`，需真实子 Session 元数据）、`establishExternalCatalogChild(parent, childId, label, name)`（`:172-181`，无本地子会话的外部执行）。子会话自身另有 `subagent/descriptor` 事件（known-event-types.ts:64）。
- 投影 `subagentCatalog: SubagentCatalogEntry[]`（`dsh-subagent/src/projection-types.ts:35-43`）：`{id, createdAt} & (mode + label? + name?)`；另有 `subagentTiming`（`settledMs / active{since,through}? / lastTurnCompleted? / lastTurnEndedAt?`，`:46-66`）与 `subagent` 身份（`:74-112`）。
- 客户端目录树/扁平活动由 `dsh-client-ui-subagent` 从 `sessions.list` 的投影快照派生（`SubagentCatalog.tsx:563-582`），并在面板注册 activity `id:'subagents'`、order 200（`index.ts:70-117`）。

**可点击条件**（`SubagentCatalog.tsx`）：

- 行点击 `open()`：`mode==='external'` 直接 return（`:316-318`），treeitem `tabIndex=-1` + `aria-disabled`（`:345-357`）——**external 条目天然不可跳转**。
- 可跳转的条目 = mode `continuable`（或 `unknown`/`one-shot`，但后两者打开后只读）。
- 分支展开仅当子目录已有条目且无 migration-required（`canExpandCatalog`，`:177-181`）。
- 完成/运行状态：running = `sessionStatus` 或列表 `running`（`:462-464`）；done = 子会话最后关闭轮次正常完成（`:194-201`）。

**打开子会话的公开客户端服务**（`index.ts:82-90, 121-126`）：

- 主视图：`ctx.uiWorkspace.openSession(address)`；`SubagentAddress = {parentSessionId, childSessionId, mode: 'one-shot'|'continuable'|'unknown'}`（`dsh-subagent/src/control-types.ts:63-75`）。
- 侧栏：`ctx.sidebarRight.openResource(subagentChatAddress(address), {kind:'subagentchat', preferNewPane:true})`；地址 `dsh-resource://subagentchat/session/<childId>?parent=<parentId>&mode=<mode>`（`sidebar-chat/index.tsx:21-24, 54-60`）。
- 资源供给：`sessions.retain(address, {source:'sidebarChat', facets:{conversation:true}})`（`:113-129`）；子会话界面 = 嵌入式 Conversation（`conversation.content variant:'embedded'`，`:240-256`），标签页标题取 `subagent.label ?? displayTitle ?? id`（`:295-301`）。
- 目录数据刷新：`ctx.sessions.refreshProjections(parentSessionId)` + 逐子刷新（`index.ts:132-144`）。

**只读与返回**：

- 只读：子会话 composer 被高优先级（-10）插槽接管，`mode ∈ {one-shot, unknown}` 时渲染 `role="status"` 的只读说明（`index.ts:47-53, 174-182`；`SubagentReadOnlyComposer.tsx:19-31`）。continuable 子会话可续聊（`SubagentPromptRequest`，control-types.ts:78-92）。
- 返回：主视图经会话头 lineage 插槽 `conversation.session.header.lineage`（`SubagentHeaderLineage.tsx`，含 `openChild/openChildAside/prepareCatalog` 注入，`index.ts:166-173`）逐级返回父会话；侧栏直接关闭 pane。

### 3.4 "原生已有，只需验证" vs "必须由 Harness 新增"

| 能力 | 分类 | 说明 |
| --- | --- | --- |
| 项目目录行、checkout/分支/本地变更/变更请求行 | 原生已有，只需验证 | forgePanel 按 Session cwd 通用，外部引擎会话只要 header.cwd 正常即自动获得；Git 外目录静默无行 |
| 活动条目结构 / goto 语义 / island | 原生已有，只需验证 | `sessionPanelActivities` 与 slots 为公开面 |
| 子智能体"列表展示" | 原生已有，只需验证 | external 条目列为静态行是原生既定行为 |
| 子智能体"点击进入真实子会话" | **必须由 Harness 新增** | 需要 durable 子 Session（header `parentSession` + `origin:'subagent'`，`dsh-session/src/types.ts:112-147`）+ 父会话 `subagent/catalog` 事件 + 将 `HarnessSubagent` 条目映射为 goto；external 模式永远不可点击，故"可点击"只能靠真实子会话 |
| 过程/思考原生折叠（第 1、2 节） | **必须由 Harness 新增** | 见第 4 节事件文法 |

---

## 4. T1 宿主核心与 T2–T5 适配器的可执行语义契约

以下文法全部由 rc.5 源码证实（引用见各条）；**实现机制**层面凡 rc.5 不能直接证实的均已标注【待实现时验证】。契约不规定任何未经源码证实的 DSH API。

### 4.1 目标事件文法（durable，external 引擎一轮的记录形状）

一轮外部引擎回合（engine turn）在 DSH 会话日志中应呈现为与原生多步 Turn 等价的记录序列（`turn` 复用宿主已开的 Turn）：

```
step/start {turn, step=i}                      # 每个引擎内部"模型请求"一个 step
  assistant/live-chunk …（仅客户端瞬态，可选增强）
  [synthetic] assistant/message（工具广播, stream:[]）   # 每个工具观察前
  tool/call {turn, step=i, callId, name, arguments}
  tool/result {turn, step=i, message, error?, meta?}
  assistant/message {turn, step=i, message.content=该轮 text/reasoning 块, stream, usage?}
step/end {turn, step=i}
…（下一引擎回合 step=i+1）
turn/end {turn, reason}                        # 宿主 loop 或 T1 收尾
```

必填/可选字段（全部为 rc.5 事件类型既有字段）：

- `step/start|step/end`：`turn, step` 必填（types.ts:299-302）。
- `assistant/message`：`turn, step, message, stream` 必填；`usage?`、`interrupted?: true` 可选；surface 必须为 `append`（types.ts:341-349）。`message.content` 块顺序即渲染顺序；`reasoning` 块必须整段（可含多段落）。
- `tool/call`：`turn, step, callId, name, arguments` 必填；`arguments` 为模型/引擎原始 JSON 字符串（types.ts:361）。配对 `tool/result` 的 `message.callId` 必须一致。
- `tool/result`：`message` 必填；`error?{name, code, reason?}` 仅在 `isError:true` 时允许；`meta?` 必须 JSON 可序列化（types.ts:375-385）。
- 合成广播消息必须**先于**其 `tool/call` 追加（native-tools.ts:69 注释为宿主生命周期要求，维持现状）。
- `reason` 取值仅用 TurnEndReasonMap 已知变体；未知情况映射 `completed`（正常）或 `error`（失败），不得发明新变体（merge-extensible 但 UI 仅识别已知 reason，`TurnProcessNodeView.tsx:20-33`）。

### 4.2 reasoning / 中间旁白 / 最终回答 / 步骤边界 的标记规则

T2–T5 适配器输出流（`HarnessEngineEvent`）必须按以下语义分类；T1 据此落块/落步：

1. **reasoning**：引擎自身的模型思考流 → `kind:'reasoning'`（现状保持）。渲染为原生 ReasoningRow。
2. **中间旁白（narration）**：引擎在工具调用之间输出的可见说明文本（CLI 阶段描述、工具间总结、"正在读取…"等）。规则：**每段旁白必须终止于其所属引擎回合的 `assistant/message`**，且该回合之后伴随工具观察（即该 step 的消息可含 tool-call 广播或后随 tool/call）；不得把旁白并入最终回答的 step。若引擎不能区分旁白与回答，默认按旁白处理（跟随下一工具调用），只有**回合结束且无后续工具**的文本才是最终回答。
   **v2.1 修订（用户决策 1A；仅 T2 ACP 适配器，覆盖旧"旁白绝不改写为 reasoning"规则）**：ZCode 类智能体把思考式工作笔记经 **message 通道**下发（`agent_message` 运行被后续工具打断，即 `AcpTurnNarrative` 分类为 `commentary` 的段），渲染为正文文本正是"思考过程混入回答正文"的症状。因此 ACP 投影层（`conversation.ts` `narrativeEvent`）把 `commentary` 段改以 `kind:'reasoning'` 发出，折叠进思考块；宿主 `RoundWriter.append`（`engine-stream.ts:76-88`）按类型续块，相邻 thought+commentary 合并为同一连贯 reasoning 块，不产生碎块。**最终回答（settle 时仍开着的 run）永远保持 `kind:'text'` + `phase:'answer'`，绝不折叠**；回合边界语义不变（`engine-stream.ts:288-367` 对 `text`/`reasoning` 事件走同一分支）。协议分类保持不变（仍按协议顺序区分 reasoning/commentary/answer），改变仅在投影。Codex / Claude Code 等能精确识别旁白的适配器维持 `phase:'commentary'` 文本不变。
3. **最终回答**：`latestAnswer` 判定所要求的形状——最后一个**含回复内容、无 tool-call 块**的 step 的消息（`turn-process.ts:157-162`）。契约：正常完成的一轮，其最后引擎回合必须满足此形状；最终回答 step 内**不得**再追加 `harness_external` 工具观察（若有，answer 退化为 null，折叠控制失效——这是禁止项）。
4. **步骤边界**：一个引擎内部"模型请求"（engine round）= 一个 DSH step。适配器已有 `kind:'step'` 事件（`types.ts:260-273`：startedAt/firstTokenAt/completedAt/usage），契约要求其 `completedAt` 语义 = 该回合工具观察全部落定后、下一回合开始前；T1 必须在此边界产生 `step/end`+下一 `step/start`。
5. **单步引擎**（整轮只有一个模型请求，无中间旁白）：退化为单 step，等价现状，不违反契约。

### 4.3 工具观察记录契约（维持 v1 并收紧）

- 继续使用合成名 `harness_external` + `meta.harnessExternal.detail`（`native-tools.ts:233-279`），落位改为**所属引擎回合的 step**（现状 `steps.get(session)` 恰好满足，前提是 4.2.4 的边界由 T1 推进后同步更新 trackStep）。
- 每个工具观察严格配对：广播消息 → `tool/call` → `tool/result`（一次）；`finish` 幂等（现状 `closed` 标志保留）；中断时 T1 以 failed 收尾所有未闭卡（现状 `engine.ts:687-694` 保留）。
- 私有内容红线：`detail` 不得包含引擎私有推理原文、子代理 prompt/reply、未脱敏凭据（v1 契约第"共享协议"节 + `sanitizeToolDetail` 现状）。

### 4.4 失败 / 取消 / 历史回放 / 刷新恢复

- **失败**：回合异常 → 当前 step 正常落 `assistant/message`（已收到的块）→ `turn/end {reason:'error'}`；TurnProcess 控制钮转"失败"并保持展开（`contract/turn-process.ts:53-58` 原生行为）。适配器 `finish('failed')` 的失败卡片在该 step 内落 isError 结果。
- **取消**：流前缀以 `interrupted:true` 的 `assistant/message` 定稿（types.ts:341-349 原生字段；现状 `TurnWriter finish 'cancelled' → finish reason aborted`，`engine.ts:274-275`）；`turn/end {reason:'aborted', reason.kind 携带 cause}`；控制钮"已停止"。已广播未结算的工具卡片按现状 failed 收尾。
- **历史回放/刷新恢复**：一切可见状态必须**仅由 durable 事件**重建（原生投影两侧 `fallbackState` 均不依赖瞬态事件，1.1）；`assistant/live-chunk` 只允许作为流式增强存在，丢失不造成内容缺失。折叠展开状态是客户端视图态（store `turnProcesses`），刷新后按默认策略重置——这是原生行为，不需要持久化。
- **不重复**：同一回合不得出现两条结算消息；T1 若自行驱动 step 记录，必须保证宿主 loop 的结算路径与之互斥（见 4.8）。

### 4.5 子智能体子会话契约

对每个外部引擎子代理，Harness 需要产出可导航的真实子会话：

| 契约项 | 要求（rc.5 证实面） | 缺失/未知行为 |
| --- | --- | --- |
| 稳定 ID | 子 SessionId；跨重启/刷新不变（同原生） | 无 ID = 不可导航；只能以 external 行展示（原生既定降级） |
| 父会话 | 子 header `parentSession = 父 id`、`origin:'subagent'`（types.ts:112-147）；父追加 `subagent/catalog` v3 `{childId, childCreatedAt, mode, label, name}`（catalog.ts:149-163） | 无 catalog 事件 = 面板/目录树都不可见 |
| 标题 | `label`（continuable 必填）作主标题，`name`（兄弟唯一）作次行；显示名 = `label \|\| summary.title`（SubagentCatalog.tsx:210-231） | label 缺失（one-shot/unknown）→ 以 id 兜底显示 |
| 角色/模型 | **非原生 catalog 字段**：role 仅允许出现在面板条目 `details.description`（沿 v1 约束）；model 可进入子会话自身的 `request/header`（若子会话由真实模型驱动）或忽略 | 未知即省略，禁止编造 |
| 状态 | running：`sessionStatus.running` / 列表 `running`；done：子会话 `subagentTiming.lastTurnCompleted`；时间：`active.since` / `lastTurnEndedAt` / `createdAt`（SubagentCatalog.tsx:462-464, 504-514） | 投影缺失 → inactive + 观察时刻兜底（hub 行为） |
| 起止时间 | `createdAt`（catalog 事件）与 `subagentTiming`；面板 `time` 语义见 activities.ts:74-85 | 无时间 → 省略 |
| 读取/订阅接口 | 复用公开客户端面：`sessions.list` 投影、`refreshProjections`、`uiWorkspace.openSession`、`sidebarRight.openResource`、`sessions.retain`（3.3 全部为 rc.5 已证实公开服务） | Harness 不新增私有传输 |
| 只读降级 | `mode:'one-shot'/'unknown'` 打开后 composer 只读（3.3）；Harness 引擎子会话如不可续聊，落 `one-shot`；不可判定落 `unknown`（原生 unknown 模式即为此设计） | 不判定为 continuable |
| 不可用降级 | 子会话迁移/损坏：目录树禁展开 + 错误行重试（SubagentCatalog.tsx:177-181, 268-280, 419-427）——Harness 侧只要不写坏 catalog 事件即自动获得 | — |
| 返回 | 主视图 lineage 面包屑；侧栏关 pane（3.3） | — |
| Harness 面板条目改造 | `harness-agents` 条目从 `{kind:'expand'}` 改为 `{kind:'goto', onClick: openSession(address)}`（对有真实子会话的条目）；无子会话的保持现状展示。合并策略（保留 harness-agents 或迁入原生 subagents activity）【待实现时验证】：原生 subagents activity 由 dsh-client-ui-subagent 注册，Harness 重复注册同名 id 会抛错（activities.ts:352-356），需以 `external`/独立 id 或替换方式落地 | — |

**隐私红线**（继承 v1 并扩展到子会话）：子代理私密原文（prompt、回复正文、引擎内部上下文）不得进入父会话正文、工具结果、状态摘要或 catalog 事件；父侧只保存 `{childId, createdAt, mode, label, name}` 这类元数据。子会话内容如需落地，必须只写进子会话自己的日志。

### 4.6 总则：不伪造、不丢失、不重复、不泄漏

- **不伪造**：无证据的字段一律省略（适配器现状已符合 v1）；未知块类型交给 UI 的 JsonBlock 兜底（AssistantMarkdown.tsx:138-146），不得转伪为 text。
- **不丢失**：折叠只隐藏过程行，永不丢 durable 内容（verbose 模式或展开后一切可见）；任何旁白不得静默丢弃——要么成为某 step 的消息块，要么按引擎原样留在正文（降级路径），实现须在验收矩阵中给出判定。
- **不重复**：同一引擎回合恰好一条结算消息、每工具一次结果、每子代理一个 catalog 条目（catalog 追加式，重复 childId 会出双行——写入方必须去重）。
- **不泄漏**：见 4.5 隐私红线；`reasoning` 块属于所在会话自身的模型输出，允许；跨会话搬运原文禁止。

### 4.7 未知数据行为（必填/可选速查）

- 必填（缺失即契约违规）：事件坐标 `turn/step`；`callId` 配对；`assistant/message` 的 `message.content` 与 surfaceOp；catalog 的 `childId/childCreatedAt/mode`。
- 可选（缺失必须省略而非补假值）：`usage`、`error`、`meta`、`interrupted`、`name/label`（按 mode）、`subagentTiming`、`role/model/tokens` 等 Harness 元数据、forge 面板的 `repository/readiness/local`。
- 未知 mode / 未知块 / 未知 reason：分别落 `unknown`、JsonBlock、按完成/错误映射——三者都是原生已内建的降级路径。

### 4.8 实现机制候选（均【待实现时验证】）

T1 需要让"引擎回合 → DSH step"成立。rc.5 证实的事实：agent-loop 每 step 结算一条 assistant 消息并在有 tool-call 块时继续下一步；`Session.append` 不拒绝插件写入核心事件类型（对 `session/end-seed` 有明确说明，其他类型同理未设白名单——但**直接由插件写 step/start-end 与多结算消息与宿主 loop 的单结算路径如何互斥**未被源码证实）。候选：

- **M1（首选验证）**：T1 在 EngineRoute 层保留 LlmAdapter 单调用形状，但把 `TurnWriter` 的聚合改为**回合分段**：每回合以 `finish` 结束流、由 T1 在 `turn` 内驱动后续记录（下一个 `step/start`、工具观察、结算、最终 `turn/end`），并抑制宿主 loop 对该 Turn 的默认收尾。需验证：宿主 loop 对"adapter 结算后无 tool-call"即认为 Turn 完成的行为（agent-loop 源码证实该路径存在），T1 是否有公开钩子接管 Turn 生命周期。
- **M2（回退）**：维持单 step，仅保证 reasoning 分类正确、旁白文本按引擎原样保留在正文（部分对齐，折叠验收项 3 记"部分达成"）。
- 任一机制都不得改变 4.1 的 durable 文法；`plugin:harness/step` 统计记录照旧并行写入。

---

## 5. 验收矩阵（可观察判定）

图例：引擎 ∈ {ACP/ZCode, Claude Code, Codex, Pi}；场景对四引擎逐一执行；"部分达成"需在报告注明偏差。

| # | 场景 | 可观察判定 |
| --- | --- | --- |
| A1 | Git 仓库外的外部引擎显会话 | 项目目录行显示 cwd；checkout/本地变更行**不渲染**且无报错行；无 JS 错误；forge `checkout.state` 无法直读时以 UI 呈现判定 |
| A2 | Git 仓库内显会话 | checkout 行显示分支/项目类别；本地变更行显示计数与 +/−；点击行/菜单不崩溃 |
| A3 | 原生思考样式完全一致 | reasoning 行 DOM 携带 `data-variant="think"`、`DisclosureRow` 行为、折叠 24px 高度、运行中 shimmer、展开走 `conversation.chat.reasoning.body`；与原生会话截图/样式逐项对照一致；**无任何插件自定义折叠 CSS** |
| A4 | 折叠后仅剩最终回答（多轮引擎回合） | 完成 Turn 自动折叠（默认策略）；折叠后仅剩 turn-process 控制钮 + 最终回答行（`foldedReplies='all'` 时中间回复行也可见、reasoning 仍隐藏）；中间旁白随折叠隐藏（M1 路径）；展开恢复全部过程行；手动展开状态在下一步输入前保持 |
| A5 | 单步引擎回退 | 仅一个模型请求的 Turn：控制钮有内容（有工具/思考时），折叠后保留最终回答；不出现空控制钮 |
| A6 | 运行中过程组 | 运行 Turn 的工具/思考进入 step-process 组，组头图标+shimmer+当前活动；完成后按 `stepGrouping` 策略折叠 |
| A7 | 点击子智能体进入真实子会话 | 有真实子会话的条目 `goto` → 主视图或侧栏打开子会话；子会话为嵌入 Conversation；面包屑/关闭可返回父会话；external 条目仍为静态行（原生行为） |
| A8 | 子会话只读与降级 | one-shot/unknown 子会话 composer 显示只读说明；catalog 缺 label 以 id 显示；损坏/迁移子树不可展开并有重试 |
| A9 | 取消/失败恢复 | 中途取消：思考/旁白前缀以 interrupted 消息保留、控制钮"已停止"、未闭卡片 failed；引擎失败：控制钮"失败"；两种情况刷新后重放一致 |
| A10 | 历史回放/刷新 | 重启/刷新后整轮内容与折叠前一致（仅折叠状态重置）；无重复消息/卡片；17-工具型会话按新文法重放正确 |
| A11 | 隐私 | 父会话日志 grep 无子代理 prompt/reply 原文；工具结果 meta 仅结构化事实；catalog 事件仅元数据 |
| A12 | 不回归 | v1 工具卡（`harness_external` keyed toolview）行为不变；`dsh.*` 原生工具不受影响；既有未提交改动完整保留 |

---

## 6. 待实现时验证清单（汇总）

1. **M1 可行性**：T1 能否在 LlmAdapter 路径上分段结算并接管 Turn 生命周期；宿主 loop 与 T1 写入的互斥点（4.8）。
2. Harness 侧产生真实子会话的具体宿主 API（创建 `origin:'subagent'` 子 Session、写 `subagent/catalog` 的调用路径——`establishCatalogChild` 为 rc.5 导出函数，但 Harness 插件进程内可否取得父 `Session` 句柄与命名冲突处理未证实）。
3. `harness-agents` 与原生 `subagents` activity 的共存/替换策略（同 id 注册会抛错）。
4. 插件驱动的多 step 会话在 session controller 的 `assistant/live-chunk` 流式转发行为（无它则流式 shimmer 退化为步进刷新，内容仍正确）。
5. 引擎"旁白 vs 回答"判定的逐引擎证据阈值（各适配器在实现时按其协议字段实测标定）。
6. A1/A2 的 forge 面板在 harness 桌面 profile 下的实际表现（rc.5 证实其通用性，安装态验证留待实现后）。
