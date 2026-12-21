# CSS Style Guide

`src/style/` contains modular CSS that builds into root `styles.css`.

## Structure

| Area | Owns |
| --- | --- |
| `base/` | Variables, container primitives, animations, and global visibility behavior |
| `components/` | Reusable chat surfaces such as messages, input, tabs, navigation, history/session management, status, context, citations, and tool output |
| `toolbar/` | Composer and provider-option controls |
| `features/` | Styles coupled to a named feature workflow such as context, diff, inline edit, plan mode, or commands |
| `modals/` | Modal-specific layouts |
| `settings/` | Shared settings shell and provider settings modules |
| `accessibility.css` | Cross-feature accessibility adaptations |
| `index.css` | Complete module inclusion and deterministic build order |

Choose a folder by UI ownership, not by the screen where a selector happens to appear. Shared visual primitives belong in `components/`; behavior-specific selectors stay with their feature.

## Boundaries

- TypeScript owns semantic and lifecycle state. CSS may render classes and attributes but must not be treated as the source of truth for state transitions.
- Feature-specific styling must not leak provider behavior into shared selectors. Provider variants should use explicit provider classes or data attributes supplied by UI config.
- Keep Obsidian host-selector overrides narrow. Do not globally restyle host classes when a Claudian container can scope the rule.
- Root `styles.css` is generated output. Never edit it directly.

## Build Rules

- `npm run build:css` builds root `styles.css`.
- `npm run dev` and `npm run build` both invoke the CSS build.
- Every new module must be registered in `index.css`; otherwise the CSS build should fail.

## Conventions

- Claudian-owned classes use the `.claudian-` prefix.
- Shared Obsidian host selectors and generic state classes may remain unprefixed.
- Prefer BEM-lite names: `.claudian-{block}`, `.claudian-{block}-{element}`, `.claudian-{block}--{modifier}`.
- Use Obsidian CSS variables such as `--background-*`, `--text-*`, and `--interactive-*`.
- Use `var(--font-monospace)` for code blocks.
- Theme adaptation is the default for visual state colors: use Obsidian semantic variables such as `--interactive-accent`, `--text-error`, `--color-blue`, `--color-cyan`, `--color-pink`, `--color-red`, `--color-green`, and `--color-orange`, or derive a tint with `color-mix()`.
- Do not add literal foreground or background colors for plan, permission, mode, warning, error, selection, code, or diff states. Provider brand colors may remain literal behind the `--claudian-brand-*` tokens because they identify providers; verify their light/dark contrast when changing them.
- Fixed black/white values are limited to intentional overlays and depth effects. Component surfaces and popovers must use `--background-*` variables directly instead of light/dark hex fallbacks.

## Design System Invariants

Enforced by `tests/unit/style/design-system.test.ts`. Do not introduce ad-hoc color or surface divergences without updating both this contract and the guardrail tests.

| Channel | Token(s) | Owns |
| --- | --- | --- |
| Neutral chrome | `--background-*`, `--text-*`, `--background-modifier-*` | Containers, inputs, popovers, dividers, resting controls |
| Session brand | `--oh-my-claudian-brand`, `--oh-my-claudian-brand-rgb` | Active provider identity: provider icons, user message bubbles, enabled Send CTA, reasoning slider fill, context usage fill |
| Host focus | `--interactive-accent` | Keyboard `:focus-visible` outlines and Obsidian-native focus/selection rings only |
| Semantic state | `--text-error`, `--color-orange`, `--color-purple` | Stop/destructive/error (`--text-error`), context >80% warning (`--color-orange`), infinity effort (`--color-purple`) |

- **Sidebar / Zen parity**: `features/zen-mode.css` owns the floating capsule shell and collapsed-tools visibility only. Never override user message bubble colors, Send/Stop button colors, or shared slider/popover tokens in `zen-mode.css`.
- **Composer popovers**: All composer popovers share `--background-secondary`, `1px solid var(--background-modifier-border)`, `var(--shadow-s)`, and `12px` radius. Width follows two tiers: `240px` for compact popovers (bound-conversation model picker in both list and controls views, context usage, `+` menu) and `300px` for rich list popovers (unbound multi-provider model browser, permission modes). Never change a popover's width when switching sub-views (`data-view`) inside the same popover.
- **Composer toolbar anchors**: `+` (`claudian-context-actions`) stays left-anchored (never reorder past Send), Send/Stop stays right-anchored and mounted without layout shifts, and sidebar popovers anchor above `.claudian-input-wrapper` so they never cover typed text.

## Specific Element Rules

Every Claudian-owned instance of an element listed below must use its required base pattern. A departure is allowed only through an explicit semantic or surface modifier; selector order, nesting, and inherited Obsidian styles are not exceptions.

### Buttons

- All buttons use `border: 0`, `background: transparent`, `box-shadow: none`, and `color: var(--text-muted)` at rest.
- Hover and `focus-visible` use `color: var(--text-normal)` while retaining no border, transparent background, and no box shadow. Filled hover or focus surfaces require an explicit modifier.
- Disabled buttons use `color: var(--text-faint)` and `cursor: default`, and must not retain hover, focus, or active emphasis.
- Button SVGs inherit `currentColor`; their width and height are declared by the button's base selector. Different icon sizing requires an explicit modifier.
- Apply the complete base pattern to the Claudian button class and its hover, focus, active, and disabled selectors so Obsidian cannot restore native button chrome in any state.

### Inputs and Textareas

- All standalone inputs and textareas use `min-width: 0`, `border: 1px solid var(--background-modifier-border)`, `background: var(--background-modifier-form-field)`, `box-shadow: none`, `color: var(--text-normal)`, and the inherited UI font.
- Hover retains the base border, background, and box shadow. Focus uses `outline: none` and `border-color: var(--interactive-accent)` without introducing a browser or Obsidian box shadow.
- Placeholders use `color: var(--text-muted)`. Disabled controls use `color: var(--text-faint)` and `cursor: default`.
- An input or textarea embedded in a wrapper uses `border: 0`, `background: transparent`, and `box-shadow: none` in every interaction state; the wrapper alone owns the border, background, radius, and focus treatment.
- Textareas use `resize: none` and `overflow-y: auto` by default. A resizable textarea requires an explicit modifier and bounded sizing.
- Error, warning, read-only, and semantic-mode treatments require explicit modifiers or scoped custom properties; they must override every affected interaction state.

### Tooltips

- A name-only hint on an icon-only control uses `aria-label` plus `data-tooltip-position`; Obsidian renders it. Do not also set `title`, which makes the browser draw a second, unthemed tooltip.
- Obsidian's global tooltip listener walks `closest('[aria-label]')`. Never put `aria-label` on containers or landmarks (`role="region"`, `dialog`, `group`, `list`, `radiogroup`, `<section>`, `<nav>`) or on controls whose visible text already names them; use `aria-labelledby` (pointing to a visible heading or `.claudian-sr-only`) instead so hovering inside a panel never spawns stray tooltips.
- A tooltip names a control. Teaching text, warnings, and errors belong in visible UI, not in a hover hint.

### In-flight feedback

- Match the feedback to the duration: nothing under 100 ms, disabled only from 100 ms to 1 s, disabled with a spinner from 1 s to 3 s, and a stage label beyond 3 s.
- Bind `disabled` immediately so a slow action cannot be submitted twice, and delay any visible loading state by about 200 ms so a fast local action does not flash. `ProviderReadinessPanel` floors its visible check at 120 ms; reuse that shape instead of a bare busy flag.
- Reserve the space a control will occupy once its label or icon changes; a control that resizes mid-action reads as broken.

## Gotchas

- Obsidian uses `body.theme-dark` and `body.theme-light` for theme detection.
- Modal z-index must be greater than `1000` to overlay Obsidian UI.
- The single-panel history menu shares item primitives with chat content but must retain its own sizing, tab-state labels, and actions.
