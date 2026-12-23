---
summary: "CLI reference for `openclaw agents` (roles, teams, workspaces, routing, and identity)"
read_when:
  - You want multiple isolated agents (workspaces + routing + auth)
  - You want to create an agent from a role or set up a coordinated team
title: "Agents"
---

# `openclaw agents`

Manage isolated agents (workspaces + auth + routing). Running `openclaw agents` with no subcommand is equivalent to `openclaw agents list`.

Creation summaries strip terminal escape sequences and show embedded newlines,
tabs, and carriage returns as `\n`, `\t`, and `\r`. Workspace paths and other
values in saved configuration and `--json` output retain their original contents.

Agent ids that select an already-configured agent (`openclaw agents` subcommands and
`--agent` on `openclaw agent`, `skills`, `sessions cleanup` and
`secrets configure`) accept surrounding whitespace and ASCII case differences only. An id that would need
characters dropped, replaced, or truncated is rejected instead of targeting another
agent. `openclaw agents add` still maps a new display name to a fresh id.

## Reserved agent IDs

`openclaw` and `crestodian` are reserved system-agent IDs (case-insensitive). A display name such as `OpenClaw` is fine when the agent's ID is different.

A configured agent with a reserved ID conflicts with managed setup, and for the `openclaw` ID the setup helper is omitted. Full Access and tool allowlists do not resolve the conflict. To fix it, move the agent to a non-reserved ID while preserving its workspace, sessions, database, channel bindings, and credentials. There is no automatic rename: changing only the config key or deleting and recreating the agent does not keep history. Back up the affected state first.

The `openclaw` setup tool manages only the Gateway hosting the conversation. It does not select another Gateway by node or host. `/openclaw` rescue accepts supported commands, not free-form setup instructions, and cannot enable a missing tool from free-form text.

## Examples

```bash
openclaw agents list
openclaw agents list --bindings
openclaw agents add work --workspace ~/.openclaw/workspace-work
openclaw agents add work --workspace ~/.openclaw/workspace-work --bind telegram:*
openclaw agents add ops --workspace ~/.openclaw/workspace-ops --bind telegram:ops --non-interactive
openclaw agents add research --role researcher --non-interactive
openclaw agents team create --non-interactive
openclaw agents bindings
openclaw agents bind --agent work --bind telegram:ops
openclaw agents unbind --agent work --bind telegram:ops
openclaw agents set-identity --workspace ~/.openclaw/workspace --from-identity
openclaw agents set-identity --agent main --avatar avatars/openclaw.png
openclaw agents render-blobster design.json --out ~/.openclaw/workspace/avatars/blobster.svg
openclaw agents delete work
```

When the local Gateway creates the agent, a relative `--workspace` resolves from the Gateway’s working directory. For offline creation, it resolves from the directory where you run the command. Use an absolute path to select the same workspace in either case.

## Command surface

### `agents list`

Options: `--json`, `--bindings` (include full routing rules, not only per-agent counts/summaries).

- In a multi-agent roster, the default badge and JSON `isDefault` use `agents.defaults.systemAgent.agentId`. Without it, every entry reports `isDefault: false`; set one with `openclaw config set agents.defaults.systemAgent.agentId <id>` or the Control UI's **Set default** action.
- Provider rows show local account status, with account display names beside account IDs. A wildcard includes each known account once. Stored bindings with an omitted or blank account id refer to the literal `default` account. Use `--json --bindings` to include provider rows in JSON.
- An agent whose database belongs to another agent appears as **degraded**, with the reason and repair guidance; healthy agents keep serving. Follow [Doctor's database recovery guidance](/gateway/doctor/state-and-sessions), then restart the Gateway.
- Identity fields saved in config take precedence. Unset fields, unsupported avatar values, and unreadable local images fall back to `IDENTITY.md` in the agent's workspace.

### `agents add [name]`

Options: `--role <role>`, `--workspace <dir>`, `--model <id>`, `--agent-dir <dir>`, `--bind <channel[:accountId]>` (repeatable), `--non-interactive`, `--json`.

Basic non-interactive creation uses the local Gateway while it is running and never retries the write locally. Check `agents list` before retrying an uncertain result. Interactive setup, `--role`, `--agent-dir`, and `--bind` require the local Gateway to be stopped: stop it through its service manager, wait for it to exit, and rerun the command.

- `--workspace`, `--model`, `--agent-dir`, `--bind`, and `--non-interactive` select the non-interactive path, which requires an agent name and, unless `--role` is supplied, `--workspace`.
- `--json` alone keeps the guided wizard interactive: prompts go to stderr and stdout gets one JSON summary. Non-interactive `--json` reports normalized agent IDs without extra stdout messages.
- If a requested binding belongs to another agent, non-interactive creation keeps the new agent and any non-conflicting bindings but exits `1`. Resolve the named conflicts with `agents bind` and `agents unbind`.
- `main` is an ordinary agent id. Recreating it after another agent owns the installation can require `openclaw doctor --fix` first.
- Interactive mode offers optional auth copying from a source agent (default: **Skip copying auth profiles**), with confirmation. Only portable static credentials (`api_key` and static `token` profiles) are copied unless a credential sets `copyToAgents: false`; OAuth refresh-token profiles are copied only when a provider sets `copyToAgents: true`. Shared OAuth stays available without copying; sign in separately for an agent-local OAuth profile.
- An id whose deletion has finished can be recreated. An id whose deletion cleanup is still pending is refused until cleanup finishes.
- Retained and held agent databases stay out of Gateway startup, runtime discovery, and update migrations; requests to a held agent return restoration guidance while healthy agents stay available.
- `agents add` can restore a retained or held agent database: it verifies ownership and backs up and migrates an older SQLite schema (stop the Gateway first). A failed restoration leaves the database held; run `openclaw doctor --fix` for guidance.
- With PostgreSQL agent storage, a retained local anchor must match an initialized server namespace, or creation refuses before changing anything. Restore a matching backup, or follow the [manual discard procedure](/gateway/postgresql#recover-a-retained-agent-store) if the history is intentionally gone. A failed first creation can be retried normally; an incomplete anchor left by an older version needs the same recovery.

#### Role templates

`--role` works in interactive and non-interactive creation, including `--json`.
Bundled roles are [Template sources](/cli/templates): each role directory contains a
`CLAW.md` manifest with identity and `SOUL.md` content, plus its operating
program in `workspace/AGENTS.md`. Available roles:

| Role          | Title          | Purpose                                                              |
| ------------- | -------------- | -------------------------------------------------------------------- |
| `coordinator` | Chief of staff | Coordinate specialists as your single point of contact.              |
| `researcher`  | Researcher     | Gather evidence and return a cited research brief.                   |
| `writer`      | Writer         | Turn a brief and source material into a usable draft.                |
| `reviewer`    | Reviewer       | Check artifacts against requirements and return actionable findings. |

A role seeds `AGENTS.md`, `SOUL.md`, and a complete `IDENTITY.md`; `USER.md` uses the standard template. Existing workspace files are kept. The role's name, emoji, theme, and delegation settings are saved in agent config, no `BOOTSTRAP.md` is created, and skills are unchanged. A standalone chief of staff targets the standard specialist ids; use `agents team create` to create and wire all four.

- An explicit display name (for example “QA Writer” with id `qa-writer` through Ask OpenClaw) replaces the role's default name and keeps its emoji, theme, and instructions.
- Unknown roles are rejected with the available role names.
- A workspace with an unfinished bootstrap cannot adopt a role; files and config stay unchanged. Complete its bootstrap or choose a new workspace.

With Templates enabled, the equivalent is `openclaw templates add docs/reference/templates/roles/<role>` from a source checkout; see [Template preview and consent](/cli/templates#inspect-and-preview).

### `agents team create`

Team creation requires the local Gateway to be stopped.

Options: `--preset <name>` (default and only bundled preset: `team`),
`--coordinator <id>` (default: `coordinator`), `--prefix <p>`,
`--workspace-root <dir>`, `--non-interactive`, `--json`.

Creates a chief of staff (`coordinator`) plus `researcher`, `writer`, and `reviewer` from the role
templates. Each workspace lives at `<workspace-root>/<agentId>` (default root: the installation's default workspace directory). `--prefix editorial` produces `editorial-coordinator`, `editorial-researcher`, `editorial-writer`, and `editorial-reviewer`, and also prefixes a custom `--coordinator` id. If any resulting id exists, the command reports the conflicts and adds no agents. Existing agents, including an implicit `main`, stay in place.

```bash
openclaw agents team create --prefix editorial --workspace-root ~/agents --non-interactive --json
openclaw agent --agent editorial-coordinator --message "Research this topic and draft a brief."
```

The coordinator's `subagents.allowAgents` names the three specialists and `delegationMode` is `"prefer"`. Specialists get `subagents.allowAgents: []` and instructions to return results without further delegation. Global delegation defaults and tool policy are unchanged. See [Team preset](/concepts/multi-agent#team-preset).

If `agents.defaults.systemAgent.agentId` is unset, team creation sets it to the coordinator; an existing value is kept and reported. Channel bindings take precedence over this default. With `--json`, the summary includes `coordinatorId`, the created `agents` and
their paths, `ambientOwnerId`, and a `note` when another ambient owner is retained.

### `agents bindings`

Options: `--agent <id>`, `--json`.

### `agents bind`

Options: `--agent <id>` (defaults to the current default agent), `--bind <channel[:accountId]>` (repeatable), `--json`.

### `agents unbind`

Options: `--agent <id>` (defaults to the current default agent), `--bind <channel[:accountId]>` (repeatable), `--all`, `--json`. Accepts either `--all` or one or more `--bind` values, not both.

### `agents set-identity`

Options: `--agent <id>`, `--workspace <dir>`, `--identity-file <path>`, `--from-identity`, `--name <name>`, `--theme <theme>`, `--emoji <emoji>`, `--avatar <value>`, `--json`. See [Set identity](#set-identity) below.

### `agents render-blobster <design>`

Options: `--out <path>` (required, `.svg` or `.png`), `--json`.

Validates a versioned Blobster design JSON file (or `-` for standard input) against OpenClaw's bounded SVG shape allowlist and writes a deterministic 256×256 `.svg` or transparent `.png` without network access or Gateway configuration. Use `--json` to return `{ id, name, description, out, format, bytes }`. In chat, the bundled `create-blobster` skill uses this command to preview and apply custom Blobster avatars for agents and [Templates](/cli/templates).

### `agents delete <id>`

Options: `--force`, `--json`.

- Pass the `id` from `openclaw agents list --json`. Deletion ignores case and surrounding whitespace. It rejects input that would require dropping, replacing, or truncating characters, even with `--force`.
- The only configured agent cannot be deleted.
- Without `--force`, interactive confirmation is required (fails in a non-TTY session; re-run with `--force`).
- Workspace, agent state, and session transcript directories move to Trash, not hard-deleted. If any paths still exist, the confirmation lists them first.
- An agent that is no longer in config but still has a registered database (for example, after its directory was deleted by hand) can be deleted the same way. This removes the registration and stops Doctor's `Skipped missing registered agent database` warning. An id with no config entry, deletion record, or registration is reported as not found.
- When the Gateway is reachable, deletion runs through the Gateway and the CLI waits for its result. If the configured local Gateway cannot be reached, the CLI deletes locally and removes the agent's scheduled jobs; if local Gateway credentials are unavailable, it deletes locally but warns that cron cleanup was skipped. A remote Gateway or an `OPENCLAW_GATEWAY_URL` override (including loopback SSH tunnels) never falls back locally: restore the connection or run the command on the Gateway host.
- Gateway deletion stops new sessions, turns, and automations for the agent, cancels its active turns, background commands, and terminals, and waits for them to finish. Other agents keep working. If a run does not stop within 15 seconds, deletion reports its session ID and keeps the agent; wait for that run to end, then retry. Active MCP views also keep deletion pending; close them and retry. Interrupted deletions resume after a Gateway restart.
- An id with pending deletion cleanup refuses new session writes and workspace, agent-directory, or session-store relocation until cleanup finishes.
- If Trash is unavailable or session-store cleanup fails, the agent is removed from config but its files and pending cleanup are kept. Gateway deletion returns `UNAVAILABLE` with `removed` and `failed` details (and `purgeFailed: true` for session-store failures); offline `--json` reports the same outcomes. Resolve the reported error, then retry the same command.
- Gateway `agents.delete` with `deleteFiles: false` keeps the database, workspace, and transcript directories but still retires session entries. Deleting or deleted agents appear under `agentDeletions` in detailed readiness responses and do not fail readiness.
- On installations that have not migrated shared auth yet, the legacy owner cannot be deleted. Run `openclaw doctor --fix` first.
- An agent that owns a session database still used by another configured agent cannot be deleted, even when retaining files. Keep that owner configured; moving shared history to another owner is not currently supported.
- Deletion removes only bindings that target the deleted agent, not the channel accounts they routed. Surviving account-wide or channel-wide bindings keep routing; a surviving peer binding covers only that peer. If one agent remains, routing falls back to it. Otherwise unbound traffic is left undispatched unless `agents.defaults.systemAgent.agentId`, a legacy owner, or a caller-supplied owner catches it. Channels that retry inbound messages (Telegram, for example) may deliver a queued message after rebinding; see [routing retry limits](/concepts/multi-agent#routing-rules).
- To retire the agent's bot too, remove its channel account first, naming a surviving agent: `openclaw channels remove --agent <surviving-agent-id> --channel <channel> --account <id> --delete`. Without `--agent`, a multi-agent config with no fallback owner fails with `AgentSelectionRequiredError`. Skip this if another agent still uses that account.
- A workspace shared with another agent (same path, parent, or child) is kept, and `--json` reports `workspaceRetained`, `workspaceRetainedReason`, and `workspaceSharedWith`. Directories holding another agent's registered database are also kept. Symlinks resolve by their real target, so a dangling link cannot select an unrelated directory.

## Routing bindings

Use routing bindings to pin inbound channel traffic to a specific agent.

If you also want different visible skills per agent, configure `agents.defaults.skills` and `agents.entries.*.skills` in `openclaw.json`. See [Skills config](/tools/skills-config) and [Configuration reference](/gateway/config-agents/workspace-and-bootstrap#agents-defaults-skills).

List bindings:

```bash
openclaw agents bindings
openclaw agents bindings --agent work
openclaw agents bindings --json
```

Add bindings:

```bash
openclaw agents bind --agent work --bind telegram:ops --bind discord:guild-a
```

You can also add bindings when creating an agent:

```bash
openclaw agents add work --workspace ~/.openclaw/workspace-work --bind telegram:* --bind discord:*
```

If you omit `accountId` (`--bind <channel>`), OpenClaw resolves it from plugin setup hooks, forced account binding, or the channel's configured account count.

If you omit `--agent` for `bind` or `unbind`, OpenClaw targets the current default agent.

### `--bind` format

| Format                       | Meaning                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `--bind <channel>:*`         | Match all accounts on the channel.                                                                 |
| `--bind <channel>:<account>` | Match one account.                                                                                 |
| `--bind <channel>`           | Match the default account only, unless the CLI can safely resolve a plugin-specific account scope. |

### Binding scope behavior

- A stored binding without `accountId` matches the literal `default` account key only.
- `accountId: "*"` is the channel-wide fallback (all accounts) and is less specific than an explicit account binding.
- Binding conflicts, duplicate detection, and removal compare normalized account IDs, just like message routing; account ID casing does not create a separate route.
- If the same agent already has a matching channel binding without `accountId`, and you later bind with an explicit or resolved `accountId`, OpenClaw upgrades that existing binding in place instead of adding a duplicate.

Examples:

```bash
# match all accounts on the channel
openclaw agents bind --agent work --bind telegram:*

# match a specific account
openclaw agents bind --agent work --bind telegram:ops

# initial channel-only binding
openclaw agents bind --agent work --bind telegram

# later upgrade to account-scoped binding
openclaw agents bind --agent work --bind telegram:alerts
```

After the upgrade, routing for that binding is scoped to `telegram:alerts`. If you also want default-account routing, add it explicitly (for example `--bind telegram:default`).

Remove bindings:

```bash
openclaw agents unbind --agent work --bind telegram:ops
openclaw agents unbind --agent work --all
```

## Identity files

Each agent workspace can include an `IDENTITY.md` at the workspace root:

- Example path: `~/.openclaw/workspace/IDENTITY.md`
- `set-identity --from-identity` reads from the workspace root (or an explicit `--identity-file`).
- Identity files must be valid UTF-8. Invalid encoding fails the import without changing the saved identity.

Avatar paths resolve relative to the workspace root and cannot escape it, even through a symlink.

## Set identity

`set-identity` writes fields into `agents.entries.*.identity`: `name`, `theme`, `emoji`, `avatar` (workspace-relative path, http(s) URL, or data URI).

- `--agent` or `--workspace` selects the target agent. If `--workspace` matches more than one agent, the command fails and asks you to pass `--agent`.
- `--workspace` and `--identity-file` only select the agent or identity file; they do not change `agents.entries.*.workspace`. Blank values are rejected; other paths keep leading and trailing whitespace, so quote them.
- In `--json`, `workspace` is the resolved identity directory (`null` when identity comes only from flags) and `storedWorkspace` is the agent's saved workspace.
- Relocate an existing agent with `openclaw config set agents.entries.<id>.workspace <dir>`, then follow the CLI restart hint and confirm with `openclaw agents list`.
- Local workspace-relative avatar image files are limited to 2 MB. HTTP(S) URLs and `data:` URIs are not checked against the local file-size limit.
- When no explicit identity fields are provided, the command reads identity data from `IDENTITY.md`.

Load from `IDENTITY.md`:

```bash
openclaw agents set-identity --workspace ~/.openclaw/workspace --from-identity
```

Override fields explicitly:

```bash
openclaw agents set-identity --agent main --name "OpenClaw" --emoji "🦞" --avatar avatars/openclaw.png
```

Relocate the stored workspace:

```bash
openclaw config set agents.entries.work.workspace ~/.openclaw/workspace-work
openclaw agents list
```

Config sample:

```json5
{
  agents: {
    entries: {
      main: {
        identity: {
          name: "OpenClaw",
          theme: "space lobster",
          emoji: "🦞",
          avatar: "avatars/openclaw.png",
        },
      },
    },
  },
}
```

## Related

- [CLI reference](/cli)
- [Multi-agent routing](/concepts/multi-agent)
- [Agent workspace](/concepts/agent-workspace)
- [Skills config](/tools/skills-config): skill visibility configuration.
