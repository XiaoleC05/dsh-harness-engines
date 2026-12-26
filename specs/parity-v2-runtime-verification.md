# v2 发布候选运行时补验

日期：2026-12-26（Asia/Shanghai）。被测版本：`0.5.0-alpha.1`，标签 `engines-v0.5.0-alpha.1`，提交 `cff6a0922a2a051e1be790cdfcaae58c38f5dbc8`。

## 结论

已用桌面 profile 中实际安装的候选二进制，在独立 headless 进程中通过真实外部引擎 ZCode（ACP）完成两次在线回合：一次得到 `PONG`；一次产生中间工具调用与旁白，随后以独立原生步骤交付最终答复 `BETA`。这补上了此前只有离线 rig/模拟进程证据的空白。**它不是安装后桌面 GUI 的可视验收**：Electron 渲染、原生折叠外观、右键、取消按钮、右侧面板跳转与只读 child composer 仍未在候选上人工或截图验证。Codex、Claude、Pi 的在线服务也未在本次补验。

## 隔离方式与证据边界

- 证据取自 `D:\10_Archive\DevData\dsh-home\profiles\desktop\node_modules`（由 `D:\12_DevData\dsh-home\profiles\desktop` 解析到的实际物理位置）安装的 `dsh-harness`、`dsh-harness-bundle` 与四个引擎目录。安装版本在发布时由 `scripts/desktop.mjs --check` 核验入口哈希；本次没有改动这些真实安装文件或桌面 profile 清单。
- 在系统临时目录创建全新 `DSH_HOME` 与 headless profile，`dsh.profile.bundles` 仅含 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`、`dsh-harness-bundle`；六包先复制到临时 profile，避免宿主进程写入真实 profile。
- 为让从磁盘加载的候选包与打包宿主共享同一 `Session`、`LlmError` 等类身份，临时目录中的 12 个 `@deepseek-ai` peer 包以薄 ESM 代理重新导出 `resources/app.asar/dsh/node_modules/@deepseek-ai/...` 的同一模块实例；普通外部依赖使用只读 junction。该代理只存在于临时探针目录，不属于产品代码或发布资产。未适配前观察到 `Receiver must be an instance of class Session`；代理后真实 harness 成功初始化，说明该错误是隔离宿主装配差异而非候选包安装损坏。
- 曾仅在临时元数据引擎副本中加一行“打印实时提供的模型值”的诊断，以选择合法模型；之后已撤销，撤销后的临时 ACP 入口 SHA-256 与真实安装副本逐字节一致。以下结果均使用撤销插桩后的副本。
- 在线者为本机已配置且实时广播的内置路由 `zcode-bigmodel\glm-5.4`。没有读取、输出或提交任何凭据；日志仅保留运行结果所需事件，不收录模型内部推理正文。

## 在线证据

原始临时 NDJSON 的 SHA-256：单步 `live54.jsonl` = `fdad0e05e35abb2c1352a616d58dbce22cc144292c801f89958e1a53c51559c5`（760 bytes）；工具分步 `multistep3.jsonl` = `e039c08d5efa5cfdc756d0aa865c002456a1be47bc04a17b00a6ae2f794e594f`（3147 bytes）。原始日志保留在本次临时探针目录，不提交模型内部推理正文；下列载荷为可审查的相关事件摘录。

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
- 该工具回合使用候选默认 `mcp.enabled:false`；ZCode 自身暴露的终端调用仍由桥接投影为原生工具卡并驱动第二步。未验证主机 MCP 注入模式，见下节。

## 环境调整与未闭合项

1. **全新临时 profile 没有用户已保存的模型偏好。** ZCode 当时实时广播的模型值为 `account:bigmodel-individual-coding-plan\GLM-5.3`、`account:bigmodel-individual-coding-plan\GLM-5.3-Flash`、`zcode-bigmodel\glm-5.4`；bundle 静态默认 `zcode-bigmodel\glm-5.3-flash` 不在其中，原样启动由适配器拒绝。探针通过 `--patch` 显式提供实时广播的模型建立路由默认与会话默认，未修改 bundle 默认。coding-plan 路由的一次尝试由外部返回 `provider_not_configured` 认证失败；内置 `glm-5.4` 成功。该现象是本次环境/配置约束，不据此断言真实桌面 profile 的已保存偏好失效。
2. **启用主机 MCP bridge 的探针未成功启动。** 把临时 overlay 的 `harness.mcp.enabled` 设为 true 后，两次都在选择模型阶段约 22 秒失败：`ZCode failed during model selection (zcode-bigmodel\glm-5.4): Internal error`，ZCode 诊断显示 backend reader exited。相同模型在 `mcp.enabled:false` 下成功。尚未区分这是精简 headless 装配/临时代理限制还是主机 MCP 注入的兼容缺陷，不能记为通过，也不能据此断言桌面回归；保留为后续核验重点。
3. **未重启运行中的桌面进程。** 该进程是本会话自身宿主，且同一桌面有并行用户活动；README 也说明更新安装产物后须重启桌面才能加载。Windows 拒绝前台激活，未继续向用户会话输入。因此桌面 GUI 五类可视行为仍未验证，未把 headless 证据外推为可视化验收。

## 后续真实桌面验收清单

- 在允许重启/独立桌面窗口的时机，用同一安装版本启动新桌面会话，选择已认证外部引擎。
- 发送一个带明确旁白、至少一次工具调用和最终答复的小任务，观察真实中间步骤、原生工具卡折叠、最终正文纯净，并展开检查原始过程。
- 验证取消时已落盘前缀/尾段均保留且仅有 interrupted 语义；验证右侧进程、环境行、已知真实子会话导航与只读子会话 composer。
- 如仍要验证主机 MCP 注入，先保留本轮 `mcp.enabled:false` 成功基线与 `true` 启动失败诊断，再在完整桌面宿主比较。
