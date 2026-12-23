# Connect an agent

[Quick start](../../README.md#quick-start) · [Compare providers](../../README.md#supported-providers) · [简体中文](README.zh-CN.md)

Choose one integration. Install its CLI, configure the account or model endpoint it uses, and check that it works in a terminal on the same machine as Obsidian. Open **Settings → Oh My Claudian → Providers**, enable the provider, and check **Readiness**. Where available, the installer shows the command for review before running it. Refresh the model catalog and enable a model for chat.

If the CLI works in a terminal but the plugin cannot find it, enter the absolute executable path in provider settings. Desktop apps can inherit a different `PATH`. For account or billing questions, use the official links below.

## Claude Code

Follow the [Claude Code quick start](https://code.claude.com/docs/en/quickstart). Run `claude` to sign in or verify your API configuration. Model names can come from the configured backend. If a subscription works only in the terminal, check [conflicting environment credentials](../troubleshooting.md#claude-authentication-fails-while-the-cli-subscription-works).

## Codex

Follow the [Codex CLI guide](https://developers.openai.com/codex/cli/) and run `codex` to check sign-in. Refresh the model list and enable the models you want. The selected model determines which effort and speed options appear. If Ultra is missing, check both model support and the saved Ultra setting. On supported models, toggling Persistent off restores your previous valid effort for that conversation and model.

## Hermes Agent

Configure [Hermes Agent](https://github.com/NousResearch/hermes-agent) and its model provider first. Enable **Hermes**, refresh the catalog, and select a chat model. The integration uses `hermes acp` and supports images, edit approvals, native history, `/resume`, and full-session forks with `/fork`. Manage skills and MCP servers in Hermes. Its MCP configuration lives in `config.yaml`.

## Antigravity CLI

> **Experimental.** Avoid consumer Antigravity sign-in for third-party clients because of the risk of account suspension. Check [Google’s Antigravity guidance](https://antigravity.google/product/antigravity-cli) and use an eligible Gemini Enterprise or Google AI Studio API key setup. Account and regional eligibility checks still apply.

Install `agy` 1.5.1 or later. Configure native authentication with `agy acp --login` before enabling Antigravity. The plugin uses `agy acp` for chat, images, steering, approvals, questions, model selection and native history. Model choices depend on the configured account.

- With `agy` 1.5.28 or later, fork from a completed reply with a native checkpoint even while another reply streams. During a turn, `/side` starts a separate chat from the last completed checkpoint before that turn, excluding the current prompt and partial reply. Versions 1.5.23–1.5.27 support only whole-session forks from the latest reply while idle.
- With `agy` 1.5.28 or later, use Rewind beside a prompt while the chat is idle to return to the point before you sent it. The prompt and any unsent draft appear in the composer. The first prompt starts fresh. Later prompts continue in a native fork of the preceding reply. The original native history and file edits remain intact.
- During history replay, the plugin can restore a finished subagent’s tools when the child transcript confirms the parent. Missing or incomplete transcripts may show only the report. Antigravity retains recent history only.
- A subagent can hold a turn open while awaiting approval. This integration does not expose ephemeral sessions, plan mode, WSL or fast mode.
- Title generation and inline editing write plugin-owned files under `.agents/agents/claudian-*` in the vault. Inline editing limits the prompt and tools. Antigravity provides no native read-only sandbox.

## Cursor Agent

Set up the [Cursor CLI](https://cursor.com/docs/cli/overview) with your Cursor account and enable **Cursor**. The plugin can reopen saved conversations. The ACP connection does not expose a stable list of native Cursor sessions for import.

## Grok Build

Use Grok’s own sign-in for [Grok Build](https://github.com/xai-org/grok-build) 1.x or [Unified 2.x](https://docs.grok.com/build/whats-new). Unified restores history through the configured CLI. Rewind affects conversation history only. Configure Unified MCP servers in Grok’s `config.toml`. Grok and Claude have separate approval settings.

## OpenCode

Configure [OpenCode](https://github.com/anomalyco/opencode) with your model provider. The plugin uses ACP for v1 and the native local HTTP API for v2. V1 forks complete sessions. V2 supports checkpoint forks, steering and conversation-only rewind. The v2 fork is created in OpenCode when you send its first message.

## Oh My Pi

Set up [Oh My Pi](https://github.com/can1357/oh-my-pi) and select **OMP**. Use `omp models --json` to inspect available models. You can also enable configured model roles. OMP resolves each role when a session starts.

## Pi

Configure [Pi](https://github.com/earendil-works/pi) and select **Pi** in the plugin. Pi and OMP have separate settings. Forking creates a new Pi session file for the chosen branch and keeps the original session.

## DeepSeek Harness

Configure [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with `dsh web` or open DeepSeek Harness Desktop once to finish setup. Auto discovery prefers `dsh`. To use the Desktop runtime, specify its macOS `.app` path or Windows installation folder.

Enable **DeepSeek Harness**, discover the catalog, and select your chat models. The plugin reuses the native profile, credentials and MCP servers. Chat presets use a session-scoped local bridge for [Obsidian vault tools](../deepseek-obsidian-tools.md). Code mode and additional preset plugins are optional.
