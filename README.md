# dsh-harness-engines

DeepSeek Harness 的按会话引擎插件。每个 Session 锁定一套引擎和模型：原生 DeepSeek、Claude Code、Codex、Antigravity（ACP）或 Grok Build（ACP）。这不是 DeepSeek Harness 本体的第二份拷贝。

目录名和 Cordis 插件 id 保持宿主已经在加载的名字。`package.json` 的包名是本地的 `dsh-harness*`，不是已发布的 `@deepseek-ai` 包。桌面不按包名解析，而是按下面的 `lib/index.js` 绝对路径加载。

| 目录 | 包名 | Cordis 插件 id |
|---|---|---|
| `harness` | `dsh-harness` | `harness` |
| `harness-engine-acp` | `dsh-harness-engine-acp` | `harness-engine-acp` |
| `harness-engine-claude` | `dsh-harness-engine-claude` | `harness-engine-claude` |
| `harness-engine-codex` | `dsh-harness-engine-codex` | `harness-engine-codex` |
| `harness-bundle` | `dsh-harness-bundle` | 组合补丁，不单独占一个运行中的 id |

## 桌面 profile 怎么挂上

在桌面 profile 的 `cordis.patch.yml` 里用 `insert`，把 `name` 指到本仓库的构建入口。同一份 ACP 插件可以插两行（Antigravity 与 Grok Build），用不同的 `id` 和 `config` 区分。

```yaml
- insert:
    - id: harness
      name: 'D:\05_Code\dsh-harness-engines\harness\lib\index.js'
    - id: harness-engine-antigravity
      name: 'D:\05_Code\dsh-harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-grok-build
      name: 'D:\05_Code\dsh-harness-engines\harness-engine-acp\lib\index.js'
    - id: harness-engine-claude-code
      name: 'D:\05_Code\dsh-harness-engines\harness-engine-claude\lib\index.js'
    - id: harness-engine-codex
      name: 'D:\05_Code\dsh-harness-engines\harness-engine-codex\lib\index.js'
```

`harness-bundle/cordis.patch.yml` 是同一组行的模板，其中的 `name` 写成包名。正在使用的桌面 profile 用上面的绝对路径，不走包名。

## CC Switch 与现有配置

Claude Code 从 `settingsFile` 指向的 `settings.json` 读取当前供应商的模型。Codex 合并路由模型、`configFile` 中的主模型和各 profile 模型，以及 `model_catalog_json` 里的可见模型，按 ID 去重。没有指定目录时，Codex 会尝试同目录的 `models_cache.json`。显式指定的路由环境变量 `CODEX_HOME` 优先，否则启动进程时使用 `configFile` 所在目录。修改共享文件后模型菜单会刷新。

侧栏「引擎」页读取本机 `~/.cc-switch` 的供应商名称及当前选中状态。Windows 支持从开始菜单快捷方式打开 CC Switch。在 CC Switch 中切换供应商后，点「刷新」重新读取。插件不改写 CC Switch 数据库或密钥。已启动的进程可能沿用原有环境，切换后建议新建会话。

## 引擎页与对话界面

- 首轮前，在引擎页点「用于当前会话」或在输入框旁的模型菜单选择模型。首轮锁定后仍可保存默认模型，供下次选择该引擎时使用。
- 外部引擎支持设置空闲释放时间，在已注册的提供方下添加模型、编辑名称、上下文长度、推理档位和图片输入。编辑已有模型后可「恢复原值」，新增的模型可以移除。请填写提供方实际支持的模型 ID 和能力。原生引擎提供默认模型选择。
- 编辑通过宿主设置服务保存到当前 profile 的 `harness.config.enginePreferences`。没有可写设置服务时面板只读。模型覆盖按引擎、提供方、ID 匹配，恢复原值后继续读取共享文件。
- 模型菜单标出已知上下文上限。对话输入框右下角显示占用环、百分比和已用量 / 上限，模型按钮会收起重复的上限标签。悬停数字可查看完整用量和剩余量，宿主提供明细时可点击占用环展开。优先采用引擎最近一次上报的上下文用量，其次使用宿主的估算。缺少数据时用「—」标注，已用量和上限都已知时才计算比例。窄窗口优先保留百分比。
- 顶栏右侧「子代理」显示活跃数 / 列表总数，点开可查看各代理的名称和状态。启动中、运行中和等待中的代理计入活跃数。列表包含宿主已加载的本会话子代理，以及 Codex 或 Claude Code 当前进程上报的活跃代理和最近 8 个已结束的代理。进程释放后不再展示该进程的记录。
- 顶栏「后台进程」计入当前会话的常驻引擎和运行中或正在停止的宿主任务。「子进程」统计引擎上报的活动命令，无法覆盖未上报的系统进程。鼠标悬停可查看引擎忙闲和任务数。

## 本地依赖

已提交的 `lib/index.js` 在运行时要解析 `@deepseek-ai/cordis` 等宿主包。本机各包下的 `node_modules` 是指向 DeepSeek Harness 安装目录的联接，已写入 `.gitignore`，不会进入 Git。换一台机器时，需要有一份能解析这些宿主包的安装，再把 profile 的 `name` 改成那份检出里的 `lib/index.js`。

## 构建

这些包是从 DeepSeek Harness 工作区的 `packages/<group>/<package>/` 抽出来的，tsconfig 的 `../../../tsconfig.base.json`、`../../core/agent` 和 `harness/tsdown.config.ts` 的 `../../client/tsdown.client.ts` 都按那个深度解析，而且打包器 `tsdown` 只从工作区里解析。所以仓库里不能就地构建。

`npm run build` 沿 `node_modules` 联接找到宿主工作区，也可以通过 `DSH_WORKSPACE` 指定路径。构建和测试各自在宿主的 `packages/` 下创建独立的 `.dsh-harness-*` 临时目录，结束时只清理本次目录。构建使用宿主的 `tsc` 和 `tsdown`，所有选中包编译成功后才复制回 `lib/`。单独构建引擎时也会先从本次源码生成 Harness 类型。

宿主按绝对路径加载 `lib/index.js`，所以改完源码必须重新构建；`src` 与 `lib` 不同步时，跑起来的仍是旧产物。

## 本地验证

| 命令 | 验证内容 |
|---|---|
| `npm test` | 通过宿主 Vitest 运行全部五个包的源码测试，包括客户端和组合补丁 |
| `npm test -- harness-engine-acp` | 单独测试一个包，可在后面追加其他包名 |
| `npm run build -- harness` | 只更新主插件的宿主和客户端产物 |
| `npm run verify:images` | 使用构建后的插件和本地模拟进程，检查图文顺序、图片字节、文本降级和临时文件清理 |

以上测试无需登录供应商。排查测试环境时可设置 `KEEP_MIRROR=1` 保留本次测试目录。更新宿主插件后需要重启桌面端。

## 引擎与图片

会话模式沿用所选的 Agent preset。引擎由模型所属的提供方决定，同一引擎可拥有多个提供方。首轮之后切换组合需要新建会话。

组合补丁与本机桌面配置都为模板里的 11 个模型声明了 `inputModalities: [text, image]`。请按实际提供方能力配置，纯文本模型可设为 `[text]`。省略该字段时默认只接收文本。ACP 代理还需要声明 `promptCapabilities.image`。Claude 和 Codex 从本地配置发现的新模型沿用路由默认模型的输入类型。

