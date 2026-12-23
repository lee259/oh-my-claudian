# 接入 Agent

[快速开始](../../README.zh-CN.md#快速开始) · [能力对照](../../README.zh-CN.md#支持的提供商) · [English](README.md)

只需配置一个 Agent。先在运行 Obsidian 的电脑上安装对应的 CLI，配置账号或模型服务，在终端确认可以使用。打开「设置 → Oh My Claudian → 提供商」，启用对应的提供商并查看「就绪状态」。如果提供安装或更新入口，插件会先列出命令供你确认。刷新模型目录后，启用需要的聊天模型。

如果终端能找到 CLI，插件却找不到，请在提供商设置里填写可执行文件的绝对路径。桌面应用继承的 `PATH` 可能与终端不同。账号和计费问题请查阅下方官方资料。

## Claude Code

参考 [Claude Code 快速开始](https://code.claude.com/docs/en/quickstart)，运行 `claude` 登录或检查 API 配置。模型名称可能来自你配置的后端。如果订阅账号只在终端可用，请检查[环境变量中的凭证冲突](../troubleshooting.md#claude-authentication-fails-while-the-cli-subscription-works)。

## Codex

按 [Codex CLI 指南](https://developers.openai.com/codex/cli/) 安装，运行 `codex` 检查登录状态。刷新模型列表并启用需要的模型。可选的推理强度和速度由当前模型决定。找不到 Ultra 时，请检查模型支持情况以及之前保存的 Ultra 开关。在支持 Persistent 的模型上关闭 ∞，会恢复当前会话中该模型上一次有效的推理档位。

## Hermes Agent

先配置 [Hermes Agent](https://github.com/NousResearch/hermes-agent) 及其模型服务，再启用「Hermes」，刷新目录并选择聊天模型。插件通过 `hermes acp` 支持图片、编辑审批、原生历史、`/resume` 恢复会话和 `/fork` 分叉整个会话。技能和 MCP 服务由 Hermes 管理，MCP 配置在它的 `config.yaml` 中。

## Antigravity CLI

> **实验性功能。** 在第三方客户端使用消费级 Antigravity 账号登录有账号停用风险。请先查阅 [Google 的 Antigravity 说明](https://antigravity.google/product/antigravity-cli)，使用符合条件的 Gemini Enterprise 或 Google AI Studio API 密钥配置。账号和地区仍需通过资格检查。

安装 `agy` 1.5.1 或更高版本，先用 `agy acp --login` 配置原生认证，再启用 Antigravity。插件通过 `agy acp` 支持聊天、图片、运行中追加指令、审批、提问、模型选择和原生历史。可用模型取决于账号配置。

- 使用 `agy` 1.5.28 及以上版本，生成过程中也可以从已有分支点的已完成回复创建分支。`/side` 从当前轮开始前最近一条已完成的回复另开会话，不带入本轮提问和未完成的回答。1.5.23 至 1.5.27 只支持在空闲时从最新回复复制整个会话。
- 使用 `agy` 1.5.28 及以上版本，在会话空闲时点击提问旁的回退按钮，可回到发送该问题之前。原问题和未发送的草稿会保留在输入框。回退到首轮会开启新会话，其他轮次从上一条回复创建原生分支。原生历史和已修改的文件都会保留。
- 回看历史时，如果子会话记录能确认父会话，插件可恢复已结束子代理的工具调用。记录缺失或不完整时可能只能看到报告。Antigravity 只保留近期历史。
- 子代理等待审批时，当前轮次可能持续处于运行状态。当前集成不提供临时会话、规划模式、WSL 或快速模式。
- 自动生成标题和行内编辑会在仓库的 `.agents/agents/claudian-*` 下写入插件管理的文件。行内编辑通过提示词和工具集限制操作，Antigravity 没有原生只读沙箱。

## Cursor Agent

配置 [Cursor CLI](https://cursor.com/docs/cli/overview) 并登录 Cursor 账号，在插件里启用「Cursor」。可以重新打开插件中已保存的会话。ACP 连接暂时无法稳定列出可导入的原生 Cursor 会话。

## Grok Build

[Grok Build](https://github.com/xai-org/grok-build) 1.x 和 [Unified 2.x](https://docs.grok.com/build/whats-new) 都使用 Grok 自己的登录方式。Unified 通过配置的 CLI 恢复历史，回退仅影响对话。Unified 的 MCP 服务在 Grok 的 `config.toml` 中配置。Grok 和 Claude 的审批设置相互独立。

## OpenCode

先在 [OpenCode](https://github.com/anomalyco/opencode) 中配置模型服务。插件对 v1 使用 ACP，对 v2 使用本机 HTTP API。v1 支持整会话分叉。v2 支持按检查点分叉、运行中追加指令和仅回退对话。首次向 v2 分支发送消息时，OpenCode 才会创建原生分支。

## Oh My Pi

配置 [Oh My Pi](https://github.com/can1357/oh-my-pi)，在插件里选「OMP」。可用 `omp models --json` 查看模型，也可以启用已经配置的模型角色。会话启动时由 OMP 解析角色。

## Pi

配置 [Pi](https://github.com/earendil-works/pi) 后在插件里选「Pi」。Pi 与 OMP 的设置相互独立。分叉时会为选中的分支创建新的 Pi 会话文件，保留原会话。

## DeepSeek Harness

通过 `dsh web` 配置 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，或打开一次 DeepSeek Harness Desktop 完成设置。自动发现优先使用 `dsh`。使用 Desktop 时，请填写 macOS 的 `.app` 路径或 Windows 安装目录。

启用「DeepSeek Harness」，刷新模型目录并选择聊天模型。插件复用原生配置、凭证和 MCP 服务。聊天预设通过当前会话的本地桥接使用 [Obsidian 笔记工具](../deepseek-obsidian-tools.md)。代码模式和额外的预设插件可以按需启用。
