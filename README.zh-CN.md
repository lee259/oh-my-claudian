# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**把 10 种本地原生 CLI Agent 统一进一个本地优先的 Obsidian 工作区。**

用 `@` 引用笔记、在原位完成批注与 Diff 审阅、把回答一键存为带双链的 Markdown 笔记——直接沿用你本地的 CLI 与模型订阅，无需云端中转。

Claude Code · Codex · Antigravity CLI · Cursor Agent · Grok Build · OpenCode · Oh My Pi (OMP) · Pi · DeepSeek Harness · Hermes Agent

[安装插件](https://community.obsidian.md/plugins/oh-my-claudian) · [快速开始](#快速开始) · [支持的提供商](#支持的提供商) · [示例工作流](docs/demo.md) · [常见问题与参考](docs/troubleshooting.md) · [English](README.md) · [版本更新](https://github.com/lee259/oh-my-claudian/releases)

![在 Obsidian 中对照两篇笔记，批准将带双链的行动项写入项目简报，再切换到禅模式](assets/ProjectAtlasDemo.gif)

*在 macOS 版 Obsidian 中录制，回复、工具调用和审批请求使用示例数据。*

## 核心亮点

### 10 种本地 CLI Agent，一套统一工作流

- **沿用现有 CLI 与订阅**：直接接入 10 种内置本地 Agent，复用你的终端配置与模型账号。
- **统一模型与推理强度切换**：搜索已启用模型、收藏常用项、按提供商筛选，并在输入框内直接调节推理强度。
- **跨 Agent 无缝交接**：在会话右上角「…」菜单中选择「交给其他 Agent」，可编辑整理后的摘要、近期对话和笔记链接，直接带着上下文换一个 Agent 继续，原会话完整保留。

![在 Obsidian 中对照 Project Atlas 的三篇笔记，查看带双链的行动清单并起草追问](assets/PreviewCurrent.png)

*静态截图来自 Obsidian 桌面版 1.15.0（macOS），使用仓库里的 [Project Atlas 示例笔记](docs/demo-vault)。*

### 为 Obsidian 打造的阅读、改稿与批注体验

- **丰富的笔记上下文**：用 `@` 引用笔记、拖入文件或文件夹，或本地提取 PDF 指定页文本；点击回答中的双链优先复用已打开标签页，满意的回答可一键存为 Markdown 并支持撤销。
- **原位引用与 Diff 批注队列**：划选回答或笔记片段即可引用并附带可选评论，也可直接对文件 Diff 行做批注；所有待审阅项统一收拢在输入框顶部队列中，发送前可随时回跳核对原文。
- **行内编辑**：在笔记中选中文字并运行 **Oh My Claudian: 行内编辑**，对比原文与修改建议，在同一预览中继续追问，或一键转入聊天视图讨论。

<img src="assets/screenshots/inline-edit.png" width="722" alt="行内编辑展示原文、修改建议和继续追问的输入框">

- **禅模式（Zen Mode）**：收起侧栏后，在笔记上方保留轻量的悬浮输入框，支持最新回复预览、展开历史对话与一键最小化；重新展开侧栏即可自动停靠回原位。

<img src="assets/screenshots/zen.png" width="820" alt="禅模式显示最新回复预览、两篇附件笔记和未发送的追问">

### 完整的 Agentic 控制力与原生库工具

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

✓ 表示插件支持该操作，可用性还取决于 CLI 版本、模型、权限与会话状态。「回退会话」仅修改对话历史，不会撤销文件改动。

## 快速开始

需要 **Obsidian 桌面版 1.7.2+** 及至少一个受支持的本地 CLI Agent。插件开源免费，支持包括简体中文在内的 10 种界面语言。

1. 在「设置 → 第三方插件 → 浏览」搜索、安装并启用 [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian)。
2. 在终端配置任意一个 Agent（参考 [Claude Code](https://code.claude.com/docs/en/quickstart)、[Codex](https://developers.openai.com/codex/cli/) 或[提供商接入指南](docs/providers/README.zh-CN.md)；使用 Antigravity 前请先看[账号限制](docs/providers/README.zh-CN.md#antigravity-cli)）。
3. 打开「设置 → Oh My Claudian → 提供商」，启用对应 Agent、检查就绪状态、按需刷新模型目录并启用模型。
4. 在命令面板运行 **Oh My Claudian: 打开聊天视图**，选择模型、用 `@` 选一篇笔记即可开始对话。

想一步步体验完整流程？参考仓库内置的 [Project Atlas 示例工作流](docs/demo.md)与[示例笔记](docs/demo-vault)。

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
