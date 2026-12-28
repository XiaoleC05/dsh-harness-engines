# AGENTS.md

本文件是当前仓库唯一手写的 AI 协作说明（保持 ≤100 行 / <4 KiB）。

## 1. 仓库边界与目录约定

- 仓库用途与范围：为 DeepSeek Harness 提供「按会话绑定引擎」的插件套件：`dsh-harness` 主插件、`harness-engine-acp/claude/codex/pi` 四个外部引擎包、`harness-bundle` 组合发布入口。非目标：不做与宿主集成无关的通用工具。
- 关键目录与入口：`harness/src`（宿主与客户端）、`harness-engine-*/src`（引擎适配器）、`harness-bundle/cordis.patch.yml`（组合补丁）、`scripts/`（构建/测试/验证/发布打包）、`specs/`（协议契约）、根 `README.md`、`CHANGELOG.md`。
- 敏感/禁止随意改动的路径：`.github/workflows/*` 及门禁规则（未经用户明确批准严禁修改）；`scripts/release-pack.mjs` 的发布 manifest 规范（决定六个 Release 资产的确定性）。

## 2. 真实本地验证命令

```text
npm test                                  # 全量 Vitest（六个包），依赖本地 DSH 宿主工作区
npm test -- harness-engine-acp            # 单包测试（可追加其他包名）
npm run build                             # 全六包 tsc + tsdown，同样依赖宿主工作区
node --test scripts/release-pack.test.mjs # 发布打包确定性测试；无宿主依赖，CI（repo-check）运行它
npm run verify:images / npm run verify:pi # 本地模拟进程验证（可选）
```

宿主工作区通过各包 `node_modules` 里的链接（或 `DSH_WORKSPACE` 环境变量）解析；GitHub Actions 没有宿主工作区，只能运行 release-pack 测试。

## 3. 交付证据要求

- 每次改动交付必须**实际运行**对应的构建、测试或检查命令，并在结果中如实汇报：执行命令、退出码、关键结果。
- 无法运行或未实测的项目必须明确标为「未验证」并说明原因，**严禁伪造或臆测验证结果**。

## 4. GitHub About 元数据与 PR 规范

- 保持 GitHub About 的 `description`、`homepage`、`topics` 与仓库实际用途一致，并用 `gh repo view XiaoleC05/dsh-harness-engines --json description,homepageUrl,repositoryTopics,visibility` 读回核对。
- 公开仓库根目录提供 MIT `LICENSE`（与各包 LICENSE 同版权行），不得删除。
- PR 描述按 `.github/pull_request_template.md` 写清三项：改动内容、验证命令与结果、影响范围与未验证项。

## 5. CI 失败排障 SOP 与禁改门禁铁律

1. 定位失败任务：`gh pr checks --required -R XiaoleC05/dsh-harness-engines` 或 `gh run list --branch <branch> --limit 5`，取得 `RUN_ID` 与 `JOB_ID`。
2. 定向拉取失败日志：`gh run view <RUN_ID> --job <JOB_ID> --log-failed`（仅取首个可行动报错附近约 80 行）。若运行未结束、输出为空、出现 `UNKNOWN STEP`、超 25 job 日志缺失或仅 annotation 报错，改用 `gh run view <RUN_ID> --json status,conclusion,jobs` 与网页 Checks 页面核查。
3. 尽量先在本地复现同一失败命令 → 修复代码 → 本地重跑通过 → 推送重跑 CI → 汇报命令、退出码、结果与未验证项。
4. **硬停止规则**：未经用户明确批准，**严禁**修改 `.github/workflows/*`、放宽或删除门禁检查、删除或跳过测试断言、或添加 linter 禁用注释来换取 CI 通过；怀疑门禁规则自身有误时，立即停止并附上日志与根因证据交由用户决定。
