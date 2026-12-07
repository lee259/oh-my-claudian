# Grok Provider

`src/providers/grok/` adapts Grok Build through Agent Client Protocol over a `grok agent --no-leader stdio` subprocess.

## Dependency Boundary

- Standard ACP transport and interaction mechanics may be shared. xAI extensions, launch policy, model semantics, tool normalization, session metadata, and history interpretation remain Grok-owned.
- Do not add a generic ACP runtime superclass. Share protocol primitives while keeping provider policy and lifecycle explicit.

## Ownership

| Area | Owns |
| --- | --- |
| `execution/` | Grok process/session binding, native connection, execution state, interaction routing, snapshots, and recovery |
| `runtime/` | CLI resolution, xAI extension calls, model-catalog discovery, environment construction, and notification normalization |
| `history/` | Read-only native-history discovery and replay projection |
| `app/` and `commands/` | Workspace command metadata and model-catalog coordination |
| `types.ts` and provider settings | Typed Grok provider state and current-device discovery snapshots |

- Provider-owned conversation data stays behind `GrokProviderState` helpers; feature code must not inspect it.

## Protocol and Session Rules

- Account authentication is Grok-native. Never call ACP `authenticate` automatically or persist xAI credentials.
- Preserve `Conversation.sessionId` and provider state across prompt, CLI-path, and environment changes. Recycle the process and load the same native session.
- Read 1.x history under `~/.grok/sessions/` and Unified history through a read-only `session/load` replay. Resolve the store from the configured CLI. A partial replay cannot identify a safe rewind or fork checkpoint.
- Grok Unified rewinds conversations only. Its forks keep the target prompt, and a busy source may require a temporary full copy to resolve that index. Close and delete the copy once it has served that purpose.
- Set `_GROK_CLAUDE_MARKER_OVERRIDE=1` after merging environment settings to keep inherited Claude defaults from changing Grok's approval mode. Unified then uses the MCP configuration in Grok's `config.toml`.
- Send image attachments as ACP image content blocks and rehydrate their persisted native blocks. Use Grok's `_x.ai/interject` and `_x.ai/session/fork` extensions behind typed provider-owned boundaries for steering and forks.
- Keep Grok/xAI tools enabled and preserve unknown tool data losslessly. Adapt Grok task-family lifecycle calls into the shared subagent renderer while retaining their raw names and payloads.
- Expose xAI's Auto, Ask, Plan, Accept edits, and Always approve semantics. Ask maps to Grok's default permission mode; Auto sets `autoMode`; Accept edits automatically approves only edit permissions; Plan is the native ACP session mode layered over the remembered base; Always approve maps to xAI's `yoloMode` extension. Keep Ask as the default and do not label these as generic Safe/YOLO presets.

## Models and Settings

- Model selections are `grok/<raw-id>` in Claudian and raw ids on the ACP wire. With legacy `visibleModels: null`, catalog order retains native-default compatibility. Once the user persists an explicit enabled-model order, its first entry is the provider fallback and supersedes the discovered native default.
- `GrokChatUIConfig` emits enabled options in reverse persisted order because the shared upward-opening toolbar reverses options for display; settings/default resolution continue to use the persisted order directly.
- Catalog snapshots are current-device scoped and contain only normalized non-secret metadata.
- Expose Low, Medium, and High as the initial fallback for enabled models. Prefer session-independent native queries for model reasoning metadata, with real ACP sessions as a discovery fallback; never create a chat session solely for discovery. Persist and prefer the chosen model's advertised reasoning metadata, and prune reasoning state when a model is disabled.
- Do not rewrite `~/.grok/config.toml`, own BYOK endpoints, or source shell startup files.
- Any change to Grok environment text or resolved CLI-path fingerprint clears device discovery state and reloads provider processes while preserving native conversation identifiers.

## Repository Instructions vs Runtime Instructions

- This `AGENTS.md` is a repository developer guide for contributors editing Claudian's Grok adapter.
- Vault/runtime `AGENTS.md` files belong to the user and are discovered natively by Grok.
- Claudian must never create, import, append, suppress, rewrite, or explicitly inject vault/runtime `AGENTS.md` files.

## Evidence and Fixtures

- Provider behavior that is not established by standard ACP must be backed by sanitized Grok protocol evidence.
- Put raw captures and throwaway scripts in `.context/`. Never commit credentials, private prompts, absolute personal paths, or raw user configuration.
