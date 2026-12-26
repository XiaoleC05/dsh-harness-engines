# v2 发布候选运行时补验

日期：2026-12-26（Asia/Shanghai）。被测版本：`0.5.0-alpha.1`，标签 `engines-v0.5.0-alpha.1`，提交 `cff6a0922a2a051e1be790cdfcaae58c38f5dbc8`。

## 结论

已用桌面 profile 中实际安装的候选二进制，在独立 headless 进程中通过真实外部引擎 ZCode（ACP）完成多组在线回合，其中四类主要结果：最小回复 `PONG`；ZCode 原生终端调用加旁白后以独立原生步骤交付 `BETA`；主机 MCP bridge 启用并以默认全量工具暴露时得到 `PONG`；以及真实 `read` 工具经主机 MCP bridge 读取探针文件、在独立第 2 步返回 `MCP_READ_OK_7f3a`。真实 Codex app-server 与真实 Claude Code CLI 先各完成一次单步无工具在线 `PONG`，随后各完成一次带原生工具调用和中间旁白的在线回合：工具卡与真实命令输出属于 step 1，最终答复独立 step 2。各次会话绑定与 usage 已核对。这补上了此前只有离线 rig/模拟进程证据的空白。**它不是安装后桌面 GUI 的可视验收**：Electron 渲染、原生折叠外观、右键、取消按钮、右侧面板跳转与只读 child composer 仍未在候选上人工或截图验证。Pi 在线与真实嵌套子代理、取消尾段和其他多步边界未在本次补验。

## 隔离方式与证据边界

- 证据取自 `D:\10_Archive\DevData\dsh-home\profiles\desktop\node_modules`（由 `D:\12_DevData\dsh-home\profiles\desktop` 解析到的实际物理位置）安装的 `dsh-harness`、`dsh-harness-bundle` 与四个引擎目录。安装版本在发布时由 `scripts/desktop.mjs --check` 核验入口哈希；本次没有改动这些真实安装文件或桌面 profile 清单。
- 在系统临时目录创建全新 `DSH_HOME` 与 headless profile，`dsh.profile.bundles` 仅含 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`、`dsh-harness-bundle`；六包先复制到临时 profile，避免宿主进程写入真实 profile。
- 为让从磁盘加载的候选包与打包宿主共享同一 `Session`、`LlmError` 等类身份，临时目录中的 12 个 `@deepseek-ai` peer 包以薄 ESM 代理重新导出 `resources/app.asar/dsh/node_modules/@deepseek-ai/...` 的同一模块实例；普通外部依赖使用只读 junction。该代理只存在于临时探针目录，不属于产品代码或发布资产。未适配前观察到 `Receiver must be an instance of class Session`；代理后真实 harness 成功初始化，说明该错误是隔离宿主装配差异而非候选包安装损坏。
- 曾仅在临时元数据引擎副本中加诊断：先打印实时提供的模型值以选择合法模型；后段另打印默认 MCP 工具目录的名称/长度元数据。两处均已撤销；临时 `dsh-harness/lib/index.js` 诊断前后 SHA-256 均为 `8c3f63188f8cb1ab1d1145d1b4471a10ea93ce71b36adee95cddff8b376914e2`，ACP 入口也与真实安装副本逐字节一致。下文第 1、2、4 节为撤销诊断后的结果；第 3 节单独标明工具目录诊断及随后恢复后的复测。
- 在线者为本机已配置且实时广播的内置路由 `zcode-bigmodel\glm-5.4`。没有读取、输出或提交任何凭据；日志仅保留运行结果所需事件，不收录模型内部推理正文。

## 在线证据

原始临时 NDJSON 的 SHA-256：单步 `live54.jsonl` = `fdad0e05e35abb2c1352a616d58dbce22cc144292c801f89958e1a53c51559c5`（760 bytes）；ZCode 原生终端分步 `multistep3.jsonl` = `e039c08d5efa5cfdc756d0aa865c002456a1be47bc04a17b00a6ae2f794e594f`（3147 bytes）；主机 MCP `read` 默认全量暴露 `mcp-default-read.jsonl` = `39a09ec2068d7693d35ea02d7730c39f6e188be0dfa5f5c2e198580b39219219`（1900 bytes）；allowlist `read` 验证 `mcp-read-call.jsonl` = `e4c7d80844f5dae0ac563f7e8a4a8165039b2945aa4fa6c9fc368f4b6a7ea77a`（1794 bytes）；默认暴露恢复后复测 `mcp-default-retest.jsonl` = `c675d86aef0ea2a095320e6d19ca93914f5c9ffa115bfe493bde36496190365d`（718 bytes）。原始日志保留在本次临时探针目录，不提交模型内部推理正文；下列载荷为可审查的相关事件摘录。

### 1. 最小单步真实回复

命令（`dsh.cmd` 即安装包自带的 `resources/runtime/cli/bin/dsh.cmd`）：

```powershell
$env:DSH_HOME = '<临时探针目录>'
dsh.cmd --profile headless-runtime --patch <zcode-overlay-54.yml> --json --permission-mode read-only "Reply with exactly PONG. Do not use tools."
```

退出码 0，耗时 12882 ms，session `session-673e11a6-ce69-41d6-be10-0241ef4b0b05`。JSON 事件顺序：`session → turn_start → step_start(1) → thinking → text:"PONG" → step_end(1, usage) → turn_end(completed) → final:"PONG"`。该步 usage：`inputTokens=16789`、`outputTokens=4`、`totalTokens=16857`、`cacheReadTokens=64`、`cacheWriteTokens=0`、`reasoningTokens=0`。

### 2. 真实工具回合分步与最终答复独立

任务文本：`You have a shell tool available. First say exactly: Checking the probe workspace. Then run the shell command: echo ALPHA. After seeing the output, stop using tools and reply with exactly: BETA.`

同一安装候选、同一 ZCode 实时路由，`--json --permission-mode read-only`。退出码 0，耗时 19025 ms，session `session-9d3fa27e-dc00-4c2e-9c7a-1ce739e3874a`。为压缩篇幅未复制模型内部推理文本；它是本次日志中的原生 `thinking` 事件，不应与最终答复合并。

|顺序|事件|关键载荷|
|---:|---|---|
|1|`status`|`step_start` turn 1 step **1**|
|2|`tool_call`|`callId=dsh-df9a4497-f87c-441e-b691-16394f3717a6`，`tool=harness_external`，`action="Bash: echo ALPHA"`，`engine=zcode`，`engineName=ZCode`，`kind=execute`，输入 `command="echo ALPHA"`|
|3|`tool_result`|同 callId，`status=completed`，摘要 `已完成`|
|4|`thinking`|模型/引擎原生推理事件；正文未收录于本报告|
|5|`text`|`Checking the probe workspace.`|
|6|`status`|`step_end` turn 1 step **1**|
|7|`status`|`step_start` turn 1 step **2**|
|8|`text`|`BETA`|
|9|`status`|`step_end` turn 1 step **2**，usage `inputTokens=3514`、`outputTokens=402`、`totalTokens=34572`、`cacheReadTokens=30656`、`cacheWriteTokens=0`、`reasoningTokens=0`|
|10|`status`|`turn_end`，`reason.kind=completed`|
|11|`final`|`text="BETA"`；中间旁白及工具调用未并入最终答复|

证据说明：

- 这是实际发布候选核心桥接输出的事件顺序：中间工具卡、推理、旁白都属于 step 1，最终答复在独立 step 2，`final.text` 只含最终答复。它不是 mock 回放，外部请求/工具执行由 ZCode 真实返回。
- 在 headless NDJSON 中 `tool_call`/`tool_result` 先于 `thinking` 与该段旁白出现；旁白同属 step 1，并未并入最终步骤。该事实不宣称逐 token 实时，也不宣称工具卡出现前旁白已上屏；GUI 呈现顺序未作人工观察。
- 该工具回合使用候选默认 `mcp.enabled:false`；ZCode 自身暴露的终端调用仍由桥接投影为原生工具卡并驱动第二步。主机 MCP 注入模式另见第 3 节。

### 3. 主机 MCP bridge 启用与真实工具调用

探针在临时 overlay 设置 `harness.mcp.enabled:true`，未改发布默认或代码。最终成功证据：

1. **默认全量工具暴露，恢复未插桩模块后复测。** `zcode-overlay-multistep.yml` 只启用 MCP、不设白名单；恢复后的临时模块运行 `dsh.cmd --profile headless-runtime --patch <overlay> --json --permission-mode read-only "Reply with exactly PONG. Do not use tools."`，退出 0、耗时 6216 ms，`turn_end(completed)`，`final.text="PONG"`，session `session-3f7f6929-6709-4381-bdd9-40a043aa5373`。
2. **真实主机 `read` 经 MCP 调用，默认全量暴露。** 探针工作区放置仅含 `MCP_READ_OK_7f3a` 的 `mcp-read-probe.txt`，要求模型用 harness MCP `read`（不要用 Bash）读文件并只回内容。退出 0、耗时 10822 ms，session `session-d52f7abd-f2c5-4938-9f11-6de80fc73801`：step 1 `tool_call` 为 `tool:"read"`，输入为该探针文件实际路径，`tool_result completed` 返回原生包装的 `<content>1: MCP_READ_OK_7f3a</content>`；`step_end(1)` 后 `step_start(2)`，仅有最终文本 `MCP_READ_OK_7f3a`，usage 输入 27565 / 输出 172；`turn_end(completed)`，`final.text` 同值。该事件同时含原生 `thinking`（未收录正文）。这证明主机工具不只是挂在列表上，而是实际往返、落入原生工具卡并驱动独立最终步。
3. **白名单 `["read"]` 对照。** 只暴露 `read` 时同一调用成功，退出 0、耗时 10048 ms，session `session-2433bcb0-7aa4-44f9-aa8a-6665a6c75ab5`，工具结果与最终 `MCP_READ_OK_7f3a` 相同；usage 输入 13138 / 输出 153。空列表 `tools:[]` 也能完成 `PONG`，退出 0、耗时 8113 ms（`mcp-empty.jsonl`，session `session-b9114c67-921e-4374-91b7-d9032911cab0`），证明 bridge 端点本身不阻止启动。
4. **临时工具目录诊断。** 诊断副本记录到默认可见 23 项：`job_output`、`job_list`、`job_kill`、`todo_write`、`get_goal`、`create_goal`、`update_goal`、`skill`、`glob`、`grep`、`read`、`write`、`edit`、`apply_patch`、`pwsh`、`read_image`、`list_agents`、`wait_agent`、`send_message`、`subagent`、`subagent_fork`、`workflow`、`web_fetch`。诊断运行本身也成功返回 `PONG`（session `session-aa0be94b-0cc4-4b53-8a89-a863e6e5f982`）；恢复模块后第 1 项再次成功。该名单是临时 headless profile 的可见集合，不代表完整桌面插件集合。

**更正初版补验判断。** 最初两次 `mcp.enabled:true` 探测（`multistep.jsonl`/`multistep2.jsonl`）均在约 22 秒选择模型阶段退出 1：外部报 `Internal error`，诊断见 backend reader exited。随后间隔若干次成功外部调用再测，空列表、`read` 白名单、默认全量列表与两次真实 `read` 调用均成功。这组对照不支持“MCP 注入必然导致启动失败”的初判；更像外部 ZCode backend 的间歇启动失败，根因未定，间歇性本身仍是运行风险。不能把早先两次记为稳定产品缺陷，也不能宣称启动永不失败。

### 4. 真实 Codex 与 Claude 单步在线回复

同一安装候选与隔离 profile，另建独立 session；仅把临时 overlay 的 harness 会话默认指向 bundle 中已配置的对应引擎和静态模型，`mcp.enabled:false`，不覆盖引擎实现：

```powershell
# codex-overlay.yml: provider codex / model gpt-6.1-sol
dsh.cmd --profile headless-runtime --patch <codex-overlay.yml> --json --permission-mode read-only "Reply with exactly PONG. Do not use tools."
# claude-overlay.yml: provider claude-code / model claude-fable-5-2
dsh.cmd --profile headless-runtime --patch <claude-overlay.yml> --json --permission-mode read-only "Reply with exactly PONG. Do not use tools."
```

|引擎|退出与耗时|session|原生输出与 usage|绑定核对|
|---|---|---|---|---|
|Codex（真实 `codex app-server --stdio`）|exit 0，11392 ms|`session-77ef8d13-780b-40c0-835f-49be2707cb66`|`turn_start → step_start(1) → text:"PONG" → step_end(1) → turn_end(completed) → final:"PONG"`；输入 5241、输出 6、缓存读 12544、总 17791|临时 session 缓存 `binding.engine=codex`、`provider=codex`、`model=gpt-6.1-sol`，lock/lastUsed 同值|
|Claude（真实 Claude Code CLI）|exit 0，8721 ms|`session-c5d71020-670d-483c-94fa-2537eb5438e9`|同一最小事件序列，`final.text="PONG"`；输入 2、输出 332、缓存写 28824、总 29158|同缓存 `binding.engine=claude-code`、`provider=claude-code`、`model=claude-fable-5-2`，lock/lastUsed 同值|

原始日志 SHA-256：`codex-live.jsonl` = `97658eea12bb79133ecf4bdb619f2da7137359e34119e494237a62f1275b603a`（720 bytes）；`claude-live.jsonl` = `0154ef6f35b6d8f0a51b32736df7961c34b5e5cd712331f7ad6ef5ff09b5abad`（699 bytes）。两次探针的诊断 stderr 均同时出现 ZCode ACP 非致命 auth 警告；所选引擎由各自 session 的 binding 与截然不同的真实 usage 形态核对，这两次探针只证明最小在线响应；后续真实多步工具证据单列于第 5 节。

**Pi 尝试（未得到在线回复）。** 同一安装候选按 bundle 静态路由 `pi-deepseek/deepseek-v4-pro` 启动真实 Pi；exit 1、耗时 3089 ms，session `session-36168ba9-5e7a-4fd9-bc15-d68f00568774`。原生事件 `turn_start → step_start → step_end → turn_end(error) → final(text:"")`，错误 `HARNESS_ENGINE_AUTH_REQUIRED: Sign in to the selected provider in Pi and retry.`。这说明安装的 Pi 路径能被候选加载并将认证缺失映射为原生错误，但没有模型回复，不记在线通过。没有读取或代填 Pi 凭据。`pi-live.jsonl` SHA-256 = `3abeaf34f6abbb404ea9572efecc1fd428b5d213196aac596b49dccf3c89da46`（766 bytes）。

### 5. 真实 Codex 与 Claude 的多步工具和旁白

在第 4 节同一安装候选、同一真实 CLI 与已核对会话绑定基础上，再以各自 overlay 开启 `harness.mcp.enabled:true`，发送同一任务：`First, without calling any tool, write exactly this short progress sentence: Checking the Codex probe workspace. Then run the shell command exactly: echo ALPHA. After seeing its output, stop using tools and reply with exactly: BETA.`（Claude 版仅把进度句中的 `Codex` 改为 `Claude`，并点名其 `Bash` 工具）。两次均由引擎真实执行工具并返回命令原输出。

|引擎|退出与耗时|session|step 1|step 2 / usage|
|---|---|---|---|---|
|Codex|exit 0，17541 ms|`session-c6563e4d-3656-4fe7-ad9c-4d8e0f3f1019`，binding `engine=codex/provider=codex/model=gpt-6.1-sol`|`step_start(1)` → `tool_call`：`tool=harness_external`、`action=执行命令`、`engine=codex`、`tool=commandExecution`，真实 PowerShell 命令 `echo ALPHA` 与探针 cwd → `tool_result completed`，**result=`ALPHA\r\n`** → `text="Checking the Codex probe workspace."` → `step_end(1)`|`step_start(2)` → `text:"BETA."` → `step_end(2)`；输入 72、输出 7、缓存读 17865、总 17944 → `turn_end(completed)` → `final.text="BETA."`|
|Claude Code|exit 0，15474 ms|`session-4b7bc697-885e-4147-b8b3-4422f3e868df`，binding `engine=claude-code/provider=claude-code/model=claude-fable-5-2`|`step_start(1)` → `tool_call`：`tool=harness_external`、`action=Bash`、`engine=claude-code`、`tool=Bash`，输入 `command="echo ALPHA"` → `tool_result completed`，**result=`ALPHA`** → `text="Checking the Claude probe workspace."` → `step_end(1)`|`step_start(2)` → `text:"BETA"` → `step_end(2)`；输入 2、输出 5、缓存读 32274、缓存写 170、总 32451 → `turn_end(completed)` → `final.text="BETA"`|

原始日志 SHA-256：`codex-multistep.jsonl` = `52836d416e028e819ff5f12d9a6c09ede49d58946ecf9dd7fb67d70a022ce601`（1487 bytes）；`claude-multistep.jsonl` = `0d4805d83c2b5c88a9e7ed2e4b4d6300fc40a584a23eb913bd6f7d3498e7d48d`（1286 bytes）。

证据意义与边界：

- 两次都是实际安装的 release 候选调用真实 Codex app-server / Claude Code，不是 mock；原生终端工具卡的 `tool_result` 包含真实命令输出 `ALPHA`，不是仅“已完成”占位；中间旁白留在 step 1，最终 `final.text` 仅包含 step 2 的最终响应。真实 Codex 的 commentary 与 final_answer 在此单工具回合被投影到不同原生步骤。
- 与 ZCode/ACP 类似，headless NDJSON 中 `tool_call`/`tool_result` 在 step 1 的 `text` 之前输出；旁白仍归属中间步骤，没有并入 final。不能据此宣称文本逐 token 实时或 GUI 中工具卡前已显示旁白。
- Codex 模型实际加了句号，最终为 `BETA.`；报告保留真实文本，不改写成精确 `BETA`。两次主机 MCP 已启用，但模型调用的是 Codex 原生 `commandExecution` 与 Claude 原生 `Bash`，本组未调用主机 MCP 工具，也未触发嵌套子代理、多工具并行、审批、取消或同 task_id 恢复。

## 环境调整与未闭合项

1. **全新临时 profile 没有用户已保存的模型偏好。** ZCode 当时实时广播的模型值为 `account:bigmodel-individual-coding-plan\GLM-5.3`、`account:bigmodel-individual-coding-plan\GLM-5.3-Flash`、`zcode-bigmodel\glm-5.4`；bundle 静态默认 `zcode-bigmodel\glm-5.3-flash` 不在其中，原样启动由适配器拒绝。探针通过 `--patch` 显式提供实时广播的模型建立路由默认与会话默认，未修改 bundle 默认。coding-plan 路由的一次尝试由外部返回 `provider_not_configured` 认证失败；内置 `glm-5.4` 成功。该现象是本次环境/配置约束，不据此断言真实桌面 profile 的已保存偏好失效。
2. **MCP bridge 启用已补验通过，但外部 backend 间歇启动失败仍待观察。** 初测两次启用失败已在第 3 节更正：恢复模块后的默认全量暴露与真实主机 `read` 调用均成功。早先失败只在模型选择阶段、尚未执行工具；根因未定，不外推为桌面回归，也不把已完成调用解读为启动稳定性证明。
3. **Pi 在线与其他高级流程未通过。** Pi 已真实尝试，但所选 bundle provider 在当前环境返回 `HARNESS_ENGINE_AUTH_REQUIRED`，未得到回复；Codex/Claude 已补验真实单次工具调用、实际输出与旁白/最终答复分步（第 5 节），仍未在线验证真实 Codex 嵌套子线程、Claude forwarded subagent 或同 task_id 恢复、真实取消与尾段、任何引擎的 GUI 子会话导航。
4. **未重启运行中的桌面进程。** 该进程是本会话自身宿主，且同一桌面有并行用户活动；README 也说明更新安装产物后须重启桌面才能加载。Windows 拒绝前台激活，未继续向用户会话输入。因此桌面 GUI 五类可视行为仍未验证，未把 headless 证据外推为可视化验收。

## 后续真实桌面验收清单

- 在允许重启/独立桌面窗口的时机，用同一安装版本启动新桌面会话，选择已认证外部引擎。
- 发送一个带明确旁白、至少一次工具调用和最终答复的小任务，观察真实中间步骤、原生工具卡折叠、最终正文纯净，并展开检查原始过程。
- 验证取消时已落盘前缀/尾段均保留且仅有 interrupted 语义；验证右侧进程、环境行、已知真实子会话导航与只读子会话 composer。
- 如需评估 ZCode backend 间歇启动失败，记录完整桌面宿主与精简 headless 的成功/失败次数和上游诊断，不将已成功的默认 MCP 注入重新列为未验证功能。
