---
summary: "CLI reference for `openclaw agents` (roles, teams, workspaces, routing, and identity)"
read_when:
  - You want multiple isolated agents (workspaces + routing + auth)
  - You want to create an agent from a role or set up a coordinated team
title: "Agents"
---

# `openclaw agents`

Manage isolated agents. Each agent has its own workspace, credentials, and routing. `openclaw agents` without a subcommand lists them.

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

Existing agent IDs ignore case and surrounding spaces. Any other mismatch is an error.

## Reserved agent IDs

You cannot use `openclaw` or `crestodian` as an agent ID. `OpenClaw` is fine as a display name.

If your config already has an agent with a reserved ID, move it to another ID and keep its workspace, sessions, database, bindings, and credentials. There is no automatic rename. Changing only the config key, or deleting and recreating the agent, loses history. Back up first.

## `agents list`

| Flag         | Description                                             |
| ------------ | ------------------------------------------------------- |
| `--bindings` | Show full routing rules, not only counts.               |
| `--json`     | Output JSON. Add `--bindings` to include provider rows. |

- The default badge and `isDefault` come from `agents.defaults.systemAgent.agentId`. Set it with `openclaw config set agents.defaults.systemAgent.agentId <id>` or **Set default** in the Control UI.
- A **degraded** agent uses a database that belongs to another agent. Follow [Doctor's database recovery guidance](/gateway/doctor/state-and-sessions), then restart the Gateway. Other agents keep working.
- Identity comes from config first, then from `IDENTITY.md` in the workspace.

## `agents add [name]`

| Flag                           | Description                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| `--workspace <dir>`            | Workspace directory. Required without prompts, unless you use `--role`. |
| `--access-preset <preset>`     | Choose `restricted` or `inherit-main` for a new agent.                  |
| `--role <role>`                | Start from a [role template](#role-templates).                          |
| `--model <id>`                 | Model for the agent.                                                    |
| `--agent-dir <dir>`            | Agent state directory.                                                  |
| `--bind <channel[:accountId]>` | [Route a channel](#routing-bindings) to the agent. Repeatable.          |
| `--non-interactive`            | Do not prompt. The name is required.                                    |
| `--json`                       | Print a JSON summary. Prompts go to stderr.                             |

`--workspace`, `--model`, `--agent-dir`, and `--bind` also turn prompts off.

When the local Gateway creates the agent, a relative `--workspace` resolves from the Gateway’s working directory. For offline creation, it resolves from the directory where you run the command. Use an absolute path to select the same workspace in either case.

**Working access** applies only to new agents, not updates, bootstrap, or retained database restores.

- **Default access** (omit `--access-preset`) follows the Gateway defaults.
- **Restricted: no OpenClaw command or file tools** (`--access-preset restricted`) disables OpenClaw command and file tools. New operator chats default to **Read only**. Native tools in Gemini CLI, in CLI backends added by plugins, and in Claude CLI running on a node can follow the [CLI backend's settings](/gateway/cli-backends) instead of this preset.
- **Same as Main: may include saved credentials** (`--access-preset inherit-main`) copies Main's saved tool, sandbox and new-chat permission settings once. It does not copy command approvals or later changes to Main. Unset fields stay unset. Check identities, mounts and credential references before copying: they are not remapped. The `agents.create` RPC requires a current direct admin for this choice.

Stop the local Gateway before interactive setup, or when you use `--role`, `--agent-dir`, or `--bind`. Basic non-interactive creation works while the Gateway runs. If the result is unclear, check `agents list` before you retry.

- If a binding already belongs to another agent, the new agent is kept without that binding and the command exits `1`. Fix it with `agents bind` and `agents unbind`.
- Interactive setup can copy credentials from another agent. It copies API keys and static tokens unless the credential sets `copyToAgents: false`. OAuth sign-ins are copied only when the provider sets `copyToAgents: true`. Shared OAuth works without copying.
- You can reuse the ID of a deleted agent after its cleanup finishes. If its database was kept, stop the Gateway first; `agents add` backs up and restores the database. If that fails, run `openclaw doctor --fix`.
- With PostgreSQL agent storage, a kept agent must match its server data. Otherwise restore a matching backup, or follow the [manual discard procedure](/gateway/postgresql#recover-a-retained-agent-store) if you no longer need the history.

### Role templates

| Role          | Title          | Purpose                                                              |
| ------------- | -------------- | -------------------------------------------------------------------- |
| `coordinator` | Chief of staff | Coordinate specialists as your single point of contact.              |
| `researcher`  | Researcher     | Gather evidence and return a cited research brief.                   |
| `writer`      | Writer         | Turn a brief and source material into a usable draft.                |
| `reviewer`    | Reviewer       | Check artifacts against requirements and return actionable findings. |

A role adds `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and a standard `USER.md` to the workspace, and saves the role's name, emoji, theme, and delegation settings in config. Existing files are kept. A display name you give replaces the role's name.

A workspace with unfinished setup cannot use a role. Finish its bootstrap or choose a new workspace.

`coordinator` expects the three standard specialists. Use `agents team create` to create and connect all four. With Templates enabled, you can also add a role from a source checkout; see [Template preview and consent](/cli/templates#inspect-and-preview).

## `agents team create`

Create a chief of staff with a researcher, writer, and reviewer. Stop the local Gateway first.

| Flag                     | Default                     | Description                                                             |
| ------------------------ | --------------------------- | ----------------------------------------------------------------------- |
| `--preset <name>`        | `team`                      | Team preset. `team` is the only one.                                    |
| `--coordinator <id>`     | `coordinator`               | Coordinator agent ID.                                                   |
| `--prefix <p>`           | none                        | Prefix for all four IDs, such as `editorial-researcher`.                |
| `--workspace-root <dir>` | default workspace directory | Parent directory for the four workspaces.                               |
| `--non-interactive`      |                             | Do not prompt.                                                          |
| `--json`                 |                             | Print the created agents, paths, `coordinatorId`, and `ambientOwnerId`. |

```bash
openclaw agents team create --prefix editorial --workspace-root ~/agents --non-interactive --json
openclaw agent --agent editorial-coordinator --message "Research this topic and draft a brief."
```

If any of the IDs exists, no agents are added. The coordinator can delegate only to the three specialists, and the specialists cannot delegate further. If no default agent is set, the coordinator becomes the default. See [Team preset](/concepts/multi-agent#team-preset).

## `agents delete <id>`

| Flag      | Description                                                |
| --------- | ---------------------------------------------------------- |
| `--force` | Skip the confirmation. Required when there is no terminal. |
| `--json`  | Output JSON.                                               |

The workspace, agent state, and transcripts move to Trash. The confirmation lists the paths. You cannot delete the only configured agent.

What happens during deletion:

- The Gateway stops the agent's sessions, automations, background commands, and terminals. If a run does not stop within 15 seconds, the agent is kept; wait for that run to end and retry. Close any open MCP views too.
- If the local Gateway is not running, the CLI deletes the agent and its scheduled jobs directly. If it warns that cron cleanup was skipped, remove the jobs yourself.
- With a remote Gateway or `OPENCLAW_GATEWAY_URL`, the Gateway must be reachable. Otherwise run the command on the Gateway host.
- If Trash is unavailable or cleanup fails, the agent leaves config but its files stay. Fix the reported error and run the same command again. JSON output lists `removed` and `failed`, and sets `purgeFailed: true` for session-store failures.
- A workspace shared with another agent is kept. JSON output reports `workspaceRetained`, `workspaceRetainedReason`, and `workspaceSharedWith`.

An agent whose database another agent uses cannot be deleted. Keep it configured. If deletion is refused because shared auth has not been migrated, run `openclaw doctor --fix`.

You can also delete an agent that is gone from config but still registered. This clears Doctor's `Skipped missing registered agent database` warning.

### Channels after deletion

Deletion removes the agent's bindings, not its channel accounts. If one agent remains, it gets the traffic. Otherwise unbound messages go to `agents.defaults.systemAgent.agentId`, or to nobody if that is unset. Channels that retry, such as Telegram, can deliver queued messages after you rebind. See [routing rules](/concepts/multi-agent#routing-rules).

To retire the agent's bot too, remove its channel account before you delete the agent. Name an agent that stays, and skip this if another agent uses the account:

```bash
openclaw channels remove --agent <surviving-agent-id> --channel <channel> --account <id> --delete
```

## Routing bindings

Bindings send a channel's inbound messages to a specific agent.

```bash
openclaw agents bindings --agent work
openclaw agents bind --agent work --bind telegram:ops --bind discord:guild-a
openclaw agents unbind --agent work --bind telegram:ops
openclaw agents unbind --agent work --all
```

| Command    | Flags                                                                 |
| ---------- | --------------------------------------------------------------------- |
| `bindings` | `--agent <id>`, `--json`                                              |
| `bind`     | `--agent <id>`, `--bind <channel[:accountId]>` (repeatable), `--json` |
| `unbind`   | `--agent <id>`, `--bind` (repeatable) or `--all`, `--json`            |

`bind` and `unbind` use the default agent if you omit `--agent`.

### `--bind` format

| Format                       | Meaning                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| `--bind <channel>:*`         | All accounts on the channel. A binding for one account takes priority.    |
| `--bind <channel>:<account>` | One account.                                                              |
| `--bind <channel>`           | The default account, unless the channel's plugin selects another account. |

If an agent already has a channel-only binding and you bind it again with an account, the existing binding changes to that account. To keep the default account too, add `--bind telegram:default`.

To show different skills per agent, set `agents.defaults.skills` and `agents.entries.*.skills`. See [Skills config](/tools/skills-config).

## Set identity

`agents set-identity` saves an agent's name, theme, emoji, and avatar in `agents.entries.*.identity`.

| Flag                     | Description                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `--agent <id>`           | Agent to change.                                                                                   |
| `--workspace <dir>`      | Find the agent by its workspace. Pass `--agent` if several agents share it.                        |
| `--from-identity`        | Read values from `IDENTITY.md` in the workspace root. This is the default when you pass no values. |
| `--identity-file <path>` | Read values from another UTF-8 file.                                                               |
| `--name <name>`          | Display name.                                                                                      |
| `--theme <theme>`        | Theme.                                                                                             |
| `--emoji <emoji>`        | Emoji.                                                                                             |
| `--avatar <value>`       | Image path inside the workspace (up to 2 MB), an HTTP(S) URL, or a data URI.                       |
| `--json`                 | Output JSON.                                                                                       |

```bash
openclaw agents set-identity --workspace ~/.openclaw/workspace --from-identity
openclaw agents set-identity --agent main --name "OpenClaw" --emoji "🦞" --avatar avatars/openclaw.png
```

This command does not move a workspace. To do that, change the setting and restart if the CLI says so:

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

## `agents render-blobster <design>`

Turn a Blobster design JSON file (`-` for stdin) into a 256×256 avatar. It works offline.

| Flag           | Description                                             |
| -------------- | ------------------------------------------------------- |
| `--out <path>` | Required. An `.svg` or `.png` file.                     |
| `--json`       | Return `{ id, name, description, out, format, bytes }`. |

In chat, the bundled `create-blobster` skill uses this command to preview and apply avatars.

## Related

- [CLI reference](/cli)
- [Multi-agent routing](/concepts/multi-agent)
- [Agent workspace](/concepts/agent-workspace)
- [Skills config](/tools/skills-config)
