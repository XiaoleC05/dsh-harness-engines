# 输入框界面评审的落地边界

本轮评审中，只有协作模式控件和引擎菜单锁定态属于 `dsh-harness-engines` 可安全修改的范围；其余条目属于 DSH 宿主或其他插件，本仓库没有通过 DOM 补丁、覆写原生槽位或改写 `app.asar` 硬改。

## 本插件已落地

- **协作模式移出工具行**：注册从 `conversation.input.left` 改为 `conversation.composer.dock`（order 2，位于输入框下方的读数行），不再占用模型 seat 的横向空间。
- **未开启时降噪**：未开启且未锁定时只显示一个 14px 的线框图标按钮；开启后显示「协作模式 · 已开启」。
- **锁定态可读性**：开启且锁定时使用带小锁的只读 `status` 徽章，保持中性浅色文字，不使用灰蓝底或 `disabled` 透明度；未开启且锁定时直接隐藏。
- **引擎菜单锁定态**：引擎行与引擎列表去掉了 `opacity: 0.5`，改用可读的次级文字和锁图标。
- **测试与验证脚本**：更新授权、锁定、错误、隐藏条件与槽注册断言；README 文案同步为 dock 位置。

## 需要 DSH 宿主或其他插件

| 条目 | 当前归属 | 不能在本仓库落地的原因 |
|---|---|---|
| 合并/重排权限与模式、统一工具行胶囊 | `dsh-client-ui-conversation` 与权限/预设插件 | 工具行布局、权限槽位与预设 chip 由宿主拥有，本插件只拥有协作控件 |
| 模型菜单外露模型名、调整选择器布局 | `dsh-client-ui-model-selection` | 原生 seat 与菜单由宿主渲染；插件只能通过移除自己的工具行占位来把宽度还给它 |
| 预设提问移到回复下方或输入框建议行 | 已安装插件 `dsh-assist-suite` | 不在 `dsh-harness-engines` 仓库内 |
| 提示词润色、语音按钮统一 | 已安装插件 `dsh-assist-suite` | 不在本仓库内 |
| 进度条做成输入框吸附顶栏、完成后折叠 | `@deepseek-ai/dsh-timeline` 的 TaskDock；它已注册到 DSH 0.3.0-rc.3 的 `conversation.input.dock`（输入框上方） | 归属时间线插件/宿主，本插件不接管该槽位 |
| 发送按钮空态样式、统一弹层宽度/圆角/行高 | `dsh-client-ui-conversation` / `dsh-client-ui-model-selection` / 宿主弹层基础库 | 宿主控件与主题规范 |
| 精简底部遥测（tok/s、缓存命中、用量） | `dsh-client-ui-chat` 的 `activity` / `usage` 槽位；内置 ContextMeter 属 `dsh-client-ui-conversation` | 属于宿主的统计读数；覆写原生槽位 ID 会影响其他会话视图，未采用 |

## 后续建议

1. 在 DSH 宿主侧做一次工具行与输入框下方读数的统一布局评审；本插件不再向工具行添加文字控件。
2. 若要实现「回复下方快捷追问」或遥测折叠，分别向对应插件/宿主提需求，并保留用户关闭入口。
3. 本插件后续新增输入区控件时，优先使用 `conversation.composer.dock` 或菜单项，并默认采用轻量图标 + 状态徽章，避免长期占用模型可见宽度。
