# dsh-harness-engines

在 DeepSeek Harness 里为每个会话选择 DeepSeek、Claude Code、Codex、Pi、Antigravity（ACP）或 Grok Build（ACP），并在首轮后锁定引擎和模型。

| 目录 | 包名 | Cordis 插件 id |
|---|---|---|
| `harness` | `dsh-harness` | `harness` |
| `harness-engine-acp` | `dsh-harness-engine-acp` | `harness-engine-acp` |
| `harness-engine-claude` | `dsh-harness-engine-claude` | `harness-engine-claude` |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `harness-engine-codex` |
| `harness-engine-pi` | `dsh-harness-engine-pi` | `harness-engine-pi` |
| `harness-bundle` | `dsh-harness-bundle` | 组合补丁，不单独占一个运行中的 id |

## 桌面安装与维护

已有本地压缩包安装的桌面 profile 可用以下命令校验打包和已安装版本。把 `$env:DSH_PROFILE_DIR` 换成目标 profile 目录可在普通 PowerShell 中运行。

```powershell
node scripts/desktop.mjs --profile "$env:DSH_PROFILE_DIR"
node scripts/desktop.mjs --profile "$env:DSH_PROFILE_DIR" --check
```

第一条在临时目录打包并校验入口哈希，结束后清理本次产物。第二条比较已安装的入口与检出目录。升级已有的 hoisted 安装时，在第一条命令后加 `--apply --pnpm "C:\path\to\pnpm.cjs"`。安装脚本在暂存目录离线解析包，校验后备份并更新插件。

桌面压缩包保留运行入口、类型声明、源码导出、说明文档、中英文语言资源和组合补丁。构建缓存只存在于构建镜像，源码映射保留在检出目录用于调试。

清理旧安装包时，先检查所有 profile 的清单、锁文件和当前安装备份的引用。保留运行中的 `dsh-engines-*` 目录，以及它的 `backup/package.json` 指向的上一组压缩包。校验两组都能读取后，可删除无引用的旧目录。

从源码开发时，也可在桌面 profile 的 `cordis.patch.yml` 中用 `insert` 将 `name` 指向构建入口。把示例中的路径换成实际检出目录。同一份 ACP 插件可插入两行，用不同的 `id` 和 `config` 区分。

```yaml
- insert:
    - id: harness
      name: 'D:\work\dsh-harness-engines\harness\lib\index.js'
    - id: harness-engine-antigravity
      name: 'D:\work\dsh-harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-grok-build
      name: 'D:\work\dsh-harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-claude-code
      name: 'D:\work\dsh-harness-engines\harness-engine-claude\lib\index.js'
    - id: harness-engine-codex
      name: 'D:\work\dsh-harness-engines\harness-engine-codex\lib\index.js'
    - id: harness-engine-pi
      name: 'D:\work\dsh-harness-engines\harness-engine-pi\lib\index.js'
```

组合包按包名解析同一组引擎。模型路由和 CLI 配置见 [组合补丁](harness-bundle/cordis.patch.yml)。

## CC Switch 与现有配置

Claude Code 从 `settingsFile` 指向的 `settings.json` 读取当前供应商的模型。Codex 合并路由模型、`configFile` 中的主模型和各 profile 模型，以及 `model_catalog_json` 里的可见模型，按 ID 去重。没有指定目录时，Codex 会尝试同目录的 `models_cache.json`。显式指定的路由环境变量 `CODEX_HOME` 优先，否则启动进程时使用 `configFile` 所在目录。修改共享文件后模型菜单会刷新。

侧栏「引擎」控制台读取本机 `~/.cc-switch` 的供应商名称及当前选中状态。Windows 支持从开始菜单快捷方式打开 CC Switch。在 CC Switch 中切换供应商后，点「刷新数据」重新读取。插件不改写 CC Switch 数据库或密钥。已启动的进程可能沿用原有环境，切换后建议新建会话。

Antigravity 通过 `PATH` 中的 `agy` 启动器加载 CC Switch 网关配置。Pi 原生登录与 CC Switch `models.json` 接入见 [Pi 引擎说明](harness-engine-pi/README.md)。

## 引擎控制台与对话界面

- 未设置新会话默认模型时，首轮前在输入框旁的模型菜单选择本次会话的模型。侧栏「引擎」打开独立的全局控制台：总览全部会话的活跃任务、引擎健康与最近调用，切换当前对话不会改变这里的数据；停止运行中的任务需要二次确认。
- 控制台的「引擎与模型」顶部可设置「新会话默认配置」：默认引擎、模型、推理档位和协作模式。保存后，新会话在创建、复用或恢复为空白会话时自动应用，同时同步当前存活的空白根会话并立即绑定；设置默认模型后，引擎、模型、推理档位与协作模式立即锁定，已有带历史的会话不受影响。未设置默认模型时仍在首轮绑定。
- 输入框下方 dock 状态栏有轻量「协作模式」控件：未开启时只显示图标，开启后显示状态，锁定时变为带小锁的只读徽章，不再占用输入框工具行；模型菜单中的原生团队入口仍可用，但同样受宿主锁定。
- 控制台的「引擎与模型」编辑各引擎的全局默认模型与空闲释放时间，不会改动任何当前会话。「诊断与运维」必须先显式选择目标会话，才开放模型实测、协作和历史恢复等会消耗额度的工具；未保存的编辑会阻止刷新和切换引擎。首轮锁定后仍可在控制台保存默认模型，供下次选择该引擎时使用。
- 外部引擎支持设置空闲释放时间，在已注册的提供方下添加模型、编辑名称、上下文长度、推理档位和图片输入。编辑已有模型后可「恢复原值」，新增的模型可以移除。请填写提供方实际支持的模型 ID 和能力。原生引擎提供默认模型选择。
- 编辑通过宿主设置服务保存到当前 profile 的 `harness.config.enginePreferences` 与 `harness.config.sessionDefaults`。没有可写设置服务时面板只读。模型覆盖按引擎、提供方、ID 匹配，恢复原值后继续读取共享文件。
- 模型菜单标出已知上下文上限。对话输入框右下角显示占用环、百分比和已用量 / 上限，模型按钮会收起重复的上限标签。悬停数字可查看完整用量和剩余量，宿主提供明细时可点击占用环展开。优先采用运行中引擎最近一次上报的上下文占用，其次使用宿主按最近一次成功请求落盘的输入侧用量与增量估算；输出 token 计入本轮费用，但在成为下一次输入前不计入上下文占用。容量优先采用引擎上报的有效窗口，其次采用模型声明。缺少数据时用「—」标注，已用量和上限都已知时才计算比例。窄窗口优先保留百分比。
- 顶栏右侧「子代理」显示活跃数 / 列表总数，点开可查看各代理的名称和状态。启动中、运行中和等待中的代理计入活跃数。列表包含宿主已加载的本会话子代理，以及 Codex 或 Claude Code 当前进程上报的活跃代理和最近 8 个已结束的代理。进程释放后不再展示该进程的记录。
- 顶栏「后台进程」计入当前会话的常驻引擎和运行中或正在停止的宿主任务。「子进程」统计引擎上报的活动命令，无法覆盖未上报的系统进程。鼠标悬停可查看引擎忙闲和任务数。
- 外部引擎会话的侧栏活动沿用原生分区：引擎上报的子代理显示在「子智能体」，引擎进程显示在「后台任务」，不再单列每一条外部工具。工具调用实时显示为对话里的原生工具卡（引擎自有工具为 `harness_external`，回环桥接的 `dsh.*` 工具保留原名），不再写成推理文本行。正文按 Markdown 渲染，推理单独流式显示，Codex 推理摘要、Pi 思考增量与 Grok ACP 思考块均映射为原生推理块。Grok 2.x 私有 `_meta.usage` 的单调用读数用于上下文与计费，多调用累计只计费；Pi 的会话统计估算不再覆盖实报占用。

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

- [工作区结构与清理约定](docs/workspace.md)
- [claude-squad 参考评估](docs/claude-squad-review.md)
- [输入框界面评审的落地边界](docs/composer-ui-triage.md)
