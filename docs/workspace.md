# 工作区结构

本仓库在 DSH 桌面端内注册六个包，源码与运行入口同目录提交，便于离线打包、校验和回滚。

## 目录

| 路径 | 职责 | 维护方式 |
|---|---|---|
| [`harness/`](../harness/README.zh.md) | 主插件：会话绑定、引擎注册表、全局引擎控制台、输入框协作开关 | 改 `src/`，构建 `lib/` |
| [`harness-engine-acp/`](../harness-engine-acp/README.zh.md) / `-claude/` / `-codex/` / `-pi/` | 外部引擎适配器 | 改 `src/`，构建 `lib/` |
| [`harness-bundle/`](../harness-bundle/README.zh.md) | profile 组合补丁与默认引擎路由 | 改 `cordis.patch.yml`，不手改已安装 profile |
| `scripts/` | 构建、测试、桌面打包安装、客户端与图片验证 | 只保留当前维护入口；`acp-probe.mjs` 是手动 ACP 探针 |
| `docs/` | 维护约定与调研记录 | 随代码一起提交 |
| `lib/`、`lib/types/` | 构建生成的运行产物与类型导出 | 由 `node scripts/build.mjs` 生成，勿手改；与 `src/` 同提交 |
| `node_modules/`、`.workbuddy-ai/` | 本地依赖与旧工作记忆 | 已被 `.gitignore` 忽略，不提交 |

## 维护约定

- 修改顺序：改 `src/` 与测试 → `node scripts/build.mjs <包名>` → `node scripts/test.mjs <包名>` → 检查 `git diff --check` → 提交源码、构建产物和对应文档。
- 不做 DSH 安装包原地补丁。原生菜单的版本、构建产物和源码路径不兼容时，把能力放回插件：宿主守卫、本插件控件与明确测试；不要改写 `app.asar`。
- 安装到桌面 profile 用 `scripts/desktop.mjs`；升级后保留当前安装目录和其 `backup/package.json` 指向的上一组压缩包，其余旧目录验证无引用后再删。
- 会话默认值、引擎偏好走 profile 设置（`enginePreferences` / `sessionDefaults`）；不改写 `cordis.patch.yml` 里的用户行。
- 大型调研和已完成任务规格放在 `docs/`；过期补丁、旧规格与个人记忆移出仓库或删除，不留在未跟踪列表里。

## 清理记录

- 2026-12-16：旧 `app.asar` 菜单锁定脚本和 `specs/001-engine-console` 从工作区移除；根因由插件内守卫、默认路由回退和输入框协作开关替代。
- 2026-12-16：清理已合并的旧分支，归档后删除两个过期 stash；旧 `.workbuddy-ai` 记忆移到仓库外本地归档。
- 旧安装包按“当前 + 直接上一组备份”规则收口，不保留无引用的 `dsh-engines-*` 目录。
