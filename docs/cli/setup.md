---
summary: "CLI reference for `openclaw setup` (Ask OpenClaw with onboarding fallback)"
read_when:
  - You want to chat with OpenClaw for setup or repair
  - You're doing first-run setup with the onboarding wizard
  - You want to set the default workspace path
  - You need the baseline-only setup flag for scripts
title: "Setup CLI"
---

# `openclaw setup`

Interactive setup offers optional memory embedding provider/model setup with a
synthetic readiness check. Skip it without changing existing memory settings, or
configure it later with `openclaw configure --section memory`. This step does not
download local models or rebuild indexes. Baseline and non-interactive setup do
not prompt for embeddings. See [Configure](/cli/configure#memory-section).

`openclaw setup` is the terminal entry point for Ask OpenClaw. On a configured
system, bare `openclaw setup` opens an Ask OpenClaw TUI session on the default
agent. On a fresh system, it
falls through to guided onboarding. Use `-m`/`--message` for one request or
`--baseline` to initialize config/workspace folders without the wizard.
For offline help, use `openclaw setup --explain-error "<redacted error>"`.
It prints local guidance without running setup or calling a model. Add `--json`
for a single `reply` field; `--message` still requires working inference.

For models that permit local execution, `setup --message` can verify inference
without a running Gateway. Configurations with a required worker profile still
need a Gateway placement owner. When a built-in-runtime setup check cannot find
the configured model locally, it waits for that provider's account catalog before
testing inference. No manual `models list --refresh` is needed on a fresh catalog;
the check does not save discovered model rows or change the configured model.

Baseline setup (`--baseline`) works with the local Gateway running or stopped.
With the Gateway running, setup sends only its config change (for example
`agents.defaults.workspace` or `agents.defaults.skipBootstrap`) to the Gateway,
which saves the same config the offline command would; an unchanged config is
not written. The Gateway seeds missing workspace files on the agent's first run.
Creating the first config, or overriding a value inherited from an included
config file, still needs the Gateway stopped: stop it through its service
owner, wait for it to exit, then rerun the command.

`--terminal-path <launcher>` runs only Tauri desktop terminal integration and rejects
all other setup options. Otherwise, routing order is:

1. Any onboarding option (`--wizard`, `--baseline`, workspace, reset,
   non-interactive, flow, mode, Gateway, daemon, skip, import, remote, or auth
   options) runs onboarding exactly as `openclaw onboard` does.
2. `-m`/`--message` sends one request to an Ask OpenClaw session on the
   default agent and exits.
3. With no routing option, a configured interactive system opens an Ask
   OpenClaw TUI session. A
   fresh system runs onboarding. On a configured system, `--json` prints the
   system overview even without a TTY; an onboarding option keeps onboarding's
   JSON summary.

In guided mode, `--workspace <dir>` is the workspace proposed to OpenClaw;
it is persisted only after you approve that proposal. Baseline, classic, and
noninteractive setup persist the supplied workspace through their normal flow
on a fresh install. When an existing agent roster would be remapped, the
classic wizard requires explicit confirmation; noninteractive setup keeps the
current fleet workspace and prints a warning.

Guided inference detection runs on the Gateway host on macOS or Linux. The CLI
and macOS app call the same Gateway-owned detector, which checks configured
models, supported CLI logins, API-key environment variables, and already
installed Ollama or LM Studio models. Local models are never downloaded by this
discovery pass. Both CLI onboarding and the macOS app wait for you to choose a
connection before testing it. A failed or cancelled attempt never selects another
provider automatically. Setup saves the credential, then sends one tool-free
confirmation turn using the candidate settings in memory. It saves the provider
and model configuration only after that turn succeeds. A failed connection keeps
the credential and leaves the configuration unchanged. Choose the saved sign-in
to retry without signing in again. Custom endpoint settings stay available for
retry while the Gateway runs; after a restart, enter the endpoint settings again.

Initial Claude Code and Codex detection checks executable versions without
running auth-status commands or starting an app server. Readable Codex
credentials are reported as stored evidence; the active login remains
unverified during detection. Stored credentials do not
receive verified-subscription priority over environment API keys.
Codex execution or sign-in inspection errors are reported with a retry diagnostic;
only a missing executable or login is treated as absent.

In the Control UI, Models can also select models from installed native
agents through the shared model picker. **Use** saves that model and its runtime
without running the setup test; authentication and tools stay with the native
agent. Provider **Test & use** still requires a verified tool-free reply.
Gemini CLI and Antigravity are not offered as detected setup routes.

`setup` accepts the same onboarding flags as `openclaw onboard`, including
auth (`--auth-choice`, `--token`, provider key flags), Gateway
(`--gateway-port`, `--gateway-bind`, `--gateway-auth`, `--install-daemon`),
Tailscale (`--tailscale`), reset (`--reset`, `--reset-scope`), flow
(`--flow quickstart|advanced|manual|import`), and skip flags
(`--skip-channels`, `--skip-skills`, `--skip-bootstrap`, `--skip-search`,
`--skip-health`, `--skip-ui`, `--skip-hooks`). Pass `--tui` to use the same
terminal hatch as `openclaw onboard --tui`. See [Onboard](/cli/onboard) and
[CLI automation](/start/wizard-cli-automation) for the full flag reference and
non-interactive examples. `openclaw onboard --modern` remains a compatibility
entry for the same inference-gated OpenClaw assistant.

Local onboarding generates a Gateway secret in token mode by default, without
asking you to choose token or password. Existing password-mode configs are
preserved. Use `--gateway-auth password` or `--gateway-password <value>` to
choose a password explicitly; Tailscale Funnel still requires password mode.

Use `setup --team` for the same small-team onboarding as `onboard --team`.
`--agent-name <name>` names the first agent or, with `--team`, the coordinator.

<Note>
`openclaw setup` is for mutable config installs. In Nix mode (`OPENCLAW_NIX_MODE=1`) OpenClaw refuses setup writes because the config file is managed by Nix. Use the first-party [nix-openclaw Quick Start](https://github.com/openclaw/nix-openclaw#quick-start) or the equivalent source config for another Nix package.
</Note>

## Options

| Flag                           | Description                                                                                          |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `-m, --message <text>`         | Run one OpenClaw request.                                                                            |
| `--yes`                        | Approve persistent config writes for one `--message` request.                                        |
| `--workspace <dir>`            | Workspace proposal; existing fleets require classic confirmation and are preserved noninteractively. |
| `--baseline`                   | Create baseline config/workspace/session folders without onboarding.                                 |
| `--wizard`                     | Force interactive onboarding.                                                                        |
| `--classic`                    | Run the classic multi-step onboarding wizard; not valid with `--non-interactive`.                    |
| `--agent-name <name>`          | Name for the first agent or team coordinator.                                                        |
| `--tui`                        | Use the terminal hatch instead of the browser handoff.                                               |
| `--non-interactive`            | Run onboarding without prompts.                                                                      |
| `--accept-risk`                | Acknowledge full-system agent access risk; required with `--non-interactive`.                        |
| `--mode <mode>`                | Onboarding mode: `local` or `remote`.                                                                |
| `--flow <flow>`                | Onboard flow: `quickstart`, `advanced`, `manual`, or `import`.                                       |
| `--reset`                      | Reset config + credentials + sessions before onboarding (workspace only with `--reset-scope full`).  |
| `--reset-scope <scope>`        | Reset scope: `config`, `config+creds+sessions`, or `full`.                                           |
| `--import-from <provider>`     | Migration provider to run during onboarding.                                                         |
| `--import-source <path>`       | Source agent home for `--import-from`.                                                               |
| `--import-secrets`             | Import supported secrets during onboarding migration.                                                |
| `--remote-url <url>`           | Remote Gateway WebSocket URL.                                                                        |
| `--remote-token <token>`       | Remote Gateway token (optional).                                                                     |
| `--remote-password <password>` | Remote Gateway password (optional).                                                                  |
| `--json`                       | Configured system: OpenClaw overview. Onboarding route: onboarding summary.                          |

`--classic` and `--non-interactive` are mutually exclusive: classic opens the
prompted wizard, while noninteractive setup uses the automation path.
In interactive onboarding, `--remote-url`, `--remote-token`, and
`--remote-password` prefill the remote Gateway step and take precedence over
stored remote values for that run. Pass either a token or a password, not both.
Changing the URL does not reuse stored credentials unless you also provide a new
token or password. The interactive step asks for one **Gateway secret** and
stores it as `gateway.remote.token`; either field is accepted by the Gateway.
The credential remains masked and uses the wizard's selected
plaintext or SecretRef storage mode. `--gateway-token`, `--gateway-token-ref-env`,
and `--gateway-password` configure a local Gateway and are not valid in remote
mode. For remote token SecretRefs, set `OPENCLAW_GATEWAY_TOKEN` and use
`--remote-token` with `--secret-input-mode ref`.

### Desktop terminal PATH integration

The Tauri desktop app automatically runs `setup --terminal-path <launcher>` after
qualifying its app-managed local CLI, before baseline or Gateway service setup.
This path-only operation exposes that existing launcher in new terminals; it
does not create config, workspace, sessions, credentials, or a Gateway service,
and it does not select a remote connection. It rejects other setup options.

On POSIX systems it appends guarded shell startup integration, including custom
zsh and fish config locations. On Windows it appends to the current user PATH,
preserving existing entries, registry string type, and expandable references.
An existing selected CLI or offline configured profile keeps its terminal
default. A partial PATH failure is reported without removing the installed CLI;
repair the named startup file or user PATH and retry the local app setup.

### Baseline mode

Workspace and session-directory completion reports escape terminal control characters.
The actual directory names and paths returned with `--json` retain their original values.

`openclaw setup --baseline` preserves the older baseline-only behavior: it
creates the config, workspace, and session directories, then exits without
running onboarding. It accepts `--workspace`, `--skip-bootstrap`, and harmless output controls, but
rejects explicit onboarding, Gateway, auth, reset, or daemon options instead of
silently ignoring them. If an existing config is invalid, baseline setup preserves
it and asks you to run `openclaw doctor --fix` to apply supported repairs before retrying.

Baseline setup writes no files into the workspace and does not run `git init`. The
starter files (`AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`) are
created by the agent's first conversation, through the Gateway or chat, which also runs
the first-run bootstrap. Existing workspace files are never replaced. `--json` output
reports this as `"starterFiles": "first-conversation"`, or `"skipped"` when
`agents.defaults.skipBootstrap` is in effect. A one-shot
`openclaw agent --local` run does not create them either.

Use `openclaw setup --baseline --skip-bootstrap` to keep the first conversation from
generating workspace bootstrap files. This persists `agents.defaults.skipBootstrap: true`
as a local config override, preserves existing workspace files and included config files,
and remains enabled on later baseline runs that omit the flag.
If the `skipBootstrap` value itself comes from an `$include`, edit that included
file directly instead of replacing its pointer through baseline setup.
When also changing `--workspace`, update an included per-agent workspace or an
exact workspace-file include first; baseline setup rejects that combined change
before writing either config or workspace files.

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

## Notes

- Inside the interactive OpenClaw chat, `configure skills`, `configure web search`, and `configure gateway` run hosted setup flows. `open search wizard` and `open gateway wizard` hand credential entry to masked terminal wizards. Gateway setup is local-only and config-only; restart afterward with `restart gateway` in chat or `openclaw gateway restart` in the terminal. See [`openclaw setup` operations](/cli/openclaw#operations-and-approval).
- `import memory` copies detected local memory into the existing default agent workspace without importing config, credentials, or skills. Finish onboarding first; the chat reports partial and failed copies instead of assuming success.
- After baseline setup, run `openclaw onboard` for the full guided journey, `openclaw configure` for targeted changes, or `openclaw channels add` to add channel accounts.
- If Hermes state is detected, interactive onboarding can offer migration automatically. Import onboarding requires a fresh setup; use [Migrate](/cli/migrate) for dry-run plans, backups, and overwrite mode outside onboarding.

## Related

- [CLI reference](/cli)
- [Onboard](/cli/onboard)
- [Onboarding](/start/onboarding#cli-onboarding)
- [Getting started](/start/getting-started)
- [Install overview](/install)
