---
name: prototype-openclaw-tui
description: Build throwaway, fixture-driven OpenClaw Clack or Pi TUI prototypes and compare multiple interactive variants side by side in tmux without running the full application or touching live state.
user-invocable: true
disable-model-invocation: true
---

# Prototype OpenClaw TUI

## Rules

- Read root and scoped `AGENTS.md`. Preserve unrelated and pre-existing changes.
- Put a throwaway `*.prototype.ts` beside the target. Use the real renderer, theme, copy, and component where practical, not the full app when isolation suffices.
- Replace scanning, models, network, installs, config writes, SQLite, and other durable effects with deterministic in-memory fixtures.

## Choose the renderer

- Wizard, onboarding, configuration, doctor, selection, or progress surface:
  use `createClackPrompter()` from `src/wizard/clack-prompter.ts`.
- Agent shell, chat, overlay, editor, selector, or `src/tui/**` component:
  use `@earendil-works/pi-tui` and the existing OpenClaw component.

Do not invent a shared Clack/Pi abstraction. They are separate prototype
recipes joined only by the tmux comparison loop.

## Workflow

1. Read the target, renderer adapter, callers, and nearby tests. Build the smallest executable harness.
2. Compare two to six structurally distinct `--variant=<id>` options with identical fixtures and terminal dimensions. Unless explicitly comparing greenfield designs, show the unchanged implementation first as `--variant=baseline` and the no-argument default.
3. Give each variant its own tmux pane and PTY. Never pipe interactive output.
4. Record the chosen direction at handoff. Only implement if tasked, with normal validation and tests. Never promote the prototype directly.

## Launch the comparison grid

Pass the session name, repo path, then title/command pairs:

```bash
.agents/skills/prototype-openclaw-tui/scripts/launch-tmux-grid.sh \
  --open \
  app-recommendations-prototype "$PWD" \
  "A - Baseline" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=baseline" \
  "B - Grouped" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=grouped" \
  "C - Focused" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=focused"
```

After edits, `--refresh` keeps the session and attached terminal but builds a new grid before removing the old window. Window and pane IDs change and old commands stop. Without `--refresh`, the launcher refuses to replace a session.

```bash
.agents/skills/prototype-openclaw-tui/scripts/launch-tmux-grid.sh \
  --refresh \
  app-recommendations-prototype "$PWD" \
  "A - Baseline" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=baseline" \
  "B - Grouped" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=grouped" \
  "C - Focused" "node --import tsx src/wizard/setup.app-recommendations.prototype.ts --variant=focused"
```

`--open` uses the user's
`.command`-associated terminal app on macOS, Windows Terminal from WSL, or the
first available Linux launcher from `xdg-terminal-exec`, `$TERMINAL`, and
`x-terminal-emulator`. If no supported launcher is available, the tmux session
remains ready at equal detached dimensions and the script exits successfully
after printing the manual attach command. Attach, then run `--refresh` once to
adopt the terminal's larger dimensions. The same guidance applies if an
external terminal opens but does not attach within ten seconds. When invoked
from a non-interactive `TERM=dumb` environment, the launcher removes its
inherited `NO_COLOR` only from prototype pane processes so the external
terminal can detect and render its normal colors. Prefer the external terminal
over the Codex in-app terminal unless the user asks for the in-app surface.
Leave the session running for user review unless asked to stop it.

## Handoff

Report:

- the prototype path and exact run command;
- the tmux session name and attach command;
- which effects were replaced with fixtures;
- available variant ids;
- whether the prototype changed production code (normally no).
