---
summary: "What OpenClaw writes to disk, which files hold credentials, and how logs and transcripts are handled"
read_when:
  - Deciding what to back up or encrypt on the Gateway host
  - Locking down state and config file permissions
  - Reviewing what session transcripts and logs can contain
title: "Secrets, storage, and logs"
sidebarTitle: "Secrets and storage"
---

## Deployment and host trust

- Use full-disk encryption on the Gateway host.
- On a shared host, run the Gateway as its own OS user.
- Everyone who can message an agent can use its tools and reach its files and credentials. Give a team agent its own Gateway, and keep agents with personal data private.
- A shared company agent is fine when everyone who uses it trusts each other and it does business work only. Run it on a dedicated machine, VM, or container with its own OS user, browser profile, and accounts. Do not sign it in to personal accounts or password managers.

## Secrets on disk

Assume that everything under `~/.openclaw/` (or `$OPENCLAW_STATE_DIR/`) is private.

| Path                                                     | Contents                                                                                                                 |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `openclaw.json`                                          | Config, which may include tokens and allowlists.                                                                         |
| `credentials/**`                                         | Channel credentials, such as WhatsApp.                                                                                   |
| `state/openclaw.sqlite`                                  | Shared model sign-ins, channel pairings, stored secrets, and MCP OAuth tokens.                                           |
| `agents/<agentId>/agent/openclaw-agent.sqlite`           | Per-agent model sign-ins, sessions, and transcripts.                                                                     |
| `agents/<agentId>/agent/codex-home/**`                   | Per-agent Codex account, config, and threads.                                                                            |
| `agents/<agentId>/sessions/**`                           | Older session files, and transcript archives in `sessions/cold/`.                                                        |
| `secrets.json` (optional)                                | Values for `file` SecretRefs.                                                                                            |
| `tmp/agent-cli/instances/*/openclaw[.cmd]`               | Runtime CLI launcher; can contain the Gateway token or password supplied through the environment while the Gateway runs. |
| `sandboxes/**`                                           | Sandbox workspaces, with copies of files used there.                                                                     |
| Installed plugin packages                                | Plugin code and its dependencies.                                                                                        |
| `agents/<agentId>/agent/auth-profiles.json`, `auth.json` | Old model credentials. `openclaw doctor --fix` imports them.                                                             |

The stable `tmp/agent-cli/openclaw[.cmd]` wrapper contains no credential. The Gateway removes its own secret-bearing instance launcher on clean shutdown. A crash or forced termination can leave that instance behind until the next Gateway state owner starts and retires stale launchers. Protect whole-state snapshots. Built-in `openclaw backup` normally excludes generated launcher files, but a workspace configured under state `tmp/` may be included.

These locations can hold secrets outside that directory:

| Path                                 | Contents                                                                                                                                                                     |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$CODEX_HOME/**` or `~/.codex/**`    | Your own Codex account and threads. Used with `plugins.entries.codex.config.appServer.homeScope: "user"`, and by default by [Codex supervision](/plugins/codex-supervision). |
| `<stateDir>.update-captures/**`      | Copies of config and databases saved before an update or repair, next to the state directory. Normal backups do not include them.                                            |
| `<database>.pre-startup-migration-*` | Database copies saved before a migration, next to the original. `openclaw backup create` includes them unless you add `--exclude-migration-backups`.                         |

To remove old recovery copies, use [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup).

### Credential storage map

| Credential            | Location                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| WhatsApp              | `~/.openclaw/credentials/whatsapp/<accountId>/creds.json`                                                             |
| Telegram bot token    | Config, environment, or `channels.telegram.tokenFile` (no symlinks)                                                   |
| Discord bot token     | Config, environment, or SecretRef                                                                                     |
| Slack tokens          | Config or environment (`channels.slack.*`)                                                                            |
| Channel pairings      | `~/.openclaw/state/openclaw.sqlite`; see [Pairing state](/channels/pairing#where-the-state-lives)                     |
| Shared model sign-ins | `~/.openclaw/state/openclaw.sqlite`, table `config_machine_state`, keys `authProfiles.store` and `authProfiles.state` |
| Agent model sign-ins  | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`, tables `auth_profile_store` and `auth_profile_state`      |
| MCP OAuth sessions    | `~/.openclaw/state/openclaw.sqlite`, table `mcp_oauth_stores`                                                         |

With [PostgreSQL](/gateway/postgresql), the state database contents are there instead.

Deleting one agent's sign-ins does not remove the shared ones. Full backups contain both; see [Secrets in full archives](/cli/backup#secrets-in-full-archives).

### OpenClaw ID identity keys

Protect these files in the state directory and in backups:

- `openclaw-id/gateway-v2.key` and `openclaw-id/gateway-v2.next.key`
- `openclaw-id/endpoint.key` and `endpoint.key.next`
- The keys under `node-openclaw-id/`

Anyone who can run commands as the Gateway's OS user can read them. If other people use your Gateway, [sandbox their tools](/gateway/sandboxing), keep the state directory out of sandbox mounts, and restrict host and elevated commands. The built-in file tools refuse these paths, but shell commands and plugins do not.

A stolen Gateway key lets someone take your remote access offline or impersonate your Gateway. If a key may have leaked, secure the host and **reset all remote access**. Restarting the Gateway or removing a member does not replace the key.

### File permissions

- `~/.openclaw`: `700`
- `~/.openclaw/openclaw.json`: `600`

`openclaw doctor` warns about loose permissions and offers to fix them. OpenClaw keeps the permissions of an existing state directory, including one you share with a group. Members of that group can replace files in it, so share it only with trusted administrators.

### Workspace `.env` files

OpenClaw loads `.env` files from agent workspaces. A cloned repository could contain one, so these settings are ignored there:

- Provider API keys, such as `GEMINI_API_KEY` and `BRAVE_API_KEY`
- Every name that starts with `OPENCLAW_`
- Channel and provider addresses, such as `MATRIX_HOMESERVER`, `MATTERMOST_URL`, and names that end in `_ENDPOINT`, `_BASE_URL`, `_API_HOST`, or `_HOMESERVER`
- Program search paths, such as `PATH`, `PNPM_HOME`, `NPM_CONFIG_PREFIX`, `PREFIX`, and `DESTDIR`
- `NODE_COMPILE_CACHE`, `TMPDIR`, `TMP`, `TEMP`, and Corepack settings such as `COREPACK_HOME`

Set these in the Gateway's environment, `~/.openclaw/.env`, the config `env` block, or through login-shell import.

### Logs and transcripts

Anyone who can read the state directory can read transcripts and logs.

- **Log files** are not redacted. They can contain tool summaries, errors, and URLs.
- **Transcripts** keep the original text, including pasted secrets, file contents, and command output.
- **`openclaw logs`, console output, support bundles, and OpenTelemetry exports** mask sensitive values. Add your own patterns with `logging.redactPatterns`.

To share diagnostics, use `openclaw status --all`, which redacts secrets, not raw logs.

To delete old transcripts, use [session maintenance](/reference/session-management-compaction/maintenance). Do not delete files in `sessions/cold/` yourself: they are the only copy of that history. If you copy the databases by hand, copy that directory too. See [Logging](/gateway/logging) for log settings.

<a id="secret-scanning" />

## Check for committed keys

In an OpenClaw source checkout, this script finds private keys in tracked files. If it finds one, remove and rotate it:

```bash
node scripts/detect-private-keys.mts
```
