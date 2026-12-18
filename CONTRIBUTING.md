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
pnpm run test:mutations
pnpm run build
pnpm run check:performance
```

Each pull request runs CI once. Its read-only rehearsal downloads the verified build by artifact ID and checks the release files. Tag pushes independently run reusable CI before publishing. Use `pnpm run test:native` to reproduce the Windows checks and the targeted macOS checks for process, storage, launch and tooling changes. Manual and weekly Platform regression runs still exercise the full suite on both platforms.

For real desktop checks, see the [isolated empty and mixed workloads](scripts/desktop/README.md). The mutation runner uses a temporary copy and requires a named test to detect each change. When moving a guarded invariant, update its exact source match and verify that the intended assertion still fails.

The production build ships a single `main.js`. Static imports remain ordinary JavaScript. Modules behind dynamic imports ship as compressed literals in the same file. Node compiles those bundled bytes on first use. Keep vault, network and runtime strings out of the compiler. Run `pnpm run analyze:bundle --unpack` to inspect the deferred sources under `.context/` without executing the plugin. Development keeps the ordinary esbuild watch bundle.

Place Jest suites under `tests/unit/` or `tests/integration/` with a `.test.ts` or `.test.tsx` suffix. The engineering checks compare the on-disk inventory to Jest discovery, including during affected runs.

Use `pnpm run test:shuffle --seed=20261218` to reproduce the original order-dependent failures. Weekly and manual Platform regression runs also print a second seed derived from the run ID. Jest randomizes tests within each suite. Pass the reported seed and the same test paths to reproduce a failure locally.

The native runner discovers process, storage, bootstrap, CLI, vault and provider runtime suites, plus direct filesystem or child process fixtures. For indirect native work outside those areas, name the suite `*.native.test.ts` or `*.native.test.tsx`. Run `node --test scripts/nativeTestSelection.test.mjs` to check the macOS pull request triggers. Include the corresponding source path when adding a new platform-sensitive area.

For a short feedback loop, use `pnpm run test:affected` or pass a comparison ref such as `pnpm run test:affected HEAD~1`. The default base is the merge base with `fork/main`. The command includes unstaged and untracked files, asks Jest for related suites, and always runs the engineering checks. It falls back to full testing for missing refs, deletions, configuration changes, unmapped files or more than eight changed paths. Dynamic imports may escape Jest dependency analysis. Keep the full pre-PR checks.

`pnpm run check:open-handles` checks process, ACP, settings, chat session and execution tests serially. Pass a Jest path pattern to investigate another suite. The platform regression workflow runs weekly and can be dispatched manually.

Windows and macOS run the same full test command. Every failure blocks its platform job. The full Jest reports are available in the workflow artifacts for seven days. The separate Windows provider runtime check continues to run on every pull request to main.

For user-facing settings changes, manually check the settings tab of each available provider listed in `BUILT_IN_PROVIDER_MODULES` in `src/providers/index.ts`. Confirm that readiness status reflects the provider's own CLI and model configuration, and that refreshing the panel does not mutate provider-native files. For Cursor, usage counts are currently unavailable from upstream ACP and should not be treated as a Claudian regression; persisted transcript hydration is read-only and only applies to Claudian conversations with a saved Cursor session ID.

When changing provider settings, also verify that enabling or disabling a provider immediately refreshes its readiness panel. For model catalog changes, check the cached/stale/failed state, default model label, and all-versus-explicit selection behavior for the affected provider.

During development, `pnpm run dev` also watches styles and `manifest.json`. Set `OBSIDIAN_VAULT` in `.env.local` to copy rebuilt resources into a test vault automatically.

The project architecture and area-specific development rules are documented in `AGENTS.md` and the scoped `AGENTS.md` files under `src/`.
