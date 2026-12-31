# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**Review AI edits line by line in Obsidian.**

Comment on a reply and a file diff, then send your feedback together. Want to keep the edits to one note and undo another? Restore an eligible file from the change list and keep the conversation going.

Oh My Claudian is an independently maintained fork of [Claudian](https://github.com/YishenTu/claudian) with 10 local CLI agents. Hand a draft from Claude Code to Codex and edit the context before sending it.

[Install](https://community.obsidian.md/plugins/oh-my-claudian) · [Quick start](#quick-start) · [Compare with Claudian](#compare-with-claudian) · [Supported providers](#supported-providers) · [Troubleshooting](docs/troubleshooting.md) · [简体中文](README.zh-CN.md)

![Comment on a reply and a diff in Obsidian, send both comments together, then undo only the research note edit](assets/ReviewWorkflow.gif)

*Recorded in an Obsidian desktop test vault. Comments and file undo use the live plugin. Model replies, tool events and feedback submission are simulated. [Try the walkthrough](docs/demo.md#review-edits-and-undo-one-file) · [Watch the original demo](assets/ProjectAtlasDemo.gif)*

## Quick start

Requires **Obsidian desktop 1.7.2+** and at least one supported CLI agent. Free and MIT-licensed, with a UI in 10 languages.

1. In **Settings → Community plugins → Browse**, install and enable [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian).
2. Set up one agent in your terminal ([Claude Code](https://code.claude.com/docs/en/quickstart), [Codex](https://developers.openai.com/codex/cli/), or the [provider setup guide](docs/providers/README.md)). Antigravity users should read the [account restrictions](docs/providers/README.md#antigravity-cli) first.
3. In **Settings → Oh My Claudian → Providers**, enable the agent, check **Readiness**, refresh the model catalog if needed, and enable a chat model.
4. Run **Oh My Claudian: Open chat view**, select a model, mention a note with `@`, and send your prompt.

Want a guided walkthrough? Try the [Project Atlas sample workflow](docs/demo.md) using the bundled [demo notes](docs/demo-vault).

![Project Atlas in Obsidian with three source notes, linked actions and a follow-up draft](assets/PreviewCurrent.png)

*Captured in Obsidian Desktop 1.15.0 on macOS with the [Project Atlas demo notes](docs/demo-vault).*

## Highlights

### Comment on edits and decide what to keep

In the [Project Atlas walkthrough](docs/demo.md#review-edits-and-undo-one-file), the agent adds a first action to the brief and a hypothesis to the research notes. You want to keep the action but leave the research notes for observations only.

1. **Quote the reply.** Select the agent’s explanation, choose **Quote**, then **Add comment**. Ask “Which note supports this step?”
2. **Comment on the diff.** On an added or changed line in the brief, choose **Add a review note** and enter “Link this action to [[Daily Review]].” Check the source, then send both comments together.
3. **Undo one file.** Once the turn finishes, choose **Undo edits** beside `Research Notes.md` in the changed files list. The action stays in the brief. **Undo all** appears when multiple files are eligible.

> Tools may already have written to disk. Configure approval in your agent if you need to check a write beforehand. Undo is available for verified edits to text files in the vault during the current session, up to 256 KiB per file. If a later manual edit causes a conflict, the plugin leaves that file alone.

### Ask another agent for a second opinion

Choose **… → Hand off to another agent** in the conversation menu and pick an enabled model from another provider. Review the original task, recent excerpts, selected quotes and linked notes. Remove anything irrelevant and add a request like “Check each action item against the sources and flag unsupported claims.”

The new tab holds the draft until you send it. Your original chat stays intact. Attachments, tool payloads and native session state stay behind.

### Turn PDF excerpts into notes

Drop in a PDF, choose pages 2–4 and preview the locally extracted text before adding it to your draft. Mention an existing note with `@` and ask the agent to compare the sources. Follow wikilinks to check the answer, then save the reply as a Markdown note. You can undo the saved text.

Each import supports one PDF up to 25 MB, with a limit of 10 consecutive pages and 24,000 characters. Scanned pages need OCR first.

## Compare with Claudian

Both plugins support inline editing, conversation forks and Zen mode. This comparison covers [Oh My Claudian main](https://github.com/lee259/oh-my-claudian/tree/278dcc7b51) and [Claudian 2.3.65](https://github.com/YishenTu/claudian/tree/d24c2d3257) as of December 26, 2026.

| Workflow | Oh My Claudian | Claudian |
| --- | --- | --- |
| Reviewing edits | Send comments on quotes and diff lines together | Quote selections and inspect diffs |
| Working across agents | Preview, edit and send a handoff draft yourself | Agents can start sessions and message each other |
| Reading PDFs | Pick a page range and preview the extracted text | Quote a selection in the PDF viewer |
| Finding past work | Group chats by linked note and browse a branch tree | Group sessions into projects with shared instructions and memory |
| Built-in agents | 10, including Cursor Agent, Hermes Agent and Oh My Pi | [7 agents](https://github.com/YishenTu/claudian/blob/d24c2d3257/README.md#supported-agents) |

If you need [scheduled tasks](https://github.com/YishenTu/claudian/blob/d24c2d3257/docs/scheduled-tasks.md) or [automated delegation](https://github.com/YishenTu/claudian/blob/d24c2d3257/docs/cross-session-messaging.md), explore those workflows in Claudian.

## Writing and managing conversations

- **Unified model & effort controls**: Search enabled models, star favorites, filter by provider, and adjust reasoning effort inline.
- **Background alerts** Turn on notifications to hear a chime when an agent needs input or finishes a long reply while you’re in another window. Desktop notifications require system permission.
- **Inline edit**: Select text in any note and run **Oh My Claudian: Inline edit** to compare original vs. proposed wording, ask follow-ups in the same preview, or move the draft into chat.
  - **OpenCode 2.7.0 only** — Enable **Read links in inline edits** in OpenCode settings (off by default). Type up to three space-separated public HTTPS URLs in the current instruction. Each can be fetched once via GET on port 443, without redirects or sign-in. Links in selected text and previous turns grant no access. Native web restrictions or unverifiable configuration can block reads.

<img src="assets/screenshots/inline-edit.png" width="722" alt="Inline edit showing the original and proposed wording, a follow-up request, and Accept and Reject controls">

- **Zen mode**: Collapse the sidebar to keep a floating composer over your note with reply previews, expandable conversation history, and quick minimize. Reopen the sidebar to dock it back.

<img src="assets/screenshots/zen.png" width="820" alt="Zen mode showing a reply preview, two attached notes and an unsent follow-up">

- **Edit a past message.** Click the pencil under your prompt to revise text and attachments in the main composer. Press Esc to cancel and restore your draft. After sending, use the arrows to switch versions or click the counter to preview prompts. Switching changes the conversation context and leaves files on disk untouched.
- Versions share one history entry, title, pin, project group and archive status. Fork explicitly for a separate entry. Editing the first prompt starts fresh. Later prompts require checkpoint support from the agent and a usable checkpoint on the preceding reply. External files must be within a currently authorized directory or selected again.
- Rewind is available after a version split when the agent supports it. If rewinding would remove a split, edit the prompt or fork a new conversation. Deleting a conversation with multiple versions asks you to confirm the version count and removes all of them. Manual forks stay separate.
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

✓ indicates support. Availability depends on CLI version, model, permissions and session state. **Rewind** here refers to conversation history. To restore a specific file, look for **Undo edits** in the changed files list.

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
