# Troubleshooting, Skills, and Privacy Reference

[Back to README](../README.md) · [Provider setup](providers/README.md) · [Sample workflow](demo.md)

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Provider CLI is not found | Check **Readiness** in the provider's settings. If the CLI works in a terminal but is not discovered in Obsidian, set its executable path. GUI applications can have a different `PATH`. |
| No model is available | Refresh the provider's model catalog, enable the models you want, and check CLI authentication. |
| A control or command is missing | Check whether the selected provider supports it. Provider integrations expose different capabilities. |
| An edit card has no diff | The provider must return a supported diff or edit payload. A successful tool status alone does not include changed lines. |

For provider installation and authentication, use the official documentation linked under [Supported providers](../README.md#supported-providers). For a plugin issue, [report a bug](https://github.com/lee259/oh-my-claudian/issues) with your plugin version, Obsidian version, operating system, provider, CLI version, and reproduction steps. Remove credentials and private note content from logs or screenshots.

### Claude authentication fails while the CLI subscription works

If Claude reports `authentication_failed` in Obsidian while the same CLI works with a subscription in your terminal, an inherited `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` may be taking precedence over subscription sign-in. Choosing another CLI path does not clear those inherited credentials.

In **Settings → Oh My Claudian → Providers → Claude Code → Environment → Custom variables**, add an empty assignment only for the conflicting credential you intend to disable:

```env
ANTHROPIC_API_KEY=
```

Use `ANTHROPIC_AUTH_TOKEN=` instead when that is the conflicting credential. Keep these assignments in Claude's provider settings so other providers remain unaffected. Retain credentials needed for custom API endpoints. When requesting help, share variable names rather than secret values.

## Feature reference

### Official Obsidian skills

In **Settings → Oh My Claudian → Skills → Official Obsidian skills**, choose any of the ten built-in agents. Install the recommended Markdown, Bases, Canvas, and CLI skills offline, or select individual [official skills](https://github.com/obsidianmd/obsidian-skills). After installing, open a chat with that agent, then return to settings and select **Check visibility**.

- **Install locations**: Claude uses `.claude/skills`. The other nine agents share `.agents/skills` in this vault. Visibility depends on native workspace trust, session state, and CLI version. Pi and OMP use the advertised `/skill:` form. DeepSeek may require a native session first. The manager leaves global skills and disabled preferences alone. A tool found on `PATH` may still need setup.
- **Vault inside a Git repository**: If your vault is a subdirectory of a Git repository, Cursor may discover project skills at the repository root and skip the vault's own `.agents/skills`. Check visibility in the active Cursor chat. Oh My Claudian keeps installs inside the vault and leaves parent directories untouched.
- **Updates**: **Check for updates** contacts GitHub, downloads Markdown and the license from the displayed commit, and verifies file hashes. Only unchanged packages installed here are updated. Previous versions stay under `.claudian/official-skills`. External tools are never installed automatically.
- **Verify vault CLI**: Next to `obsidian-cli`, this asks the desktop launcher for the current vault path. It sends no note content and never changes CLI settings. A successful check applies to the desktop host only. Agents with the native vault tool receive guidance to use it first for supported operations and to avoid retrying denied actions through the CLI.

See [DeepSeek tool integration](deepseek-obsidian-tools.md) for DeepSeek preset restrictions.

### Quoting notes and PDFs

- **Quote selection in chat**: Select a passage in a note and run **Oh My Claudian: Quote selection in chat** to keep a snapshot while you edit or switch notes. Editing mode includes the note path and line range; reading mode keeps the selected text and path without guessing line numbers. Assign a shortcut in **Settings → Hotkeys**.
- **Insert PDF text**: Choose **+ → Insert PDF text**, or drop or paste a PDF into chat. Enter a page or range such as `2-4`, review the text, and insert it into the draft. Obsidian extracts the text locally so agents receive only the text excerpt while images and the original PDF stay local. Choose one file up to 25 MB and up to 10 pages or 24,000 characters at a time. Scanned pages need OCR first.
- **Save a reply as Markdown**: Headings, links, lists, tables, and code blocks are converted back to Markdown. Choose an existing folder. After saving, select **Open note** or **Undo saved text**. Undo preserves later additions and stops on conflicts; if you created a new note, undo leaves the file in place.

### Zen mode controls and shortcuts

- Drag the bottom handle or focus it and use arrow keys (hold `Shift` for larger steps). Press `Home` or double-click the handle to return the panel to the bottom center. The panel remembers its position.
- Disable **Enable zen mode** in general settings to keep chat in the sidebar. Main-area tabs and pop-out windows stay in place.
- In **Settings → Hotkeys**, assign **Toggle Zen panel**, **Toggle Zen conversation history**, or **Toggle chat input focus**. The last command moves between a visible chat input and the previous control without opening a new chat.

### Permissions and undoing file edits

- **Check permissions before sending**: Chat tools may write files immediately. An approval prompt appears only when the provider requests one. An edit card shows a diff when supported, and the edit may already have happened.
- **Undo edits**: If a file in the changed files list offers **Undo edits**, wait for the chat to finish, then check the filename and edit count before confirming. The plugin stops if it cannot verify the file contents or the active conversation. Rewinding a chat is separate from restoring a file.

## Safety and privacy

- **Drafts**: Unsent chat text and quoted message drafts are saved automatically under `.claudian/drafts/` in the vault and restored when you reopen a conversation or restart Obsidian (including blank tabs). Closing a blank tab or deleting a conversation clears its draft. These files may sync with your vault; protect them as you would your notes. Images and other attachments are not restored after a restart and must be added again.
- **Local-first network model**: Oh My Claudian does not send plugin telemetry. Your prompts, attachments, and tool results are sent to the provider you select and its configured model services, including Google when Antigravity is selected. Network access also includes CLI version checks against the npm registry and configured MCP endpoints. CLI discovery and launches read relevant local environment variables, such as `PATH`, `HOME`, and `USERPROFILE`, to locate and run provider CLIs. These values are used locally and are not collected for plugin telemetry; provider CLI processes may use their inherited environment according to their own behavior.
- **OS and vault access**: The agent starts in your vault, and its access can extend beyond that directory. A local CLI, shell command, MCP server, plugin, or child process may access files, network services, and credentials available to your OS account. Safe/approval mode reduces accidental actions but cannot guarantee isolation. Review provider permissions carefully, especially before enabling YOLO, bash mode, browser access, MCP servers, or external context paths.
- **External files**: External files are attached explicitly as context. Attaching or mentioning a file does not grant write access; direct edits outside the vault are subject to the provider approval flow when supported.
