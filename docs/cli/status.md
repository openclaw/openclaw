---
summary: "CLI reference for `openclaw status` (diagnostics, checks, usage snapshots)"
read_when:
  - You want a quick diagnosis of channel health + recent session recipients
  - You want a pasteable "all" status for debugging
title: "openclaw status"
---

Show the state of your Gateway, channels, sessions, and updates. All status
commands are read-only.

```bash
openclaw status
openclaw status --all
openclaw status --deep
openclaw status --usage
openclaw status --all --usage
openclaw status --usage --agent work
```

| Flag                    | Description                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--all`                 | Full, pasteable diagnosis. Adds the security audit, plugin compatibility, and memory checks.                                          |
| `--deep`                | Ask for live channel health where supported. Also runs the security audit and checks for updates.                                     |
| `--usage`               | Show remaining provider quota as `X% left`.                                                                                           |
| `--agent <id>`          | Agent whose credentials `--usage` reads. Default: `agents.defaults.systemAgent.agentId`. Required with several agents and no default. |
| `--json`                | Machine-readable output.                                                                                                              |
| `--timeout <ms>`        | Time limit shared by all checks (default: `60000`).                                                                                   |
| `--verbose` / `--debug` | Also print how the Gateway target was chosen.                                                                                         |

Plain `openclaw status` is fast and marks memory as `not checked`. Both
`openclaw status` and `openclaw status --deep` show plugin compatibility as
`not checked (use --all)`. Run `openclaw status --all` to check for notices.

A reachable Gateway does not prove that your model works.

## Messages and fixes

| Status shows                                            | Meaning and next step                                                                                                                                                               |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `still starting`                                        | The Gateway was still starting when the time limit ended. Wait, or raise `--timeout`. JSON has `gateway.readiness: "still-starting"` and `gateway.startupPhase`.                    |
| Port conflict                                           | Another process uses the Gateway port. Follow the printed guidance.                                                                                                                 |
| `Gateway runtime is stale after Node upgrade`           | The Node.js version the Gateway started with was deleted, often by Homebrew. Run `openclaw gateway restart`. Shown by `--deep`.                                                     |
| CLI and Gateway use different installations             | Both paths and versions are listed. Run `openclaw doctor --fix` or `openclaw gateway install --force`. JSON: `gatewayService.installationDrift`.                                    |
| Delivery queue warnings (`--deep`, `--all`)             | Messages failed or are stuck, even though the channel is connected. See [Queue warnings](/gateway/health#queue-warnings).                                                           |
| `update check stale`                                    | The last update check could not reach the remote. Run `openclaw update status`. JSON: `update.git.stale`.                                                                           |
| A failed update run, and `Gateway is serving <version>` | The failure is historical: a different version runs now. Details: `openclaw update status`.                                                                                         |
| **Plugins not loaded**                                  | A plugin failed to load; the Gateway runs without it. Run `openclaw doctor`. JSON: `failedPlugins`.                                                                                 |
| **Plugin reload**                                       | Plugins are being replaced and new agent runs wait. See [plugin reload](/cli/plugins/uninstall-and-update). JSON: `pluginReload`.                                                   |
| **Degraded secrets**                                    | A SecretRef could not be resolved. `cold` means unavailable; `stale` means the last good value is in use. Fix it, then run `openclaw secrets reload`. JSON: `degradedSecretOwners`. |
| `configured token unavailable in this command path`     | The CLI could not read the secret itself. JSON: `secretDiagnostics`.                                                                                                                |
| Two state directories                                   | The CLI and Gateway use different state directories. See [Multiple gateways](/gateway/multiple-gateways#isolation-checklist).                                                       |

`--deep` also warns when a context engine is quarantined or config hot reload is
off. In the Health table, `OK` for a channel without a live check, such as
WhatsApp, means only that the channel is running.

## Skills diagnosis

`status --all` lists ready skills and skills with missing requirements for one
workspace. Use `openclaw skills check --agent <id>` to see what is missing.

## Session and model resolution

- **Sessions** counts stored conversations, including archived ones.
- `Execution` is where commands run (`direct` or `docker/*`). `Runtime` is what
  runs the agent, such as `OpenClaw Default`, `OpenAI Codex`, or an ACP backend.
  See [Agent runtimes](/concepts/agent-runtimes).
- When a session uses a model other than the configured primary, status shows both,
  the reason (`session override`), and the hint `/model default`.
- The [`/status` chat command](/tools/slash-commands) also shows `Endpoint`, the
  API base URL for the current model. Custom paths and credentials in the URL are
  hidden. `unknown` means no endpoint was resolved.

## Usage and quota

`--usage` works alone or with `--all`. A provider that does not answer in time
shows `Timeout`. Model pricing warnings are optional and do not mean that the
Gateway or channels are unhealthy.

## JSON output

`status --json` gets most data from the running Gateway and does not inspect
everything locally. `collection.notCollected` names the missing fields and why. An
empty `channelSummary` listed there means "not checked", not "no channels". Use
these commands for the full check:

| Missing data         | Command                                                      |
| -------------------- | ------------------------------------------------------------ |
| Channels             | `openclaw channels status`, or add `--probe` for live checks |
| Security audit       | `openclaw security audit`                                    |
| Plugin compatibility | `openclaw plugins inspect --all`                             |
| Memory               | `openclaw memory status --deep`                              |

`databaseEngines` reports the configured and detected storage engines. For
PostgreSQL support, see the
[support matrix](/gateway/postgresql#support-matrix).

`memory.vector.loadError` holds the reason when the vector check in
`status --json --all` fails.

With a token that has only `operator.read`, session paths, recent sessions, and
model defaults are redacted.

## Recovery-copy disk usage

The **Recovery copies (local)** row and JSON `recoveryCopies` show how much space
update and Doctor recovery copies use on this machine:

- `byKind` splits the total into `updateCaptures`, `doctorCaptures`, and
  `migrationOriginals`.
- Each kind separates `retirable`, `protected`, and `unmanifestedOrOrphan` copies.
- `incomplete: true` means the scan stopped early and the total is an estimate.

Status never deletes copies. List them with `openclaw update cleanup --dry-run`,
and see [explicit retirement](/cli/update/repair-and-recovery#explicitly-retire-an-unmanifested-original).

## Status timing

To find out why status is slow, compare it with the Gateway's own answer:

```bash
openclaw gateway call status --json
```

Or record a timeline of every stage. Stages overlap, so do not add them up:

```bash
OPENCLAW_DIAGNOSTICS=timeline \
OPENCLAW_DIAGNOSTICS_TIMELINE_PATH=/tmp/openclaw-status-timeline.jsonl \
  openclaw status --json
```

## Related

- [CLI reference](/cli)
- [Doctor](/gateway/doctor)
- [`openclaw health`](/cli/health) — Gateway health snapshot over RPC
