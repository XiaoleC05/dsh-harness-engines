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
