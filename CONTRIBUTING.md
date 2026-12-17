# Contributing to Oh My Claudian

Issues and pull requests are welcome. Issues are the preferred way to contribute: if you describe the problem and your environment clearly, I will review it and make a best effort to address it.

## Before You Start

- Search existing issues and pull requests to avoid duplicates.
- For a substantial change, open an issue first so the problem and scope can be discussed before implementation.
- Keep each pull request focused on one problem. Unrelated fixes, refactors, formatting changes, or dependency updates should be submitted separately.

## Reporting an Issue

A useful issue explains the problem well enough for someone else to understand and reproduce it. Please include:

- What you were trying to do.
- What happened and what you expected instead.
- Clear reproduction steps or a minimal example.
- Your Oh My Claudian version, Obsidian version, operating system, provider, provider CLI version, and installation method.
- Relevant logs, screenshots, or recordings.

Remove API keys, tokens, private vault content, personal paths, and other sensitive information before attaching logs or screenshots.

For a feature request, start with the user problem or unmet use case. A proposed solution is helpful, but explaining the need is more important than prescribing an implementation.

## Pull Requests

Pull requests are welcome when they solve a specific, well-defined problem. A pull request description must explain:

- **Why:** the problem being solved, who it affects, and why it is worth solving.
- **What:** the behavior or code that changes.
- **Why this approach:** why the proposed design is a good fit, including meaningful alternatives and tradeoffs.
- **Validation:** tests and manual checks performed, with screenshots or recordings for user-facing changes.
- **Impact:** known limitations, compatibility or data risks, and any follow-up work.
- **Context:** a linked issue when one exists.

Please also:

- Add or update tests for behavior changes and bug fixes.
- Preserve provider and feature ownership boundaries; avoid coupling shared feature code to provider internals.
- Avoid new production dependencies unless the need and tradeoff are explicit.
- Update documentation when behavior or user-facing configuration changes.

## New Provider Policy

Provider additions must include focused tests and a clear explanation of the runtime, permission, history, and settings behavior they introduce.

Provider contributions should preserve provider isolation, use provider-native behavior where possible, and document any capabilities that are intentionally unavailable. Changes that improve an existing provider should follow the same focused pull request requirements.

## Development

Oh My Claudian requires the Node.js version declared in `.node-version`.

```bash
pnpm install --frozen-lockfile
pnpm run dev
```

For a bug fix or new behavior, add or update a failing test first, then make the narrowest implementation change that passes it. Use focused checks while iterating. Before submitting a pull request, run the full verification suite:

```bash
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run check:open-handles
pnpm run build
pnpm run check:performance
```

For a short feedback loop, use `pnpm run test:affected` or pass a comparison ref such as `pnpm run test:affected HEAD~1`. The default base is the merge base with `fork/main`. The command includes unstaged and untracked files, asks Jest for related suites, and always runs the engineering checks. It falls back to full testing for missing refs, deletions, configuration changes, unmapped files or more than eight changed paths. Dynamic imports may escape Jest dependency analysis. Keep the full pre-PR checks.

`pnpm run check:open-handles` checks process, ACP, settings, chat session and execution tests serially. Pass a Jest path pattern to investigate another suite. The platform regression workflow runs weekly and can be dispatched manually.

The Windows full-suite job reports all failing cases and blocks new ones by file and full test name. It reruns the pinned pre-rollout revision `7c357a91b` on the same runner when a test fails. Read the job summary and both Jest reports for existing failures. A successful comparison does not imply all Windows tests pass. Keep the separate Windows runtime checks strict. Remove the reference run once the Windows suite is clean.

For user-facing settings changes, manually check every provider tab (Claude Code, Codex, Cursor, Grok Build, OpenCode, OMP, and Pi) when the provider is available. Confirm that readiness status reflects the provider's own CLI and model configuration, and that refreshing the panel does not mutate provider-native files. For Cursor, usage counts are currently unavailable from upstream ACP and should not be treated as a Claudian regression; persisted transcript hydration is read-only and only applies to Claudian conversations with a saved Cursor session ID.

When changing provider settings, also verify that enabling or disabling a provider immediately refreshes its readiness panel. For model catalog changes, check the cached/stale/failed state, default model label, and all-versus-explicit selection behavior for the affected provider.

During development, `pnpm run dev` also watches styles and `manifest.json`. Set `OBSIDIAN_VAULT` in `.env.local` to copy rebuilt resources into a test vault automatically.

The project architecture and area-specific development rules are documented in `AGENTS.md` and the scoped `AGENTS.md` files under `src/`.
