# Oh My Claudian

[![Latest release](https://img.shields.io/github/v/release/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/releases/latest)
[![Obsidian downloads](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json&query=%24.oh-my-claudian.downloads&label=downloads)](https://community.obsidian.md/plugins/oh-my-claudian)
[![GitHub stars](https://img.shields.io/github/stars/lee259/oh-my-claudian)](https://github.com/lee259/oh-my-claudian/stargazers)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![RSS](https://img.shields.io/badge/RSS-releases-orange)](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml)

**Use your AI agent in Obsidian to compare notes, revise drafts, and trace ideas back to their sources.**

Pick a few notes with `@`, ask for an action plan with links to the evidence, then save the part you want as Markdown. Use your existing CLI and model account. The plugin runs locally and sends requests to your chosen provider.

**10 built-in integrations**

Claude Code · Codex · Antigravity CLI · Cursor Agent · Grok Build · OpenCode · Oh My Pi (OMP) · Pi · DeepSeek Harness · Hermes Agent

[Install](https://community.obsidian.md/plugins/oh-my-claudian) · [Quick start](#quick-start) · [Compare providers](#supported-providers) · [简体中文](README.zh-CN.md) · [Releases](https://github.com/lee259/oh-my-claudian/releases) · [Subscribe via RSS](https://community.obsidian.md/plugins/oh-my-claudian/feed.xml) · [Report a bug](https://github.com/lee259/oh-my-claudian/issues)

![Compare two notes in Obsidian, approve a linked edit to the brief and continue in Zen mode](assets/ProjectAtlasDemo.gif)

*Recorded in Obsidian on macOS with sample replies, tool calls and an approval request.*

## Highlights

### From notes to a linked plan

Use `@` to pick notes or drag files and folders into the composer. Click a note mention to check the source before sending. After the reply arrives, expand the activity above it to see which files the agent read.

![Project Atlas in Obsidian with three source notes, linked actions and a follow-up draft](assets/PreviewCurrent.png)

*Captured in Obsidian Desktop 1.15.0 on macOS with the [Project Atlas demo notes](docs/demo-vault).*

Follow a wikilink in the reply to revisit a source. If the Markdown note is already open, the plugin reuses its tab when possible. Select a passage and choose **Quote** to ask a follow-up, or **Save to note** to preview it before creating a note or appending to an existing one.

<details>
<summary>Save a reply as Markdown</summary>

Headings, links, lists, tables and code blocks are converted back to Markdown. Choose an existing folder. After saving, select **Open note** or **Undo saved text**. Undo preserves later additions and stops on conflicts. If you created a note, undo leaves the file in place.

</details>

<img src="assets/screenshots/sidebar.png" width="554" alt="Composer with a selection from line 9 of Project Brief and two attached notes">

The row above your draft shows the selection and files you added. Hover over an attachment to preview it. When automatic attachment is on, check the focused note below the composer before sending.

Select a passage and run **Oh My Claudian: Quote selection in chat** to keep a snapshot while you edit or switch notes. In editing mode the quote includes the note path and line range. Reading mode keeps the selected text and path without guessing line numbers. Assign a shortcut in **Settings → Hotkeys**.

### Edit selected text

Select text in a note and run **Oh My Claudian: Inline edit**. Compare the proposed wording with the original. Ask a follow-up or request another draft in the same preview. **Accept** applies the change. **Reject** leaves the note untouched.

To discuss the change first, click **Open chat view** on the right before submitting the inline request. The plugin appends the selection and your instructions to the active chat draft for you to review and send.

<img src="assets/screenshots/inline-edit.png" width="722" alt="Inline edit showing the original and proposed wording, a follow-up request, and Accept and Reject controls">

### Quote pages from a PDF

Choose **+ → Insert PDF text**, or drop or paste a PDF file into chat. Enter a page or range such as `2-4`, review the text, then insert it into the draft. Obsidian extracts the text locally. All agents receive the excerpt as text when you send it. Images and the original PDF stay local. Choose one file up to 25 MB and up to 10 pages or 24,000 characters at a time. Scanned pages need OCR first.

### Choose a model

Enable the models you want in provider settings. Click the model name in the composer to see the available choices.

**New chat.** Search enabled models, filter by provider or star a favorite.

<img src="assets/screenshots/models.png" width="300" alt="Model list with Opus selected and filters for favorites and providers">

**Existing chat.** Once a chat is tied to a provider, the menu lists only that provider’s models. Search appears when there are more than six. To change providers, start a new chat or use the handoff below.

<img src="assets/screenshots/conversation-models.png" width="240" alt="Claude models in an existing chat with Haiku selected and a shortcut to effort settings">

**Adjust reasoning effort** · On supported models, click the effort label next to the model name (such as **High**) to open the slider directly.

<img src="assets/screenshots/effort.png" width="300" alt="Compact effort slider for Opus set to High">

### Hand off to another agent

Choose **Hand off to another agent** from the conversation’s **…** menu, then pick an enabled agent and model. Edit the original request, recent excerpts and note links in the preview. To include a specific passage, select it and choose **Quote** first. Open the new draft and send it when ready. The original conversation and its unsent draft stay in place.

### Follow tasks and pick up earlier work

- **History.** Group chats by linked note or project. Search by title or linked note, pin a conversation, or mark it unread. Right-click a related conversation and choose **View branch tree** to switch between forks.
- **Branch during a reply.** With Claude Code, Codex, Grok Build, Pi, OpenCode v2 or Antigravity CLI 1.5.28+, you can start a branch from a completed turn while the original chat keeps running. The partial reply stays in the original chat.
- **Subagents.** Open **Subagents** above the composer to stop supported running tasks or revisit recorded results. Drag the divider to resize the transcript below the main chat, or expand it for a closer look. A provider may supply a full transcript or only the recorded prompt, tools, and result. Escape goes back one level. Clearing finished entries keeps the original conversation.
- **Long replies.** Expand completed work to inspect tool calls. Auto-scroll stops when your question reaches the top. Scroll up to pause earlier, or return to the bottom to keep following the reply. Copy or quote rendered formulas as TeX.

<img src="assets/screenshots/tasks.png" width="406" alt="Two completed subagents in the task list">

<img src="assets/screenshots/subagent.png" width="468" alt="Main chat above a resizable subagent transcript with the task, result and source note">

### Keep reading in Zen mode

Collapse the sidebar to keep a floating composer over your note. Preview the latest reply above your draft, expand the conversation and drag its top edge to adjust the height. You can switch chats or minimize the panel. Reopen the sidebar to dock it again.

<img src="assets/screenshots/zen.png" width="820" alt="Zen mode showing a reply preview, two attached notes and an unsent follow-up">

<details>
<summary>Zen controls and keyboard shortcuts</summary>

Drag the bottom handle or focus it and use arrow keys. Hold Shift for larger steps. Home or a double-click on the handle returns the panel to the bottom center. The panel remembers its position. Disable **Enable zen mode** in general settings to keep chat in the sidebar. Main-area tabs and pop-out windows stay in place.

In **Settings → Hotkeys**, assign **Toggle Zen panel**, **Toggle Zen conversation history**, or **Toggle chat input focus**. The last command moves between a visible chat input and the previous control without opening a new chat.

</details>

### Install official Obsidian skills and use vault tools

In **Settings → Oh My Claudian → Skills → Official Obsidian skills**, choose any of the ten built-in agents. Install the recommended Markdown, Bases, Canvas and CLI skills offline, or select individual [official skills](https://github.com/obsidianmd/obsidian-skills). After installing, open a chat with that agent, then return here and select **Check visibility**.

<img src="assets/screenshots/skills.png" width="649" alt="Official skills for Claude Code with the four recommended skills and vault install location">

<details>
<summary>Installation paths, skill discovery and updates</summary>

Claude uses `.claude/skills`. The other nine share `.agents/skills` in this vault. Visibility depends on native workspace trust, session state and CLI version. Pi and OMP use the advertised `/skill:` form. DeepSeek may require a native session first. The manager leaves global skills and disabled preferences alone. A tool found on PATH may still need setup.

If your vault is a subdirectory of a Git repository, Cursor may discover project skills at the repository root and skip the vault’s own `.agents/skills`. Check visibility in the active Cursor chat. Oh My Claudian keeps installs inside the vault and leaves parent directories untouched.

**Check for updates** contacts GitHub. Updates download Markdown and the license from the displayed commit and verify file hashes. Only unchanged packages installed here are updated. Previous versions stay under `.claudian/official-skills`. External tools are never installed automatically.

**Verify vault CLI** beside `obsidian-cli` asks the desktop launcher for the current vault path. It sends no note content and never changes CLI settings. A successful check applies to the desktop host only. Agents with the vault tool receive guidance to use it first for supported operations and to avoid retrying denied actions through the CLI.

</details>

Type `/` to find commands and skills available to the current agent. MCP configuration depends on the provider. Claude Code, Codex, DeepSeek Harness, OpenCode and Pi can inspect backlinks, edit properties, move notes with link updates and send files to Obsidian trash. See [DeepSeek tool integration](docs/deepseek-obsidian-tools.md) for preset restrictions.

## Quick start

You need **Obsidian desktop 1.7.2+** and one supported agent. The plugin is free and MIT-licensed, with an interface available in 10 languages. Your provider's subscription, API costs and limits still apply.

1. In **Settings → Community plugins → Browse**, install and enable [Oh My Claudian](https://community.obsidian.md/plugins/oh-my-claudian).
2. Set up one agent in your terminal. Follow the [Claude Code quick start](https://code.claude.com/docs/en/quickstart), [Codex guide](https://developers.openai.com/codex/cli/) or [provider setup guide](docs/providers/README.md). **Antigravity users** should read the [account restrictions](docs/providers/README.md#antigravity-cli) first.
3. In **Settings → Oh My Claudian → Providers**, enable that agent, check **Readiness**, refresh the catalog if needed, and enable a chat model.
4. Run **Oh My Claudian: Open chat view** from the command palette. Select a model, type `@` and choose a note. Check that the note appears in the composer, then send the following prompt.

> Summarize this note in three bullets. Link the source note and suggest one next step. Do not modify any files.

## Try the sample workflow

Copy the three [Project Atlas notes](docs/demo-vault) into a test vault, configure the plugin there and attach all three notes with `@`.

> Compare these notes. Propose three small actions for tomorrow's review. Link each action to its source. Do not edit any files yet.

Check the links. When you are ready to write, send a second request.

> Add a “Next steps” section to Project Brief.md with these three actions and their source links. Keep the existing text and leave the other notes unchanged.

**Check permissions before sending.** Chat tools may write files immediately. An approval prompt appears only when the provider requests one. An edit card shows a diff when supported, and the edit may already have happened. Open the note to verify it. [Full walkthrough](docs/demo.md)

<img src="assets/screenshots/approval.png" width="406" alt="An edit approval request with Deny, Allow once and Always allow options">

If a file in the changed files list offers **Undo edits**, wait for the chat to finish, then check the filename and edit count before confirming. The plugin stops if it cannot verify the file contents or the active conversation. Rewinding a chat is separate from restoring a file.

## Supported providers

Choose a provider by the actions you need. Each name links to official resources. See [setup and version notes](docs/providers/README.md) for all ten integrations, including [Hermes](docs/providers/README.md#hermes-agent) and [DeepSeek](docs/providers/README.md#deepseek-harness). For Gemini models, check the catalog available to your [Antigravity account](docs/providers/README.md#antigravity-cli).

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

✓ indicates support in this plugin. A dash means the integration does not expose that control. Availability also depends on the CLI version, model, permissions and conversation state. **Rewind** changes conversation history. Do not rely on it to undo file edits.

## Relationship to Claudian

Oh My Claudian is an independently maintained fork of [Claudian](https://github.com/YishenTu/claudian) by Yishen Tu. It retains the original MIT license and builds on its sidebar chat, note mentions, slash commands and inline editing.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Provider CLI is not found | Check **Readiness** in the provider's settings. If the CLI works in a terminal but is not discovered in Obsidian, set its executable path. GUI applications can have a different `PATH`. |
| No model is available | Refresh the provider's model catalog, enable the models you want, and check CLI authentication. |
| A control or command is missing | Check whether the selected provider supports it. Provider integrations expose different capabilities. |
| An edit card has no diff | The provider must return a supported diff or edit payload. A successful tool status alone does not include changed lines. |

For provider installation and authentication, use the official documentation linked under [Supported providers](#supported-providers). For a plugin issue, [report a bug](https://github.com/lee259/oh-my-claudian/issues) with your plugin version, Obsidian version, operating system, provider, CLI version, and reproduction steps. Remove credentials and private note content from logs or screenshots.

### Claude authentication fails while the CLI subscription works

If Claude reports `authentication_failed` in Obsidian while the same CLI works with a subscription in your terminal, an inherited `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` may be taking precedence over subscription sign-in. Choosing another CLI path does not clear those inherited credentials.

In **Settings → Oh My Claudian → Providers → Claude Code → Environment → Custom variables**, add an empty assignment only for the conflicting credential you intend to disable:

```env
ANTHROPIC_API_KEY=
```

Use `ANTHROPIC_AUTH_TOKEN=` instead when that is the conflicting credential. Keep these assignments in Claude's provider settings so other providers remain unaffected. Retain credentials needed for custom API endpoints. When requesting help, share variable names rather than secret values.

## Safety and privacy

Unsent chat text is saved automatically under `.claudian/drafts/` in the vault and restored when you reopen a conversation or restart Obsidian. Unsent text in blank tabs is restored too. Closing a blank tab or deleting a conversation clears its draft. These files may sync with your vault; protect them as you would your notes. Images, quotes, and other attachments are not restored after a restart and must be added again.

Oh My Claudian is local-first and does not send telemetry. Your prompts, attachments, and tool results are sent to the provider you select and its configured model services, including Google when Antigravity is selected. Network access also includes CLI version checks against the npm registry and configured MCP endpoints. CLI discovery and launches read relevant local environment variables, such as `PATH`, `HOME`, and `USERPROFILE`, to locate and run provider CLIs. These values are used locally and are not collected for plugin telemetry; provider CLI processes may use their inherited environment according to their own behavior.

The agent starts in your vault. Its access can extend beyond that directory. A local CLI, shell command, MCP server, plugin, or child process may access files, network services, and credentials available to your OS account. Safe/approval mode reduces accidental actions but cannot guarantee isolation. Review provider permissions carefully, especially before enabling YOLO, bash mode, browser access, MCP servers, or external context paths.

External files are attached explicitly as context. Attaching or mentioning a file does not grant write access; direct edits outside the vault are subject to the provider approval flow when supported.

## Development

Use Node.js 24 and the pnpm version declared in `package.json`. To build directly in a vault:

```bash
cd /path/to/vault/.obsidian/plugins
git clone https://github.com/lee259/oh-my-claudian.git
cd oh-my-claudian
pnpm install --frozen-lockfile
pnpm run build
```

Enable the plugin under **Settings → Community plugins**. For ongoing development:

```bash
pnpm run dev
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run build
```

`pnpm run dev` watches TypeScript, styles, and `manifest.json`. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for contribution and validation guidance. [GitHub Releases](https://github.com/lee259/oh-my-claudian/releases) contains version-specific changes.

## License

Licensed under the [MIT License](LICENSE).

The bundled Hermes Agent desktop mark is distributed under the MIT License. [Nous Research copyright and license](src/shared/assets/hermes-brand-LICENSE.txt)
