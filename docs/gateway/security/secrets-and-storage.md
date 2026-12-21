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

- Full-disk encryption on the gateway host; prefer a dedicated OS user account for the Gateway if the host is shared.
- Published package dependencies: `pnpm-lock.yaml` is the reviewed source dependency graph. Plugin packages bundle runtime dependencies by default; native-heavy plugins resolve them at install time from exact-pinned direct dependencies, and the root `openclaw` package also resolves dependencies at install time. Root and plugin tarballs ship neither `npm-shrinkwrap.json` nor `package-lock.json`. See [Dependency locking](/gateway/security/dependency-locking).
- Secure file operations: OpenClaw uses `@openclaw/fs-safe` for root-bounded file access, atomic writes, archive extraction, temp workspaces, and secret-file helpers. Native mode defaults **off** on macOS/Linux and **auto** on Windows, where secure credential reads require the matching native helper. Explicit mode settings remain supported; disabling or omitting the Windows helper makes those reads unavailable. Details: [Secure file operations](/gateway/security/secure-file-operations).
- Shared Slack workspace risk: if everyone in Slack can message the bot, the core risk is delegated tool authority - any allowed sender can induce tool calls (`exec`, browser, network/file tools) within the agent's policy, prompt/content injection from one sender can affect shared state/devices/outputs, and if the shared agent has sensitive credentials/files, any allowed sender can potentially drive exfiltration via tool usage. Use separate agents/gateways with minimal tools for team workflows; keep personal-data agents private.
- Company-shared agent (acceptable pattern): fine when everyone using the agent is in the same trust boundary (for example one company team) and the agent is strictly business-scoped. Run it on a dedicated machine/VM/container, use a dedicated OS user + dedicated browser/profile/accounts, and do not sign that runtime into personal Apple/Google accounts or personal password-manager/browser profiles. Mixing personal and company identities on the same runtime collapses the separation and increases personal-data exposure risk.

## Secrets on disk

Assume anything under `~/.openclaw/` (or `$OPENCLAW_STATE_DIR/`) may contain secrets or private data. The table also lists related locations outside that directory:

| Path                                           | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw.json`                                | Config may include tokens (gateway, remote gateway), provider settings, and allowlists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `credentials/**`                               | Channel credentials (for example WhatsApp creds), legacy pairing migration sources, and legacy OAuth imports.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `state/openclaw.sqlite`                        | Shared runtime state, including shared model auth profiles, channel pairing requests and approved senders, native MCP OAuth access/refresh tokens, dynamic client registration secrets, and discovery state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `agents/<agentId>/agent/openclaw-agent.sqlite` | Per-agent runtime state, including model auth profiles.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `agents/<agentId>/agent/auth-profiles.json`    | Legacy model-auth migration source; doctor imports supported records into the per-agent SQLite database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `agents/<agentId>/agent/codex-home/**`         | Per-agent Codex app-server account, config, skills, plugins, native thread state, diagnostics (default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `$CODEX_HOME/**` or `~/.codex/**`              | Native Codex runtime state. The ordinary harness accesses it only with explicit `plugins.entries.codex.config.appServer.homeScope: "user"`. The separate supervision connection accesses it when its resolved home scope is `"user"`, which is the default for stdio or Unix when unset. Contains the native Codex account, config, plugins, and thread store. Supervision lists source metadata and keeps a continued Chat's primary native branch and later turns on that connection; branching copies bounded persisted user and assistant history into an authenticated, model-locked OpenClaw Chat. Enable only for an owner-controlled Gateway. See [Codex harness](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli) and [Codex supervision](/plugins/codex-supervision). |
| `secrets.json` (optional)                      | File-backed secret payload used by `file` SecretRef providers (`secrets.providers`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `agents/<agentId>/agent/auth.json`             | Legacy compatibility file; static `api_key` entries are scrubbed when discovered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `agents/<agentId>/agent/openclaw-agent.sqlite` | Per-agent runtime state, including session rows and transcripts that can contain private messages and tool output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `agents/<agentId>/sessions/**`                 | Legacy session migration sources and archives that can contain private messages and tool output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| bundled plugin packages                        | Installed plugins (plus their `node_modules/`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sandboxes/**`                                 | Tool sandbox workspaces; can accumulate copies of files read/written inside the sandbox.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `<stateDir>.update-captures/**`                | Update recovery captures, beside the resolved state directory rather than inside it (by default `~/.openclaw.update-captures/`; after a state-directory move, older captures stay beside the old location). Updates and standalone `openclaw doctor --fix` can save copies of the original config files, database snapshots, and plugin migration resources here. Existing captures are never overwritten, may be kept until they are retired, and may contain the same secrets as their sources. OpenClaw's ordinary backups and support exports exclude this directory. Retention: [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup). Keep the newest sealed standalone Doctor capture for recovery; `update cleanup` always retains it.                                                     |
| `<database>.pre-startup-migration-*`           | Doctor's pre-migration database originals (SQLite files, or a directory for PostgreSQL), written beside the database they copy (the shared state database or an agent database). A `.scoped.bak` holds selected tables rather than the whole database. Completed originals may be kept until they are retired and may contain secrets from the database they copy. By default, `openclaw backup create` archives include originals that sit inside the backed-up directories, and `--exclude-migration-backups` omits them; see [What gets backed up](/cli/backup#what-gets-backed-up). Retention: [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup).                                                                                                                                          |

### Credential storage map

Also useful for backup decisions:

- WhatsApp: `~/.openclaw/credentials/whatsapp/<accountId>/creds.json`
- Telegram bot token: config/env or `channels.telegram.tokenFile` (regular file only; symlinks rejected)
- Discord bot token: config/env or SecretRef (env/file/exec/store providers)
- Slack tokens: config/env (`channels.slack.*`)
- Pairing allowlists: shared database (by default, `~/.openclaw/state/openclaw.sqlite`), scoped by channel and account; see [Pairing state](/channels/pairing#where-the-state-lives) and [PostgreSQL operator guide](/gateway/postgresql)
- Shared model auth profiles: `~/.openclaw/state/openclaw.sqlite`, in `config_machine_state` rows keyed by `authProfiles.store` (credentials) and `authProfiles.state` (related auth state). The key column is `state_key`.
- Agent-local model auth profiles: `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` (`auth_profile_store`, with related auth state in `auth_profile_state`)
- MCP OAuth sessions: `~/.openclaw/state/openclaw.sqlite` (`mcp_oauth_stores`)
- Legacy OAuth import: `~/.openclaw/credentials/oauth.json`
- Update and migration recovery copies, such as `<stateDir>.update-captures/` and `<database>.pre-startup-migration-*` (see the table above)

Removing only agent-local auth tables or legacy `auth-profiles.json` files does not remove shared model sign-ins. Full archives preserve both stores; see [Secrets in full archives](/cli/backup#secrets-in-full-archives). Older installations can still keep shared profiles in the main agent database until Doctor relocates them; see [Agent copy portability](/auth-credential-semantics#agent-copy-portability).

Hardening: keep permissions tight (`700` on dirs, `600` on files); use full-disk encryption on the gateway host; prefer a dedicated OS user account if the host is shared.

### OpenClaw ID identity keys

On a claw with members, [sandbox their tools](/gateway/sandboxing), keep the
state directory out of sandbox mounts, and restrict host and elevated execution.
Anyone who can run commands as the Gateway's OS user can read its keys, including
members who can ask an unsandboxed agent to run those commands. File permissions
alone do not separate processes running as the same user.

Protect these files under the state directory, including copies in backups:

- `openclaw-id/gateway-v2.key` and the staged `openclaw-id/gateway-v2.next.key`
- `openclaw-id/endpoint.key` and its staged `endpoint.key.next`
- The node endpoint and signing keys under `node-openclaw-id/`

OpenClaw's built-in agent file tools refuse these key paths. This guard does not
block shell commands, plugins, or other programs with access to the files.

A stolen v2 Gateway signing key can take remote access offline by publishing a
forged newer state. While the real Gateway does not hold the registration, the
key holder can impersonate the claw. The key alone cannot read data, change
roles or membership, or approve devices on the real claw. If the key may have
leaked, secure the host and **reset all remote access**. Restarting the Gateway
or removing a member does not replace the signing key.

### File permissions

- `~/.openclaw/openclaw.json`: `600` (user read/write only)
- `~/.openclaw`: `700` (user only)

`openclaw doctor` can warn and offer to tighten these.

Normal config writes, recovery, and secret-file updates preserve the permissions
of an existing state root, including an operator-configured group-shared root.
New state roots and private subdirectories remain `700`; config, backups, and
secret files remain `600`. This does not make a group-writable state root a
security boundary against that group: members can replace directory entries
even when they cannot read the original files. Share the state root only with
trusted administrators. For sidecars that should access only workspace files,
configure a workspace outside the private state root instead.

### Workspace `.env` files

OpenClaw loads workspace-local `.env` files for agents and tools, but never lets them silently override gateway runtime controls:

- Provider credential environment variables are blocked from untrusted workspace `.env` files - for example `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `PERPLEXITY_API_KEY`, `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`, and provider auth keys declared by installed trusted plugins. Put provider credentials in the Gateway process environment, `~/.openclaw/.env` (`$OPENCLAW_STATE_DIR/.env`), the config `env` block, or an optional login-shell import instead.
- Any key starting with `OPENCLAW_` is blocked from untrusted workspace `.env` files, reserving the whole runtime namespace so a future `OPENCLAW_*` control is blocked by default rather than silently inheritable from checked-in or attacker-supplied `.env` content.
- Channel and provider endpoint-routing settings are also blocked from workspace `.env` overrides (for example `MATRIX_HOMESERVER`, `MATTERMOST_URL`, `IRC_HOST`, `SYNOLOGY_CHAT_INCOMING_URL`, `AZURE_SPEECH_ENDPOINT`, `AZURE_OPENAI_RESOURCE_NAME`, `GOOGLE_CLOUD_LOCATION`, and other keys ending in `_ENDPOINT`), so a cloned workspace cannot redirect bundled connector traffic through local endpoint config. These must come from the gateway process environment, global runtime dotenv, explicit config, or `env.shellEnv`.
- Executable search-path roots are blocked from workspace `.env` files (for example `PATH`, `PNPM_HOME`, `NPM_CONFIG_PREFIX`, `MISE_DATA_DIR`, and `XDG_BIN_HOME`). npm's unprefixed `PREFIX` and `DESTDIR` variables are also blocked because they can select its global npm configuration. For package-manager roots supplied by the trusted environment, the CLI PATH bootstrap rejects relative or workspace-contained candidates before adding them to child-process `PATH`. Inherited `PATH` entries remain operator-controlled, including relative and workspace-local entries.
- OpenClaw ignores the Node.js compile cache path (`NODE_COMPILE_CACHE`) and temporary directory settings (`TMPDIR`, `TMP`, `TEMP`) in workspace `.env` files.
- Corepack settings such as `COREPACK_HOME` are blocked from workspace `.env` files. Global package-manager probes run from your home directory and ignore Corepack project settings. Trusted process and global configuration can still select your package-manager cache and registry.
- Trusted process/OS environment variables, global runtime dotenv, config `env`, and enabled login-shell import still apply - this only constrains workspace `.env` file loading.

Workspace `.env` files frequently live next to agent code, get committed by accident, or get written by tools; blocking provider credentials prevents a cloned workspace from substituting attacker-controlled provider accounts.

### Logs and transcripts

With the default SQLite engine, OpenClaw stores session transcripts in the [per-agent SQLite database](/reference/database-schemas#database-layout) for session continuity and optional memory indexing - any process/user with filesystem access can read them. Treat disk access as the trust boundary and lock down `~/.openclaw` permissions; run agents under separate OS users or hosts for stronger isolation.

Cold transcript archives in the agent's `sessions/cold/` directory are authoritative history. Preserve them alongside raw database copies; supported backups embed them. See [Cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage).

Gateway logs may include tool summaries, errors, and URLs; session transcripts can include pasted secrets, file contents, command output, and links.

- File logs store raw records with owner-only (`0600`) permissions. Log tails (`logs.tail`), console output, diagnostics/support bundles, and remote/OTel export mask sensitive values independently. Direct file reads are raw; protect them like the agent/state databases. Session transcripts, tool arguments, tool results, and `.env` reads preserve their original text, including credentials.
- Add custom patterns for logs and diagnostics via `logging.redactPatterns` (tokens, hostnames, internal URLs); these patterns do not alter model context or transcripts.
- When sharing diagnostics, prefer `openclaw status --all` (pasteable, secrets redacted) over raw logs.
- Use [session maintenance](/reference/session-management-compaction/maintenance) for transcript retention; do not delete cold archive files independently of their database records. Prune old log files if you do not need long retention.

Details: [Logging](/gateway/logging)

## Secret scanning

CI runs the in-repo `scripts/detect-private-keys.mts` scanner over every tracked regular file except colocated `*.test.ts` fixtures and the iOS Fastfile; pull requests run the base branch's copy of the scanner and fail if the base branch lacks it. The local `detect-private-key` pre-commit hook runs the same scanner over the text files pre-commit hands it. If CI fails, remove or rotate the committed key material, then reproduce locally:

```bash
node scripts/detect-private-keys.mts
```
