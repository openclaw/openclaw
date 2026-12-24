---
summary: "CLI reference for `openclaw setup` (system-agent chat with onboarding fallback)"
read_when:
  - You want to chat with OpenClaw for setup or repair
  - You're doing first-run setup with the onboarding wizard
  - You want to set the default workspace path
  - You need the baseline-only setup flag for scripts
title: "Setup CLI"
---

# `openclaw setup`

What `openclaw setup` does depends on your system and flags:

| You run                                | Result                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------- |
| `openclaw setup` on a fresh system     | Guided onboarding, same as [`openclaw onboard`](/cli/onboard).              |
| `openclaw setup` on a configured one   | Interactive OpenClaw chat for setup and repair.                             |
| `openclaw setup -m "<request>"`        | One request to OpenClaw. Needs a working model; the Gateway can be stopped. |
| `openclaw setup --baseline`            | Creates config, workspace, and session folders only. Good for scripts.      |
| `openclaw setup --explain-error "..."` | Prints offline help for an error. Does not call a model or run setup.       |

Any onboarding option (`--wizard`, or a workspace, reset, mode,
flow, Gateway, daemon, skip, import, remote, or auth option) runs onboarding even
on a configured system.

`setup` accepts onboarding configuration flags, including auth, Gateway,
`--install-daemon`, `--tailscale`, `--skip-*`, and `--team`. See
[Onboard](/cli/onboard) and [CLI automation](/start/wizard-cli-automation) for the
full reference.

<Note>
In Nix mode (`OPENCLAW_NIX_MODE=1`) OpenClaw refuses setup writes because Nix manages the config file. Use the [nix-openclaw Quick Start](https://github.com/openclaw/nix-openclaw#quick-start) or your Nix package's source config.
</Note>

## Examples

```bash
openclaw setup
openclaw setup -m "status"
openclaw setup -m "restart gateway" --yes
openclaw setup --json
openclaw setup --wizard
openclaw setup --baseline
openclaw setup --workspace ~/.openclaw/workspace
openclaw setup --import-from hermes --import-source ~/.hermes
openclaw setup --non-interactive --accept-risk --mode remote --remote-url wss://gateway-host:18789 --remote-token <token>
openclaw setup --non-interactive --accept-risk --mode remote --remote-url wss://gateway-host:18789 --remote-password <password>
```

## Options

| Flag                           | Description                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `-m, --message <text>`         | Run one OpenClaw request.                                                                             |
| `--yes`                        | Approve persistent config writes for one `--message` request.                                         |
| `--explain-error <text>`       | Print offline guidance for a redacted error. With `--json`, returns a single `reply` field.           |
| `--workspace <dir>`            | Agent workspace. Existing agents keep their workspace unless you confirm the change with `--classic`. |
| `--baseline`                   | Create baseline config/workspace/session folders without onboarding.                                  |
| `--wizard`                     | Force interactive onboarding.                                                                         |
| `--classic`                    | Run the classic multi-step onboarding wizard; not valid with `--non-interactive`.                     |
| `--agent-name <name>`          | Name for the first agent, or for the coordinator with `--team`.                                       |
| `--team`                       | Set up a small team, as in `openclaw onboard --team`.                                                 |
| `--tui`                        | Continue in the terminal instead of the browser.                                                      |
| `--non-interactive`            | Run onboarding without prompts.                                                                       |
| `--accept-risk`                | Acknowledge full-system agent access risk; required with `--non-interactive`.                         |
| `--mode <mode>`                | Onboarding mode: `local` or `remote`.                                                                 |
| `--flow <flow>`                | Onboard flow: `quickstart`, `advanced`, `manual`, or `import`.                                        |
| `--reset`                      | Reset config + credentials + sessions before onboarding (workspace only with `--reset-scope full`).   |
| `--reset-scope <scope>`        | Reset scope: `config`, `config+creds+sessions`, or `full`.                                            |
| `--import-from <provider>`     | Migration provider to run during onboarding.                                                          |
| `--import-source <path>`       | Source agent home for `--import-from`.                                                                |
| `--import-secrets`             | Import supported secrets during onboarding migration.                                                 |
| `--remote-url <url>`           | Remote Gateway WebSocket URL.                                                                         |
| `--remote-token <token>`       | Remote Gateway token (optional).                                                                      |
| `--remote-password <password>` | Remote Gateway password (optional).                                                                   |
| `--terminal-path <launcher>`   | Used by the desktop app to add its CLI to new terminals. Cannot be combined with other options.       |
| `--json`                       | Configured system: OpenClaw overview. Onboarding route: onboarding summary.                           |

### Remote Gateway

Pass either `--remote-token` or `--remote-password`, not both. Changing
`--remote-url` does not reuse the stored credential; supply a new one.

To store the remote token as a SecretRef, set `OPENCLAW_GATEWAY_TOKEN` and use
`--remote-token` with `--secret-input-mode ref`. `--gateway-token`,
`--gateway-token-ref-env`, and `--gateway-password` configure a local Gateway and
are not valid in remote mode.

### Local Gateway secret

Local onboarding generates a Gateway token by default. To use a password instead,
pass `--gateway-auth password` or `--gateway-password <value>`. Tailscale Funnel
requires password mode.

### Desktop terminal PATH integration

The desktop app runs `setup --terminal-path` for you, so its CLI works in new
terminals. If it reports a PATH failure, fix the named startup file or your user
PATH, then retry the local app setup.

### Baseline mode

`openclaw setup --baseline` creates the config, workspace, and session folders and
exits. It accepts `--workspace` and `--skip-bootstrap`, and rejects onboarding,
Gateway, auth, reset, and daemon options.

- It works with the local Gateway running or stopped. Stop the Gateway to create
  the first config, or to override a value that comes from an included config file.
  With the Gateway running, baseline setup creates the sessions folder and the
  running Gateway prepares the workspace on the first agent run.
- It does not write files into the workspace. The agent's first conversation
  creates `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `BOOTSTRAP.md`.
  Existing files are never replaced. `openclaw agent --local` does not create them.
- `--skip-bootstrap` prevents those starter files. It saves
  `agents.defaults.skipBootstrap: true`, which stays on for later runs. If that
  value or the workspace comes from an `$include`, edit the included file instead.
- If the existing config is invalid, run `openclaw doctor --fix`, then retry.

`--json` reports the selected agent's directory in `workspaceDir` and
`"starterFiles": "first-conversation"` or `"skipped"`. With multiple agents, a
system agent named `ops` that inherits a shared workspace root uses `<root>/ops`.

Afterwards, run `openclaw onboard` for the full guided setup,
`openclaw configure` for targeted changes, or `openclaw channels add` to add
channels.

## Guided setup

Guided onboarding looks for models on the Gateway host (macOS or Linux):
configured models, supported CLI logins, API-key environment variables, and
installed Ollama or LM Studio models. It never downloads a model. You choose a
connection, and setup tests it with one short model turn.

Model configuration is saved only after that test succeeds. If it fails, your
credential is kept: choose the saved sign-in to retry. Setup never switches to
another provider by itself.

Interactive setup also offers optional memory embedding setup. Skip it and
configure it later with `openclaw configure --section memory`. See
[Configure](/cli/configure#memory-section).

If Hermes state is found, onboarding can offer to migrate it. Import requires a
fresh setup. Otherwise use [Migrate](/cli/migrate), which has dry runs, backups,
and overwrite mode.

## In the OpenClaw chat

- `configure skills`, `configure web search`, and `configure gateway` start setup
  flows.
- `open search wizard` and `open gateway wizard` open terminal wizards that mask
  the credentials you enter.
- After changing Gateway settings, use `restart gateway` in chat or
  `openclaw gateway restart` in the terminal.
- `import memory` copies detected local memory into the default agent's workspace.
  Finish onboarding first.

See [`openclaw setup` operations](/cli/openclaw#operations-and-approval).

## Related

- [CLI reference](/cli)
- [Onboard](/cli/onboard)
- [Onboarding](/start/onboarding#cli-onboarding)
- [Getting started](/start/getting-started)
- [Install overview](/install)
