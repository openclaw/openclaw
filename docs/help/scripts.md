---
summary: "Repository scripts: purpose, scope, and safety notes"
read_when:
  - Running scripts from the repo
  - Adding or changing scripts under ./scripts
title: "Scripts"
---

`scripts/` holds helper scripts for local workflows and ops tasks. Use these when a task is clearly tied to a script. Otherwise prefer the CLI.

## Conventions

- Scripts are **optional** unless referenced in docs or release checklists.
- Prefer CLI surfaces when they exist (example: `openclaw models status --check`).
- Assume scripts are host-specific. Read them before running on a new machine.

## Formatting and linting

`pnpm format` formats the code, `pnpm format:check` checks it, and `pnpm lint` runs the linters. To force oxfmt, use `OPENCLAW_FORMAT_TOOL=oxfmt pnpm format`. See the [tool selector](https://github.com/openclaw/openclaw/blob/main/contributing/reference/test/local.md#openclaw-bun-fork) and the [formatter list](https://github.com/openclaw/openclaw/blob/main/scripts/README.md#formatting-and-lint-selection) for details.

## Auth monitoring scripts

These optional scripts watch a **Claude Code CLI subscription token** on a remote host and let you sign in again from a phone. For general model auth, see [Authentication](/gateway/authentication).

- `scripts/setup-auth-system.sh` - one-time setup: checks current auth, helps generate a long-lived `claude setup-token`, and prints systemd/Termux install steps.
- `scripts/claude-auth-status.sh [full|json|simple]` - checks Claude Code + OpenClaw auth status.
- `scripts/auth-monitor.sh` - sends a notification (via `openclaw message send`, ntfy.sh, or both) when the token is about to expire. Env: `WARN_HOURS` (default `2`), `NOTIFY_PHONE`, `NOTIFY_NTFY`. Schedule it with `scripts/systemd/openclaw-auth-monitor.{service,timer}` (every 30 minutes).
- `scripts/mobile-reauth.sh` - re-runs `claude setup-token` and prints URLs to open on a phone, for use over SSH from Termux.
- `scripts/termux-quick-auth.sh`, `scripts/termux-auth-widget.sh` - Termux:Widget scripts that show the status over SSH and open the sign-in steps when auth has expired.

To use a Claude CLI login with OpenClaw, follow [Claude CLI reuse](/gateway/authentication#anthropic-claude-cli-reuse).

## GitHub read helper

Use `scripts/gh-read` when you want `gh` to use a GitHub App installation token for repo-scoped read calls. This leaves normal `gh` on your personal login for write actions.

Required env:

- `OPENCLAW_GH_READ_APP_ID`
- `OPENCLAW_GH_READ_PRIVATE_KEY_FILE`

Optional env:

- `OPENCLAW_GH_READ_INSTALLATION_ID` when you want to skip repo-based installation lookup
- `OPENCLAW_GH_READ_PERMISSIONS` as a comma-separated override for the read permission subset to request

Repo resolution order:

- `gh ... -R owner/repo`
- `GH_REPO`
- `git remote origin`

Examples:

- `scripts/gh-read pr view 123`
- `scripts/gh-read run list -R openclaw/openclaw`
- `scripts/gh-read api repos/openclaw/openclaw/pulls/123`

## When adding scripts

- Keep scripts focused and documented.
- Add a short entry in the relevant doc (or create one if missing).

## Related

- [Testing](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing.md)
- [Testing live](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing-live.md)
