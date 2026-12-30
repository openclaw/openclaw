---
summary: "CLI reference for `openclaw triage` (sanitized diagnostics and agent handoff)"
read_when:
  - OpenClaw is misbehaving and you want an agent-ready debugging prompt
  - An update failed and you want a local coding agent to repair it
  - You need a sanitized diagnostics bundle without starting an agent
title: "Triage"
---

# `openclaw triage`

Collect sanitized diagnostics and open a coding agent on this machine to diagnose
and repair OpenClaw.

```bash
openclaw triage
openclaw triage --agent codex
openclaw triage --json
openclaw triage --non-interactive
```

In an interactive terminal, triage starts the first coding agent it finds, without
asking. With `--json` or `--non-interactive`, or without a terminal, it only saves
the diagnostics and prints the commands to start an agent yourself.

<Warning>
The agent runs with your own account and its own permission settings, and it is
asked to repair the installation without further prompts. Triage does not limit
what it can do.
</Warning>

## Options

| Option                   | Effect                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `--agent <name>`         | Select `agy`, `claude`, `codex`, `cursor`, `grok`, `kimi`, `muse`, `opencode`, `pi`, or `qwen` instead of automatic detection. |
| `--run`                  | Use OpenClaw's own model for one repair turn. Cannot be combined with `--json`, `--non-interactive`, or `--agent`.             |
| `--json`                 | Print prompt and archive paths, finding counts, detected agents, and commands.                                                 |
| `--non-interactive`      | Save diagnostics without starting an agent, even in a terminal.                                                                |
| `--no-export`            | Skip the diagnostics archive.                                                                                                  |
| `--update-result <path>` | Include the failure file that a failed update saved.                                                                           |

## Supported agents

Agents are detected on `PATH` in this order:

| Agent                  | Command        | Notes                                                                                                       |
| ---------------------- | -------------- | ----------------------------------------------------------------------------------------------------------- |
| Codex                  | `codex`        |                                                                                                             |
| Claude Code            | `claude`       | Starts in safe mode when supported: no custom hooks, plugins, skills, MCP servers, or project instructions. |
| Pi                     | `pi`           |                                                                                                             |
| OpenCode               | `opencode`     |                                                                                                             |
| Muse Code              | `muse`         |                                                                                                             |
| Grok Build             | `grok`         |                                                                                                             |
| Cursor                 | `cursor-agent` | Needs the `cursor-agent` command from Cursor's CLI installer. Select it with `--agent cursor`.              |
| Kimi Code              | `kimi`         | Runs one prompt and approves its own tool calls automatically.                                              |
| Qwen Code              | `qwen`         |                                                                                                             |
| Google Antigravity CLI | `agy`          | Install and sign in to the [official CLI](https://antigravity.google/docs/cli/install/) first.              |

Each agent must already be signed in. If the agent you name is missing or cannot
start, triage exits non-zero and does not try another one.

## What is collected

The prompt contains the OpenClaw and Node.js versions, platform, Doctor findings,
and the archive path. The archive contains sanitized config, Gateway status and
health, log summaries, and stability data. An unreachable Gateway does not stop
collection.

Secrets, tokens, raw chat text, and raw logs are left out. Phone numbers, email
addresses, and user or chat IDs become numbered placeholders. Failed-update
prompts include short, redacted command output.

Files are saved in `logs/support/` in the state directory, readable only by you.

## Failed update recovery

When an update fails in an interactive terminal, OpenClaw offers to start an agent.
It shows what it will run and asks for confirmation. Only Yes starts the agent. Any
other answer, or 30 seconds without one, keeps the diagnostics and prints the next
command.

The repair agent is told to preserve your data, and to check the installation and
Gateway afterwards. The original update still counts as failed.

<a id="automatic-failure-handoff" />

### Unattended failure diagnostics

Updates with `--yes`, with JSON output, or without a terminal never start an agent.
Gateway startup failures do not either. They save diagnostics and print this
command:

```bash
openclaw triage --run --update-result <path>
```

Run it in an interactive terminal on the Gateway host. Keep the environment
variables printed with it, because they select the installation to repair.

<a id="installation-target-and-embedded-handoff"></a>

## Repair with OpenClaw's own model

`openclaw triage --run` runs one repair turn with a model configured in OpenClaw. It
needs an interactive terminal. The turn is limited to five minutes and 40 tool
calls, and the whole run to ten minutes. If no configured model works, run
`openclaw onboard` or use an external agent.

- Commands run without approval prompts. File tools are limited to the
  installation, but shell commands are not sandboxed.
- Your exec and tool denies still apply. With `exec-denied-by-policy`, use an
  external agent.
- It does not run when exec is configured for a sandbox, node, or remote host.
- The agent is told not to edit credentials, delete state, or restart services.

Triage checks the installation before and after the turn:

| Result               | Meaning                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| **already resolved** | The first check found nothing to repair.                                                      |
| **repaired**         | The checks pass after the turn.                                                               |
| **unrepaired**       | Problems remain, or triage could not confirm the update. The agent's own claim is not enough. |

After a failed update, a clean Doctor run is not enough: triage also needs a
completed update and a healthy managed Gateway. If triage cannot tell which
version the update was for, check `openclaw update status --json`, then run
[`openclaw update repair`](/cli/update/repair-and-recovery#update-repair). Do the
same when a package activation is still pending.

If cleanup after the turn fails, stop any leftover work before you retry in a new
terminal process.

## Manual handoff

Without a terminal, triage prints a command for one agent. `--json` returns the
commands for all of them. They look like this on macOS and Linux:

```bash
env OPENCLAW_STATE_DIR='<state-dir>' OPENCLAW_CONFIG_PATH='<config-path>' OPENCLAW_WORKSPACE_DIR='<default-workspace-dir>' codex exec --skip-git-repo-check - < '<prompt-path>'
```

Keep the environment variables: they point the agent at the right installation. On
Windows, the printed commands are for PowerShell. Run them on the same machine.

## Exit codes

- With an external agent, triage returns the agent's exit code.
- With `--run`: `0` resolved, `2` out of time, `1` anything else.
- Triage also exits non-zero when the agent cannot start or diagnostics cannot be
  saved.

## Related

- [Doctor](/cli/doctor)
- [Gateway](/cli/gateway)
- [Troubleshooting](/help/troubleshooting)
