# Claudian 聊天面板设计规范 v0.1

v0.1 已用于聊天输入区的 `@`、`/`、当前会话的后台 Task，以及 Inline Edit 的候选弹层。模型面板与会话历史作为邻近参考。初次评审基于 `d761adc33`，包含 `/` 的 #765、#766、#768，Task 的 #777–#781，以及模型面板高度修复 #782。

## 实施前的评审结论

| 优先级 | 问题 | 证据与预期 |
| --- | --- | --- |
| P1 | `@` 在同一位置无法重新打开 | 浅色和深色 Obsidian 中，输入 `@` → Esc → Backspace → 重输 `@`，候选保持关闭。删除触发符后应结束该次关闭状态。保留 Esc 后继续补写原查询时的关闭行为。见 [查询生命周期](../src/shared/mention/MentionDropdownController.ts#L193) 和 [关闭状态](../src/shared/mention/MentionDropdownController.ts#L285)。 |
| P1 | Stop 被拒绝时缺少反馈 | 在原生面板中注入返回 `false` 的 Task source，当前行仍在且按钮可再次点击，界面没有反馈。DeepSeek 和 Grok 都有请求未获接受时返回 `false` 的路径。反馈应仅在同一来源、同一任务仍有效且可操作时出现。任务自然结束、切换会话、旧绑定回包时静默处理。见 [Stop UI](../src/features/chat/ui/BackgroundTasksControl.ts#L106)、[DeepSeek](../src/providers/deepseek/execution/DeepSeekExecutionSession.ts#L170) 和 [Grok](../src/providers/grok/execution/GrokBackgroundTasks.ts#L63)。 |
| P1 | 任务更新打断键盘操作 | Obsidian 中聚焦 Stop 后，任务进入 `stopping` 或被移除，焦点离开控件。最后一条消失时焦点落到 `BODY`。焦点在任务列表内时应接续到下一可操作行、上一可操作行、Task 触发器或输入区。见 [任务刷新](../src/features/chat/ui/BackgroundTasksControl.ts#L72)。 |
| P2 | 停止中只有禁用态 | 原生面板中的禁用按钮仍显示「停止」，仅附带 `aria-busy`。持久等待时显示「正在停止…」，动作位提前预留空间。见 [任务行](../src/features/chat/ui/BackgroundTasksControl.ts#L84)。 |
| P2 | `/` 的窄栏信息层级与本地化需要收口 | 260px 侧栏中，`/add-dir` 的参数显示为 `[path…`，同行「填入命令」仍完整。中文宿主中也出现英文的加载状态。窄栏优先保留命令名及区分结果所需的信息，普通插入提示可收敛到选中行或统一快捷键区。将面板自有的空态、加载和重试文案接入 i18n。见 [行布局](../src/style/features/slash-commands.css#L62) 和 [发现状态](../src/shared/components/SlashCommandDropdown.ts#L560)。 |
| P2 | Inline Edit 的 `@` 有视口裁切风险 | 代码审查发现固定定位总是向上展开，最小宽度 280px，使用全局 window 高度，缺少视口内回退。`/` 已有按所属窗口计算的上下翻转和横向约束。将两者纳入同一个定位原语的验收。该项尚无原生边缘场景复现。见 [@ 定位](../src/shared/mention/MentionDropdownController.ts#L748) 和 [/ 定位](../src/shared/components/SlashCommandDropdown.ts#L639)。 |

## 面板类型

| 面板 | 使用场景 | 焦点与行为 |
| --- | --- | --- |
| `@` 上下文候选 | 找文件、目录、Agent 或 MCP 条目，区分浏览与插入 | 输入框持有焦点，候选使用 Listbox 和 `aria-activedescendant`。↑↓选候选，Enter/Tab 选择，Esc 返回上一级或关闭。目录入口有持久可见的浏览提示。文件路径继续用于区分同名结果。 |
| `/` 命令面板 | 查找会话操作、命令和技能 | 沿用输入框候选模式。保留现有分组和快捷键区。明确显示会立即执行的会话动作。命令名可用等宽字，参数和描述按空间降级。Provider 发现状态与重试位于候选列表语义之外。 |
| 后台 Task | 查看当前会话仍在运行的任务并逐条停止 | Composer 上方的行内展开列表。触发器显示运行数并有 `aria-expanded`、`aria-controls`。列表使用原生列表和按钮。Tab 进入操作，Esc 关闭，任务变化时只在焦点原本位于任务区域内才迁移焦点。 |
| 模型与会话历史 | 搜索、筛选、继续会话或设置模型 | 可复用表面、文字、焦点和滚动样式。保留各自的搜索、筛选、动作和高度约束。 |

`@` 的目录浏览、`/` 的命令执行和 Task 的停止都由现有功能所有者处理。共享层负责表面、行布局、分组、状态消息和定位。任务来源、终止语义和会话隔离仍由现有执行契约表达。

## 视觉原语

以下是首轮实现的起点，数值在 Obsidian 实机验收后定稿。尺寸使用 CSS px，字号以宿主 UI 字号为基准。

| 原语 | 规则 |
| --- | --- |
| 表面 | 背景用 `--background-primary`，边框用 `--background-modifier-border`，圆角用 `--radius-m`，边框 1px。弹层用 `--shadow-s`，Task 行内表面靠边框界定。 |
| 间距 | 面板内边距 4px，行内水平内边距 8px，图标与正文间距 8px，候选行最小高度 40px。以 4px 和 8px 两档间距为主。 |
| 行结构 | 首列为 24px 图标槽，图标 16px。中间是主标签和可选的路径、描述或类型。末列为浏览、执行或行操作，按内容预留宽度。Task 的描述可换行，停止操作保留在可见区域。 |
| 字体 | 主标签用 `--font-ui-small` 与 `--text-normal`，辅助信息用 `--font-ui-smaller` 与 `--text-muted`。命令 token 和参数可以使用 `--font-monospace`。 |
| 交互态 | 候选默认透明，悬停用宿主 hover 色。当前候选沿用 `@` 的强调色浅底与起始侧 2px 标记。真实按钮沿用现有按钮规则，以轮廓表达键盘焦点。Task 状态同时有文字和视觉变化。 |
| 状态与分组 | 分组标题轻量显示，只有存在多个组时才拉开层级。空态、加载、错误和重试保持同一阅读位置。任务终止后从活跃列表移除。 |
| 窄栏与定位 | 260px 侧栏优先保留主标签及真实动作。普通提示与可省略的元数据先收敛，关键路径或参数仍需可辨认。弹层绑定当前窗口，预留 8px 视口边距，按可用空间选择向上或向下。列表滚动，快捷键区保持可见。 |

## 实现入口

- [共享面板样式](../src/style/components/chat-panels.css) 负责表面、间距、选中态、图标和反馈文案布局。`@`、`/` 接入候选行，Task 展开列表接入行内表面。
- [固定定位逻辑](../src/shared/components/positionFixedPanel.ts) 绑定输入所在窗口。Inline Edit 将弹层挂在文档内独立的样式容器，由编辑会话在退出时清理。
- 模型和历史面板后续复用基础样式时，需验证模型筛选后的列表可用高度、会话历史的会话状态和行操作。

## 验收

- **视觉**：Obsidian 浅色、深色，各测 260px、360px 及展开聊天。覆盖长文件名、同名文件路径、长命令与参数、长任务描述、滚动及焦点可见性。Inline Edit 补测视口边缘和独立窗口。
- **候选**：测试键盘、鼠标、中文 IME、Esc 后重新触发、目录返回和无匹配。确认 Enter/Tab 提示和实际行为一致。发现状态覆盖加载、空结果、失败和可用的重试。
- **任务**：覆盖单任务、多任务、停止中、拒绝、自然结束、切换会话、旧来源回包。当前行消失后验证实际焦点落点。Provider 实测按各自支持的任务类型和停止语义验收。
- **实现复验**：隔离 Obsidian 1.15.0，使用生产构建和测试 vault。在浅色 360px、深色 260px 侧栏验证三个面板。确认 `@` 在原位重输后打开，`/` 的参数完整显示，Task 拒绝时给出提示，停止中显示文字，最后一条消失后焦点回到输入区。Inline Edit 用模拟锚点坐标验证两个真实弹层向下翻转及右侧 8px 留白。Task 使用注入状态，真实 provider Stop 和独立窗口仍待验收。
