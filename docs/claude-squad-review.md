# claude-squad 参考评估

**结论：值得借鉴工作区状态机和变更视图，不值得直接引入代码。** 评估对象为 [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) 的 `070eb938`（2026-12-16 查询，[提交](https://github.com/smtg-ai/claude-squad/commit/070eb9387cda2be2e64aa1a32ee81be160c457a1)）。置信度：事实部分来自仓库源码与 GitHub API；与 DSH 的集成效果未实跑。

## 已核实事实

| 项 | 结果 |
|---|---|
| 许可与形态 | AGPL-3.0；Go/TUI（Bubble Tea），依赖 `tmux` 与 `gh`，独立 CLI，不是 DSH 插件。[LICENSE](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/LICENSE.md) |
| 维护状态 | 最新 release v1.0.20（2026-08-20）；HEAD 提交 2026-11-13；stars ≈ 8,985，核心贡献者少，维护节奏慢。 |
| 实例模型 | 每个实例绑定一个 tmux 会话 + 一个 git worktree；记录 Title、Branch、baseCommitSHA、状态（Running/Ready/Loading/Paused）等。[instance.go](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/session/instance.go) |
| 暂停与恢复 | 暂停时先提交改动（`--no-verify`）、保留分支并移除 worktree，之后可从分支重建；显式从已有分支创建时保留分支。[worktree_ops.go](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/session/git/worktree_ops.go) |
| diff 基线 | `git add -N .` 纳入未跟踪文件后对 base commit 做 diff，`--numstat` 给轻量列表。 |
| 自动接受 | 轮询 tmux pane 文本并发送回车；没有结构化权限模型。 |
| GitHub 流程 | 只有用户触发的 commit + push + `gh repo sync`；没有自动合并、PR 创建、checks 或 review 流程。 |

## 可借鉴

1. worktree 生命周期：记录 `baseCommit` 与 `existingBranch`；暂停时提交可选项、保留分支、撤销 worktree；恢复前校验并重建；启动失败回滚清理。
2. 变更基线：`git add -N .` + 固定基线 diff，适合后续工作区/变更审查面板。
3. 单写入者与命名空间：旧 daemon 退出后新进程再接管；分支与 tmux 使用统一前缀和上限，避免无界增长。

## 不建议引入

- 不复制 AGPL 代码；即使用不同语言重写，也先独立设计流程，避免衍生作品争议。
- 不复刻 tmux/PTY 抓屏与固定文案匹配；DSH 已有结构化事件、审批与子进程上报。
- 不引入全局自动回车；DSH 按会话和工具的 `allow` / `ask` / `reject` 边界不能被文本匹配替代。
- 不引入 `git add .` + `--no-verify` 自动提交或第二套推送/合并旁路；GitHub 流程继续走 `github_workflow`，保留 hooks、checks 和人工确认。
- 不照搬全局 JSON 状态；DSH 的 Session 日志与 projection 已按会话保存绑定。

## 落地建议

1. **P0（不改插件代码）**：验证官方 `@deepseek-ai/dsh-experimental-forge-bundle` 的 worktree 与外部引擎会话能否配合：在任务 worktree 内启动 Claude Code / Codex 会话，检查 cwd、文件改动、空闲释放后的 resume 和 `github_workflow`。通过则不引入 claude-squad。
2. **P1（仅在确认宿主缺口后）**：做一个可选的会话工作区层：记录 `repoRoot` / `worktreePath` / `branch` / `baseCommit` / `ownedByPlugin`；提供显式的新建、暂停、恢复、删除动作；PR/合并/检查交给宿主；禁止跳过 hooks 和无差别暂存。
3. **P2**：暂不做代码级复用。

## 未验证

- 未运行 claude-squad 的测试或构建；未实测 Windows 下 tmux。
- 未实测 DSH forge bundle 与 `dsh-harness-engines` 外部引擎会话的配合，这是 P0 的验证项。
