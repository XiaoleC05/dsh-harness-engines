# dsh-harness-engines

在 DeepSeek Harness 里为每个会话选择 DeepSeek、Claude Code、Codex、Pi、Antigravity（ACP）、Grok Build（ACP）、OpenCode（ACP）、Oh My Pi（ACP）、Kimi Code（ACP）、MiniMax Code（ACP）或 ZCode（ACP 适配器），并在首轮后锁定引擎和模型。

[![repo-check](https://github.com/XiaoleC05/dsh-harness-engines/actions/workflows/repo-check.yml/badge.svg)](https://github.com/XiaoleC05/dsh-harness-engines/actions/workflows/repo-check.yml)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[![会话引擎绑定与上下文占用](docs/assets/composer-context.png)](docs/assets/composer-context.png)

> 兼容 DSH 0.4.0-rc.1 · 发布版本 0.5.0（六包同版） · 源码 [XiaoleC05/dsh-harness-engines](https://github.com/XiaoleC05/dsh-harness-engines) · [变更日志](CHANGELOG.md) · [发布入口 CHANGELOG](harness-bundle/CHANGELOG.md)

| 目录 | 包名 | Cordis 插件 id |
|---|---|---|
| `harness` | `dsh-harness` | `harness` |
| `harness-engine-acp` | `dsh-harness-engine-acp` | `harness-engine-acp` |
| `harness-engine-claude` | `dsh-harness-engine-claude` | `harness-engine-claude` |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `harness-engine-codex` |
| `harness-engine-pi` | `dsh-harness-engine-pi` | `harness-engine-pi` |
| `harness-bundle` | `dsh-harness-bundle` | 组合补丁，不单独占一个运行中的 id |

## 安装与升级

本套件由 Workbench 管理（目录 id `engines`）。唯一安装与发布源是本仓库的 GitHub Releases：tag `engines-v0.5.0`，必须同时带齐六个资产：

- `dsh-harness-bundle-0.5.0.tgz`
- `dsh-harness-0.5.0.tgz`
- `dsh-harness-engine-acp-0.5.0.tgz`、`dsh-harness-engine-claude-0.5.0.tgz`、`dsh-harness-engine-codex-0.5.0.tgz`、`dsh-harness-engine-pi-0.5.0.tgz`

六个包由 `harness-bundle` 入口一起发布，版本必须保持相同；Workbench 更新会校验每个成员资产的名字、大小与 SHA-256。已在 Workbench 中的用户从插件管理检查更新并一次性升级到 0.5.0；不保留旧版本。本仓库是引擎套件的源码与发布源；Workbench 按 `engines-v` 前缀读取本仓库 Releases。

## 发布打包

GitHub Release 的六个资产由仓库内脚本从已提交源码生成。发布前在干净、与 `origin/main` 同步的 `main` 上运行：

```powershell
node scripts/release-pack.mjs --out dist/release
node --test scripts/release-pack.test.mjs
```

脚本校验六个包版本一致、`engines` 为 DSH `^0.4.0-rc.1` / Node.js ≥22，并规范化发布 manifest：

- 仓库成员 `dsh-harness`、`dsh-harness-engine-*` 解析为精确的发布版本 `0.5.0`；`harness-bundle` 的五个成员依赖保持 `file:dsh-harness-release/<name>-0.5.0.tgz` 相对路径，`peerDependencies` 为空。
- 宿主包使用宿主运行时范围：`@deepseek-ai/dsh-*` → `^0.4.0-rc.1`、`@deepseek-ai/cordis` → `^4.2.0`、`@deepseek-ai/schemastery` → `^3.20.0`。源 `dependencies` 中以 `workspace:` 声明的宿主包移入 `peerDependencies`，不再从 registry 拉取。
- 非 workspace 依赖（`zod`、`@modelcontextprotocol/*`、`@agentclientprotocol/sdk` 等）保持原值留在 `dependencies`。
- 移除 `scripts`、`devDependencies`、`private`、`peerDependenciesMeta`；`lib` 不含 `.map`/`.tsbuildinfo` 文件；打包前校验归档布局与 manifest，不得出现宿主包被解析为仓库版本。
- 固定归档条目顺序、权限、mtime 与 gzip 头：同一源码重复运行得到相同的六个 SHA-256。

`dist/` 是本地输出目录（已忽略）；也可把 `--out` 指到临时目录。打包完成后将六个 tgz 上传到 `engines-v<version>` Release。

六个包均声明 `engines.dsh: ^0.4.0-rc.1`、Node.js ≥22，并各带 MIT [LICENSE](harness-bundle/LICENSE)。GitHub Release 资产由[发布打包](#发布打包)脚本生成；手动排查或升级已有桌面 profile 时使用下方的桌面安装与维护命令。

## 配置

各包的 loader 行、模型路由、默认模型与引擎偏好保存在 profile／共享配置文件中，不存放在本仓库。Harness 面板保存的默认值写入 `harness.config.enginePreferences` 与 `harness.config.sessionDefaults`；引擎的 `settingsFile`、`configFile`、`modelCatalogFile` 等由各子包配置。组合入口见 [harness-bundle/cordis.patch.yml](harness-bundle/cordis.patch.yml)，逐引擎说明见下方“引擎控制台与对话界面”、[Pi 引擎说明](harness-engine-pi/README.md) 与各子包 README。

## 桌面安装与维护

已有本地压缩包安装的桌面 profile 可用以下命令校验打包和已安装版本。把 `$env:DSH_PROFILE_DIR` 换成目标 profile 目录可在普通 PowerShell 中运行。

```powershell
node scripts/desktop.mjs --profile "$env:DSH_PROFILE_DIR"
node scripts/desktop.mjs --profile "$env:DSH_PROFILE_DIR" --check
```

第一条在临时目录打包并校验入口哈希，结束后清理本次产物。第二条比较已安装的入口与检出目录。升级已有的 hoisted 安装时，在第一条命令后加 `--apply --pnpm "C:\path\to\pnpm.cjs"`。安装脚本在暂存目录离线解析包，校验后备份并更新插件。

桌面压缩包保留运行入口、类型声明、源码导出、说明文档、中英文语言资源和组合补丁。构建缓存只存在于构建镜像，源码映射保留在检出目录用于调试。

清理旧安装包时，先检查所有 profile 的清单、锁文件和当前安装备份的引用。保留运行中的 `dsh-engines-*` 目录，以及它的 `backup/package.json` 指向的上一组压缩包。校验两组都能读取后，可删除无引用的旧目录。

从源码开发时，也可在桌面 profile 的 `cordis.patch.yml` 中用 `insert` 将 `name` 指向构建入口。把示例中的路径换成实际检出目录。同一份 ACP 插件可插入多行，用不同的 `id` 和 `config` 区分。

```yaml
- insert:
    - id: harness
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness\lib\index.js'
    - id: harness-engine-antigravity
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-grok-build
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-opencode
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-kimi-code
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-zcode
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-claude-code
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-claude\lib\index.js'
    - id: harness-engine-codex
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-codex\lib\index.js'
    - id: harness-engine-pi
      name: 'D:\path\dsh-workbench\packages\harness-engines\harness-engine-pi\lib\index.js'
```

组合包按包名解析同一组引擎。模型路由和 CLI 配置见 [组合补丁](harness-bundle/cordis.patch.yml)。

## CC Switch 与现有配置

Claude Code 从 `settingsFile` 指向的 `settings.json` 读取当前供应商的模型。Codex 合并路由模型、`configFile` 中的主模型和各 profile 模型，以及 `model_catalog_json` 里的可见模型，按 ID 去重。没有指定目录时，Codex 会尝试同目录的 `models_cache.json`。显式指定的路由环境变量 `CODEX_HOME` 优先，否则启动进程时使用 `configFile` 所在目录。修改共享文件后模型菜单会刷新。

侧栏「引擎」控制台读取本机 `~/.cc-switch` 的供应商名称及当前选中状态。Windows 支持从开始菜单快捷方式打开 CC Switch。在 CC Switch 中切换供应商后，点「刷新数据」重新读取。插件不改写 CC Switch 数据库或密钥。已启动的进程可能沿用原有环境，切换后建议新建会话。

Antigravity 通过 `PATH` 中的 `agy` 启动器加载 CC Switch 网关配置。Pi 原生登录与 CC Switch `models.json` 接入见 [Pi 引擎说明](harness-engine-pi/README.md)。

OpenCode 通过 `opencode acp` 接入，模型目录来自 ACP 会话的 `model` 配置项；首次使用先运行 `opencode auth login`，登录状态由 OpenCode CLI 自己管理，本套件不保存其凭据。bundle 的 OpenCode route 通过 `env.OPENCODE_CONFIG_CONTENT` 将 OpenCode 自身 `permission` 的 `edit`、`write`、`bash`、`webfetch` 设为 `ask`（`read` 保持默认允许）；该 route env 作为 OpenCode 子进程的字面覆盖，不依赖外部环境、不影响其他引擎。请求通过 ACP `session/request_permission` 交给 DSH 会话权限预设（`workspace-write` 询问、`danger-full-access` 允许，兜底拒绝）；这是 OpenCode 的工具权限策略，不是 build/plan mode 语义。

Kimi Code 通过 `kimi acp` 接入，`configOptions` 映射 `model` 与 `thinking` 并开启 `modelsFromAcpConfigOptions`：Kimi Code 2.11+ 在 `session/new` 的 configOptions 里广告实时模型目录与思考档位（取值为 CLI `config.toml` 的 provider/model 键），bundle 监听 CLI 的 `config.toml`（`KIMI_CODE_HOME`，当前指向 `D:/01_DevTools/kimi-data/config.toml`），变化后自动重探，模型菜单跟随 CC Switch 的供应商与模型切换。config.toml 还带一条重复的 `kimi` provider 条目（同一端点与 key，模型只广告 on/off 思考开关），经 `unavailableModels: ['kimi/kimi-k3.2-flash']` 从动态与静态目录中过滤，菜单只保留 `moonshot-cn/kimi-k3.2-flash`（默认，1M 上下文、text/image）及其实测档位 low/high/max/on——"on" 是 CLI 在档位之外合并广告的思考开关。根级 `-m` 预选已移除（旧路由传路由 id，CLI 无此别名，预选从未生效）。未登录时 ACP `session/new` 会返回 Authentication required，先运行 `kimi login` 或 `kimi acp --login`。已实测：真实握手按行返回 kimi 行 thinking [off,on]、moonshot-cn 行 [low,high,max,on]，选定 moonshot-cn 后一轮在线 prompt 正常回复。

Oh My Pi 通过 `omp --mode acp --approval-mode always-ask` 接入（OMP 19.7.1），支持 ACP `loadSession`、图像与嵌入上下文；`configOptions` 映射 `model` 与 `thinking`：42 个本地模型、默认 `cc-switch-aicode-with/gpt-6.2-sol`，thinking 为 `off/auto/low/medium/high/xhigh/max`、默认 `high`。always-ask 下写工具发出 ACP `session/request_permission`（options allow_once/allow_always/reject_once），由 DSH 权限预设应答；拒绝或取消时 stopReason=end_turn 且文件未写入，纯读工具直接允许、不发权限请求（已用 read-probe.txt 验证）。复用现有本地凭据（`authMethods` id `agent`），默认模型真实 ACP prompt 返回 `end_turn`；其余模型/thinking 组合与 `resume: [load]` 尚未逐一实测。安装/登录命令：`irm https://omp.sh/install.ps1 | iex`、`omp --version`、`omp login`。

MiniMax Code 通过 `node D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js acp` 接入（0.8.9，不经过 `mcode.cmd`）；`configOptions` 映射 `model` 与 `thinkingEffort`；模型目录在启动时及 `~/.minimax/config.yaml` 变化后，从 ACP `session/new` 的 `models.availableModels` 重新探测（`modelsFromAcp: true`、`modelCatalogWatchFile`）；只要目录中出现 `custom_provider:*`（CC Switch 自定义供应商），就只保留这些条目，不混入 MiniMax 内置模型。静态配置的 4 个 CC Switch `custom_provider:mini-max-payg` 模型作为探测完成前/失败时的回退；默认优先用 ACP `currentModelId`，被过滤时按同名自定义模型回退（当前为 `custom_provider:mini-max-payg/MiniMax-M3.1-Flash`），DSH 已保存的默认模型若失效也会迁移到该同名自定义模型。CC Switch 自定义模型在 ACP 中不广告 `thinkingEffort`（选中后该 configOption 消失），因此不提供推理强度选项；若 DSH 会话仍保留旧的 effort 值，模型目录刷新时会从该会话选择中清除它，随后按模型默认强度运行。握手不要求 `authMethods`，默认模型真实 prompt 返回 `end_turn`；`resume: [load]`、其他模型/thinking 组合尚未逐一实测。`permissionMode`（default/auto/bypassPermissions）是 MiniMax 自己的 configOption，不由 DSH 权限预设控制：当前本机 config 设为 default(Ask)，但工作区内写入仍自动完成、未发权限请求，需要上游开放控制或改用其它限制；`contextWindow` configOption 未映射；模型窗口取 ACP `_meta.minimax-code/model.contextLimit`。安装/登录命令：`npm install -g @minimax-ai/code`、`mcode --version`、`mcode login`。

ZCode 用 Node 直接运行第三方 Apache-2.0 ACP 适配器 `acp-extension-zcode` 0.91.0（不是 ZCode 官方 ACP），由适配器驱动从 ZCode 4.0.0 桌面安装包抽出的独立 headless CLI（`zcode.cjs` 0.18.0）与配套 config provider 文件；使用独立的 `zcode-cli` 目录，无需安装 ZCode 桌面程序或 TUI。bundle 的 `harness-engine-zcode` 行将 `model` 和 `thought` 映射为 ACP 配置项，route env 提供 `ZCODE_BIN`（`zcode-cli/glm/zcode.cjs`）、`ZCODE_NODE`、`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（`zcode-cli/config/provider/zcode-builtin.json`）。模型目录从 ACP `configOptions.model` 实时读取，并用 `modelCatalogSelectionFile` + `modelCatalogWatchFile` 跟随 cc-switch 写入的 `~/.zcode/v2/provider_config.json`：只显示该文件 enabled `providerRules` 中按 `modelOrder`/`personalModelIds` 列出的供应商模型，名称直接用模型 ID，不显示 Coding Plan 或适配器模板内置项；cc-switch 增删、重排模型或切换供应商后自动重探并刷新菜单。当前本机与 cc-switch 一致为 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4`；引擎逐个探测 cc-switch 配置模型，每个模型行都提供自己的实测思考档位（本机三个 GLM-5.3 变体为 low/high/max、默认 max，`glm-5.4` 为 disabled/enabled、默认 enabled），并随重探刷新；静态回退为非 Coding Plan 的 `zcode-bigmodel\glm-5.3-flash`。该默认回退行声明 `contextWindow: 1000000`，ACP 将其作为默认策略继承给实时目录中的其他模型行，因此本机 `glm-5.3-flash`、`glm-5.3-flashx`、`glm-5.3-flashx-legal`、`glm-5.4` 均按 1,000,000 token 窗口显示（智谱官方标称 GLM-5.3 系列支持 1M；ZCode 内置规则对 `glm-5.3.*` 与本机 `provider_config.json` 对 `glm-5.4` 也均声明 1M），不再回落 200K。需另行安装 `npm install -g acp-extension-zcode` 并用 `zcode login` 登录（会话已有 credentials 时可自动复用）；登录后的 prompt、权限与模型可用性尚未验证。

## 引擎控制台与对话界面

- 未设置新会话默认模型时，首轮前在输入框旁的模型菜单选择本次会话的模型；引擎面板展示引擎、模型和推理档位，标出「已选择 / 未选择」，并提供「锁定当前选择」显式锁定。锁定后引擎列表中的每一项只读显示锁图标与「已锁定」，不再显示底部摘要或新建会话入口。输入框模型按钮在锁定后仍保持原色、可悬停；点击或键盘激活会用原生 Toast 提示已锁定，不打开模型菜单。侧栏「引擎」打开独立的全局控制台：总览全部会话的活跃任务、引擎健康与最近调用，切换当前对话不会改变这里的数据；停止运行中的任务需要二次确认。
- 控制台的「引擎与模型」顶部可设置「新会话默认配置」：默认引擎、模型、推理档位和协作模式。保存后，新会话在创建、复用或恢复为空白会话时应用为初始选择，同时同步当前存活的空白根会话的初始选择；默认值不直接绑定，首轮发送或显式点击「锁定当前选择」后才锁定引擎、模型、推理档位与协作模式，已有带历史的会话不受影响。
- Antigravity 的模型目录从生效的 `config.json` 动态读取：默认按 `~/.cc-switch/settings.json` 的 `agyConfigDir`（缺省为 `~/.gemini`）推导 `config/config.json`，也可用 `modelCatalogFile` 显式指定；推导出四个模型族（hydrogen / neon / carbon / argon）及其推理强度、上下文窗口、图片模态和默认选择，ACP 内置的 Orchestrator 不计入目录。`unavailableModels` 默认 `["gemini-4-argon"]`，Schemastery 会在字段缺失时填入默认值，因此覆盖该行的 profile 即使整体替换 `config` 且没写该字段，也会过滤已弃用的 argon；显式 `[]` 可恢复。过滤在动态派生与静态回退之后统一生效；bundle 显式使用同一默认（静态四族仍保留作回退）。文件不可读时回退到 bundle 中的四族静态模型，文件变化后自动刷新菜单。
- 模型菜单里的「协作模式」行使用 DSH 原生 Switch：标签右侧是原生拨动控件，整行可点，直接调用 `remote.agentTeams.setEnabled` 切换当前会话的智能体团队协作。宿主原生「智能体团队协作」二级入口由本插件隐藏。开关的 checked / disabled 表达开启、锁定、读取中或保存中状态，Tooltip 说明原因；`modelSelectionLock` 尚未加载时不启用写入。保存失败沿用宿主 reportFailure。底部不再显示引擎/模型摘要、已锁定、新建会话或进程状态文字；上下文读数在进程读取失败期间沿用最近有效值。
- 控制台的「引擎与模型」编辑各引擎的全局默认模型与空闲释放时间，不会改动任何当前会话。「诊断与运维」必须先显式选择目标会话，才开放模型实测、协作和历史恢复等会消耗额度的工具；未保存的编辑会阻止刷新和切换引擎。首轮锁定后仍可在控制台保存默认模型，供下次选择该引擎时使用。
- 外部引擎支持设置空闲释放时间，在已注册的提供方下添加模型、编辑名称、上下文长度、推理档位和图片输入。编辑已有模型后可「恢复原值」，新增的模型可以移除。请填写提供方实际支持的模型 ID 和能力。原生引擎提供默认模型选择。
- 编辑通过宿主设置服务保存到当前 profile 的 `harness.config.enginePreferences` 与 `harness.config.sessionDefaults`。没有可写设置服务时面板只读。模型覆盖按引擎、提供方、ID 匹配，恢复原值后继续读取共享文件。
- 模型菜单标出已知上下文上限。对话输入框右下角显示占用环、百分比和已用量 / 上限，模型按钮会收起重复的上限标签。悬停数字可查看完整用量和剩余量，宿主提供明细时可点击占用环展开。优先采用运行中引擎最近一次上报的上下文占用（读取失败期间保留最近有效快照），其次使用宿主按最近一次成功请求落盘的输入侧用量与增量估算；输出 token 计入本轮费用，但在成为下一次输入前不计入上下文占用。容量优先采用引擎上报的有效窗口，其次采用模型声明。缺少数据时用「—」标注，已用量和上限都已知时才计算比例。窄窗口优先保留百分比。
- 顶栏右侧「子代理」显示活跃数 / 列表总数，点开可查看各代理的名称和状态。启动中、运行中和等待中的代理计入活跃数。列表包含宿主已加载的本会话子代理，以及 Codex 或 Claude Code 当前进程上报的活跃代理和最近 8 个已结束的代理。进程释放后不再展示该进程的记录。
- 顶栏「后台进程」计入当前会话的常驻引擎和运行中或正在停止的宿主任务。「子进程」统计引擎上报的活动命令，无法覆盖未上报的系统进程。鼠标悬停可查看引擎忙闲和任务数。
- 外部引擎会话的侧栏活动沿用原生分区：引擎上报的子代理显示在「子智能体」，「后台任务」留给宿主原生面板，不再单列每一条外部工具。工具调用实时显示为对话里的原生工具卡（引擎自有工具为 `harness_external`，回环桥接的 `dsh.*` 工具保留原名），不再写成推理文本行。正文按 Markdown 渲染，推理单独流式显示，Codex 推理摘要、Pi 思考增量与 Grok ACP 思考块均映射为原生推理块。Grok 2.x 私有 `_meta.usage` 的单调用读数用于上下文与计费，多调用累计只计费；Pi 的会话统计估算不再覆盖实报占用。

## 本地依赖

从源码加载时，各包的 `lib/index.js` 依赖 `@deepseek-ai/cordis` 等宿主包。把各包的 `node_modules` 链接到能解析这些依赖的 DeepSeek Harness 工作区，再更新 profile 的加载路径。

## 构建

`npm run build` 从依赖链接定位宿主源码工作区，也可读取 `DSH_WORKSPACE`。构建和测试分别在宿主的 `packages/` 下创建临时镜像，以解析宿主的 TypeScript 项目引用。所有选中包通过 `tsc` 和 `tsdown` 后，构建脚本才更新 `lib/`。单独构建引擎也会使用主插件当前的类型。

## 本地验证

| 命令 | 验证内容 |
|---|---|
| `npm test` | 运行主插件、四个外部引擎包和组合补丁的测试 |
| `npm test -- harness-engine-acp` | 单独测试一个包，可在后面追加其他包名 |
| `npm run build -- harness` | 只更新主插件的宿主和客户端产物 |
| `npm run verify:images` | 使用构建后的插件和本地模拟进程，检查图文顺序、图片字节、文本降级和临时文件清理 |
| `npm run verify:pi` | 用本地模拟进程检查 Pi RPC、恢复与 MCP 工具 |
| `npm run verify:client -- --app "<安装目录>/resources/app/dsh"` | 检查桌面模型菜单与插件客户端的注册和释放 |

默认验证使用本地模拟进程。供应商实测由各引擎的 `DSH_LIVE_*` 环境变量启用。排查测试环境时可设置 `KEEP_MIRROR=1` 保留本次测试目录。安装更新后重启桌面端以加载新产物。

## 引擎与图片

会话模式沿用所选的 Agent preset。引擎由模型所属的提供方决定，同一引擎可拥有多个提供方。首轮之后切换组合需要新建会话。

图片输入按模型的 `inputModalities` 配置。省略该字段时默认接收文本，ACP 代理还需声明 `promptCapabilities.image`。Claude 和 Codex 从本地配置发现的新模型沿用路由默认模型的输入类型。

## 文档

- [变更日志](CHANGELOG.md) · [发布入口变更日志](harness-bundle/CHANGELOG.md)
- [工作区结构与清理约定](docs/workspace.md)
- [claude-squad 参考评估](docs/claude-squad-review.md)
- [输入框界面评审的落地边界](docs/composer-ui-triage.md)

## 变更与许可

六包均为 MIT 许可，各自附带 `LICENSE`：`harness-bundle/LICENSE`、`harness/LICENSE`、`harness-engine-acp/LICENSE`、`harness-engine-claude/LICENSE`、`harness-engine-codex/LICENSE`、`harness-engine-pi/LICENSE`；根目录亦提供同一 MIT [LICENSE](LICENSE)。变更见 [CHANGELOG.md](CHANGELOG.md)；发布与验证限制同时记录在 [发布入口 CHANGELOG](harness-bundle/CHANGELOG.md)。源码与问题跟踪：[XiaoleC05/dsh-harness-engines](https://github.com/XiaoleC05/dsh-harness-engines/issues)。
