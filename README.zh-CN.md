# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**在 Obsidian 里逐行审阅 AI 的改稿。**

给回复和文件改动加批注，一次发回全部意见。想保留一篇笔记的修改、撤销另一篇？在变更列表里单独恢复符合条件的文件，对话照常继续。

Oh My Claudian 是 [Claudian](https://github.com/YishenTu/claudian) 的独立维护分支，支持 10 种本地 CLI Agent。你可以把 Claude Code 的工作交给 Codex，发送前亲自删改交接内容。

[安装插件](https://community.obsidian.md/plugins/oh-my-claudian) · [快速开始](#快速开始) · [与 Claudian 对比](#与-claudian-对比) · [支持的提供商](#支持的提供商) · [排障](docs/troubleshooting.md) · [English](README.md)

![在 Obsidian 中给回复和文件差异加批注，集中反馈后单独撤销研究笔记的修改](assets/ReviewWorkflow.gif)

*在 Obsidian 桌面版的示例库中录制。批注和文件撤销为实际操作，模型回复、工具事件和反馈发送使用模拟数据。[跟着演示操作](docs/demo.md#review-edits-and-undo-one-file) · [查看原版演示](assets/ProjectAtlasDemo.gif)*

## 快速开始

需要 **Obsidian 桌面版 1.7.2+** 及至少一个受支持的本地 CLI Agent。插件开源免费，支持包括简体中文在内的 10 种界面语言。

1. 在「设置 → 第三方插件 → 浏览」搜索、安装并启用 [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian)。
2. 在终端配置任意一个 Agent（参考 [Claude Code](https://code.claude.com/docs/en/quickstart)、[Codex](https://developers.openai.com/codex/cli/) 或[提供商接入指南](docs/providers/README.zh-CN.md)；使用 Antigravity 前请先看[账号限制](docs/providers/README.zh-CN.md#antigravity-cli)）。
3. 打开「设置 → Oh My Claudian → 提供商」，启用对应 Agent、检查就绪状态、按需刷新模型目录并启用模型。
4. 在命令面板运行 **Oh My Claudian: 打开聊天视图**，选择模型、用 `@` 选一篇笔记即可开始对话。

想一步步体验完整流程？参考仓库内置的 [Project Atlas 示例工作流](docs/demo.md)与[示例笔记](docs/demo-vault)。

![在 Obsidian 中对照 Project Atlas 的三篇笔记，查看带双链的行动清单并起草追问](assets/PreviewCurrent.png)

*静态截图来自 Obsidian 桌面版 1.15.0（macOS），使用仓库里的 [Project Atlas 示例笔记](docs/demo-vault)。*

## 核心亮点

### 给改稿加批注，按文件决定去留

在 [Project Atlas 示例](docs/demo.md#review-edits-and-undo-one-file)中，Agent 给项目简报加了第一步行动，又在研究笔记里补了一条假设。你想保留行动项，让研究笔记只记录观察结果。

1. **引用回复。** 选中 Agent 的解释，选择「引用」，再点「添加评论」，问一句「这一步的依据来自哪篇笔记？」
2. **批注改动。** 在简报的差异中找到新增或修改的行，选择「添加修改意见」，写下「给这条行动项加上 [[Daily Review]] 链接」。核对原文后，把两条意见一起发送。
3. **单独撤销。** 等任务结束，在变更列表里对 `Research Notes.md` 选择「撤销编辑」。简报里的行动项会保留。有多个可恢复的文件时，还可以选择「全部撤销」。

> 工具可能已经写入文件。需要事先确认时，请先配置 Agent 的审批权限。撤销仅适用于当前会话能验证的库内文本修改，单文件最多 256 KiB。如果你后来手动改过文件，校验失败时插件会停止恢复该文件。

### 把初稿交给另一个 Agent 复核

在会话菜单选择「… → 交给其他 Agent」，挑选另一个提供商已启用的模型。查看原始任务、近期对话摘录、选中的引用和关联笔记链接。删掉无关段落，再加一句「逐条核对行动项，标出没有出处的结论」。

新标签页会保留这份草稿，等你手动发送。原会话仍在，附件、工具调用详情和完整运行状态不会随草稿转移。

### 从 PDF 摘录到笔记

拖入 PDF，选择第 2–4 页，预览本地提取的文本后再插入草稿。用 `@` 引用已有笔记，让 Agent 对照两份资料。点击回答中的双链核对来源，再把有用的回复保存为 Markdown 笔记。保存后可撤销写入的文字。

每次可提取一个不超过 25 MB 的 PDF，最多连续 10 页、24,000 个字符。扫描件需先做 OCR。

## 与 Claudian 对比

两者都支持行内编辑、会话分支和禅模式。以下对照基于 2026 年 12 月 26 日的 [Oh My Claudian 主线](https://github.com/lee259/oh-my-claudian/tree/278dcc7b51) 和 [Claudian 2.3.65](https://github.com/YishenTu/claudian/tree/d24c2d3257)。

| 使用场景 | Oh My Claudian | Claudian |
| --- | --- | --- |
| 审阅改稿 | 引用评论和 Diff 行批注一起发送 | 引用选区，查看 Diff |
| 跨 Agent 协作 | 预览并编辑交接草稿，手动发送 | Agent 可创建会话、跨会话发消息 |
| 阅读 PDF | 指定页码并预览提取的文本 | 引用 PDF 视图中的选区 |
| 找回讨论 | 按关联笔记分组，查看会话分支树 | 通过项目组织会话，共享指令和记忆 |
| 内置 Agent | 10 种，另含 Cursor Agent、Hermes Agent、Oh My Pi | [7 种](https://github.com/YishenTu/claudian/blob/d24c2d3257/README.md#supported-agents) |

如果你需要[定时任务](https://github.com/YishenTu/claudian/blob/d24c2d3257/docs/scheduled-tasks.md)或[跨会话自动委派](https://github.com/YishenTu/claudian/blob/d24c2d3257/docs/cross-session-messaging.md)，可以先看看上游的工作流。

## 写作与会话管理

- **统一模型与推理强度切换**：搜索已启用模型、收藏常用项、按提供商筛选，并在输入框内直接调节推理强度。
- **后台提醒** 开启失焦提醒后，切到其他窗口也能听到待审批和长回复完成的提示音。桌面通知需系统授权。
- **行内编辑**：在笔记中选中文字并运行 **Oh My Claudian: 行内编辑**，对比原文与修改建议，在同一预览中继续追问，或一键转入聊天视图讨论。
  - **仅限 OpenCode 2.7.0**。在 OpenCode 设置中开启「在内联编辑中读取链接」（默认关闭）。在本轮指令中输入最多三个以空格分隔的公网 HTTPS 链接。每个链接仅可通过 443 端口 GET 一次，不跟随重定向，不携带登录信息。选区和历史对话中的链接不会获得授权。原生权限限制或无法核实的配置可能阻止读取。

<img src="assets/screenshots/inline-edit.png" width="722" alt="行内编辑展示原文、修改建议和继续追问的输入框">

- **禅模式（Zen Mode）**：收起侧栏后，在笔记上方保留轻量的悬浮输入框，支持最新回复预览、展开历史对话与一键最小化；重新展开侧栏即可自动停靠回原位。

<img src="assets/screenshots/zen.png" width="820" alt="禅模式显示最新回复预览、两篇附件笔记和未发送的追问">

- **编辑历史消息**。点击提问下方的铅笔，在底部输入框修改文字和附件。按 Esc 取消，原草稿会恢复。发送成功后，用左右箭头切换版本，点击版本编号可预览各次提问。切换只改变对话上下文，磁盘文件保持原样。
- 同一组版本在历史中共用一条记录，置顶、改名、分组和归档一起生效。需要独立记录时，主动分支到新会话。首条提问可从空白上下文重发，后续提问需要当前 Agent 和上一条回复都支持检查点分支。外部文件需要当前目录授权或重新选取。
- 支持回退的 Agent 可以回退分叉点之后的消息。如果回退会移除分叉点，请改用编辑或分支到新会话。删除含多个版本的会话时会提示版本数量，确认后将删除整组版本，手动创建的独立分支会保留。
- **分支、回退与会话整理**：支持在回复生成中从已完成节点开分支、通过「查看会话分支树」在分支间跳转、按关联笔记分组管理历史，并在支持的提供商上回退会话状态。
- **子代理抽屉**：在主对话下方通过可调高度的抽屉查看运行中或已完成的子代理记录，不打断主线阅读。
- **Obsidian 官方技能与原生库工具**：按 Agent 离线安装 Markdown、Bases、Canvas、CLI 等 [Obsidian 官方技能](https://github.com/obsidianmd/obsidian-skills)；Claude Code、Codex、DeepSeek Harness、OpenCode 与 Pi 还支持查看反向链接、编辑属性、移动笔记并更新链接、移入回收站等原生库操作。

<img src="assets/screenshots/subagent.png" width="468" alt="主对话下方的子代理面板显示任务、回答和读取的笔记，可拖动分隔条调整高度">

PDF 页数限制、禅模式快捷键、官方技能安装细节与 [DeepSeek 预设限制](docs/deepseek-obsidian-tools.md) 详见 [功能参考与排障文档](docs/troubleshooting.md#feature-reference)。

## 支持的提供商

全部 10 种集成的配置说明见[提供商接入指南](docs/providers/README.zh-CN.md)（含 [Hermes](docs/providers/README.zh-CN.md#hermes-agent)、[DeepSeek](docs/providers/README.zh-CN.md#deepseek-harness) 与 [Antigravity](docs/providers/README.zh-CN.md#antigravity-cli)）。

| Agent | 规划模式 | 分支 | 回退 | 运行中追加指令 |
| --- | :---: | :---: | :---: | :---: |
| [Claude Code](https://code.claude.com/docs/en/overview) | ✓ | ✓ | ✓ | ✓ |
| [Antigravity CLI](https://antigravity.google/product/antigravity-cli) | — | 整会话 (1.5.23+) · 按回复 (1.5.28+) | 1.5.28+ | ✓ |
| [Codex](https://github.com/openai/codex) | ✓ | ✓ | ✓ | ✓ |
| [Cursor Agent](https://cursor.com/docs/cli/overview) | ✓ | — | — | — |
| [Grok Build](https://github.com/xai-org/grok-build) | ✓ | ✓ | ✓ | ✓ |
| [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) | — | ✓ | — | — |
| [OpenCode](https://github.com/anomalyco/opencode) | ✓ | v1 整会话 · v2 检查点 | v2 | v2 |
| [Pi](https://github.com/earendil-works/pi) | — | ✓ | — | ✓ |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | — | ✓ | — | ✓ |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | — | 整会话 | — | — |

✓ 表示插件支持该操作，实际可用性取决于 CLI 版本、模型、权限和会话状态。表中的「回退」指会话历史回退。要恢复具体文件，请查看变更列表中的「撤销编辑」。

## 本地优先、安全与排障

- **无插件遥测**：提示词、附件与工具结果仅由本机直接发送给你选择的提供商。
- **本地草稿持久化**：未发送的文本与消息引用草稿保存在 `.claudian/drafts/` 中并在重启后恢复（图片和其他附件不会自动恢复）。
- **明确权限边界**：Agent 在本地以当前系统账号运行；开启自动批准、Shell、MCP 或外部路径前请核对提供商权限设置。

常见排障（含 Claude `ANTHROPIC_API_KEY` 凭证冲突）、完整隐私说明与功能细节请查阅 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 开发与协议

需要 Node.js 24 与 `package.json` 声明的 pnpm 版本：

```bash
pnpm install --frozen-lockfile
pnpm run build          # 或：pnpm run dev / typecheck / lint / test
```

详见[贡献指南](CONTRIBUTING.md)与[版本更新记录](https://github.com/lee259/oh-my-claudian/releases)。

Oh My Claudian 是基于 Yishen Tu 的 [Claudian](https://github.com/YishenTu/claudian) 独立维护的分支，遵循 [MIT 协议](LICENSE)。内置 Hermes Agent 桌面图标按 MIT 许可分发（[Nous Research 版权与许可](src/shared/assets/hermes-brand-LICENSE.txt)）。
