# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**Run 10 local CLI coding agents inside one local-first Obsidian workspace.**

Mention notes with `@`, review diffs and quotes in place, and turn replies into linked Markdown notes—using your existing local CLI and model subscription with no cloud relay.

Claude Code · Codex · Antigravity CLI · Cursor Agent · Grok Build · OpenCode · Oh My Pi (OMP) · Pi · DeepSeek Harness · Hermes Agent

[Install](https://community.obsidian.md/plugins/oh-my-claudian) · [Quick start](#quick-start) · [Supported providers](#supported-providers) · [Sample workflow](docs/demo.md) · [Troubleshooting & docs](docs/troubleshooting.md) · [简体中文](README.zh-CN.md) · [Releases](https://github.com/lee259/oh-my-claudian/releases)

![Compare two notes in Obsidian, approve a linked edit to the brief and continue in Zen mode](assets/ProjectAtlasDemo.gif)

*Recorded in Obsidian on macOS with sample replies, tool calls, and an approval request.*

## Highlights

### 10 local CLI agents, one unified workspace

- **Bring your own CLI & account**: Connect any of the 10 built-in agents using your local installation and subscription.
- **Unified model & effort controls**: Search enabled models, star favorites, filter by provider, and adjust reasoning effort inline.
- **Seamless agent handoff**: Use **Hand off to another agent** from the **…** menu to transfer an editable summary, recent excerpts, and note links into a fresh draft on another agent without losing the original chat.

![Project Atlas in Obsidian with three source notes, linked actions and a follow-up draft](assets/PreviewCurrent.png)

*Captured in Obsidian Desktop 1.15.0 on macOS with the [Project Atlas demo notes](docs/demo-vault).*

### Built for Obsidian reading, writing, and review

- **Rich vault context**: Mention notes with `@`, drag in files or folders, or insert locally extracted PDF pages. Click wikilinks in replies to jump back to open tabs, and save replies as Markdown notes with one-click undo.
- **Inline review & diff queue**: Quote passages from replies or notes with optional comments, annotate file diffs directly into the composer's review queue, and jump back to exact sources before sending.
- **Inline edit**: Select text in any note and run **Oh My Claudian: Inline edit** to compare original vs. proposed wording, ask follow-ups in the same preview, or move the draft into chat.

<img src="assets/screenshots/inline-edit.png" width="722" alt="Inline edit showing the original and proposed wording, a follow-up request, and Accept and Reject controls">

- **Zen mode**: Collapse the sidebar to keep a floating composer over your note with reply previews, expandable conversation history, and quick minimize. Reopen the sidebar to dock it back.

<img src="assets/screenshots/zen.png" width="820" alt="Zen mode showing a reply preview, two attached notes and an unsent follow-up">

### Deep agentic workflows & native vault tools

- **Branch, rewind, and organize**: Fork from a completed turn while a reply is still running, switch forks via **View branch tree**, group history by linked note, and rewind conversation history on supported providers.
- **Subagents drawer**: Monitor running tasks or inspect completed subagent transcripts in a resizable drawer right below the main chat.
- **Official Obsidian skills & vault tools**: Install official Markdown, Bases, Canvas, and CLI [Obsidian skills](https://github.com/obsidianmd/obsidian-skills) offline per agent. Supported agents (Claude Code, Codex, DeepSeek Harness, OpenCode, Pi) can inspect backlinks, edit properties, move notes with link updates, and trash files through native vault tools.

<img src="assets/screenshots/subagent.png" width="468" alt="Main chat above a resizable subagent transcript with the task, result and source note">

See the [feature & troubleshooting reference](docs/troubleshooting.md#feature-reference) for PDF quoting limits, Zen shortcuts, and official skill installation details, and [DeepSeek tool integration](docs/deepseek-obsidian-tools.md) for preset restrictions.

## Supported providers

See [setup and version notes](docs/providers/README.md) for all ten integrations, including [Hermes](docs/providers/README.md#hermes-agent), [DeepSeek](docs/providers/README.md#deepseek-harness), and [Antigravity](docs/providers/README.md#antigravity-cli).

| Agent | Plan mode | Fork | Rewind | Steer while running |
| --- | :---: | :---: | :---: | :---: |
| [Claude Code](https://code.claude.com/docs/en/overview) | ✓ | ✓ | ✓ | ✓ |
| [Antigravity CLI](https://antigravity.google/product/antigravity-cli) | — | Full session (1.5.23+) · by reply (1.5.28+) | 1.5.28+ | ✓ |
| [Codex](https://github.com/openai/codex) | ✓ | ✓ | ✓ | ✓ |
| [Cursor Agent](https://cursor.com/docs/cli/overview) | ✓ | — | — | — |
| [Grok Build](https://github.com/xai-org/grok-build) | ✓ | ✓ | ✓ | ✓ |
| [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) | — | ✓ | — | — |
| [OpenCode](https://github.com/anomalyco/opencode) | ✓ | v1 full · v2 checkpoint | v2 | v2 |
| [Pi](https://github.com/earendil-works/pi) | — | ✓ | — | ✓ |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | — | ✓ | — | ✓ |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | — | Full session | — | — |

✓ indicates support in this plugin; availability also depends on CLI version, model, permissions, and conversation state. **Rewind** changes conversation history and does not undo file edits.

## Quick start

Requires **Obsidian desktop 1.7.2+** and at least one supported CLI agent. Free and MIT-licensed, with a UI in 10 languages.

1. In **Settings → Community plugins → Browse**, install and enable [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian).
2. Set up one agent in your terminal ([Claude Code](https://code.claude.com/docs/en/quickstart), [Codex](https://developers.openai.com/codex/cli/), or the [provider setup guide](docs/providers/README.md)). Antigravity users should read the [account restrictions](docs/providers/README.md#antigravity-cli) first.
3. In **Settings → Oh My Claudian → Providers**, enable the agent, check **Readiness**, refresh the model catalog if needed, and enable a chat model.
4. Run **Oh My Claudian: Open chat view**, select a model, mention a note with `@`, and send your prompt.

Want a guided walkthrough? Try the [Project Atlas sample workflow](docs/demo.md) using the bundled [demo notes](docs/demo-vault).

## Local-first, safety & troubleshooting

- **No plugin telemetry**: Prompts, attachments, and tool results go directly from your machine to the provider you choose.
- **Local drafts**: Unsent chat text and quoted message drafts are stored under `.claudian/drafts/` and restored across restarts (images and other attachments are not restored).
- **Explicit permissions**: Agents run locally under your OS account and may edit files when permitted. Review provider permissions before enabling auto-approve, shell, MCP, or external paths.

For common setup issues (including Claude `ANTHROPIC_API_KEY` conflicts), full privacy details, and feature limits, see [docs/troubleshooting.md](docs/troubleshooting.md).

## Development & license

Requires Node.js 24 and the pnpm version declared in `package.json`:

```bash
pnpm install --frozen-lockfile
pnpm run build          # or: pnpm run dev / typecheck / lint / test
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for contribution guidelines and [GitHub Releases](https://github.com/lee259/oh-my-claudian/releases) for changelogs.

Oh My Claudian is an independently maintained fork of [Claudian](https://github.com/YishenTu/claudian) by Yishen Tu, licensed under the [MIT License](LICENSE). The bundled Hermes Agent desktop mark is distributed under the MIT License ([Nous Research license](src/shared/assets/hermes-brand-LICENSE.txt)).
