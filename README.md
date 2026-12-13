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

Claude Code 引擎只读取 profile 里 `settingsFile` 指向的现有 `settings.json`。CC Switch 写在该文件 `env` 中的当前供应商；这个插件不启动 CLI 去改它，也不把文件复制进仓库。

Codex 引擎只读取 profile 里 `configFile` 指向的现有 `config.toml`，并且只用顶层 `model` 等目录字段。供应商密钥留在原来的 Claude / Codex 目录里。本仓库不包含这些配置，也不包含 API key。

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

会话模式沿用所选的 Agent preset。引擎由模型所属的提供方决定，同一引擎可拥有多个提供方。侧栏引擎面板只展示当前选择，切换入口在输入框旁的模型菜单。首轮之后切换组合需要新建会话。

组合补丁与本机桌面配置都为模板里的 11 个模型声明了 `inputModalities: [text, image]`。请按实际提供方能力配置，纯文本模型可设为 `[text]`。省略该字段时默认只接收文本。ACP 代理还需要声明 `promptCapabilities.image`。Claude 和 Codex 从本地配置发现的新模型沿用路由默认模型的输入类型。

