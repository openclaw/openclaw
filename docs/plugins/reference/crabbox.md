---
summary: "Cloud worker provider and lease-backed sandbox backend for the Crabbox CLI."
read_when:
  - You are installing, configuring, or auditing the crabbox plugin
title: "Crabbox plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

Cloud worker provider and lease-backed sandbox backend for the Crabbox CLI.

## Distribution

- Package: `@openclaw/crabbox-provider`
- Install route: included in OpenClaw

## Surface

- CLI commands: `openclaw crabbox`
- Contracts: `tools`, `workerProfileSuggestions`, `workerProviders`
- Skills

<!-- openclaw-plugin-reference:manual-start -->

## Configure

See [Cloud worker environments](/gateway/config-cloud-workers#crabbox-profile) for the profile schema and lifecycle notes.

Forward Gateway environment variables to an operator-provided setup script by listing their names in the Crabbox profile settings:

```json5 validate=false
{
  setup: 'install-worker "$OPENCLAW_WORKER_ARTIFACT_TOKEN"',
  setupEnv: ["OPENCLAW_WORKER_ARTIFACT_TOKEN"],
}
```

`setupEnv` explicitly forwards up to 16 unique environment variable names to the setup command only. Values are read from the Gateway process environment and are never stored in the profile configuration. Missing variables fail before a machine is allocated.

## Model-run timeout

`openclaw crabbox run --timeout <seconds>` requires decimal whole seconds from
`1` through `86400`. Hexadecimal, binary, octal, and exponent spellings are rejected.

## Conversation tool feedback

The `crabbox` tool reports readable outcomes for profile discovery, attachment
status, creation or reuse, commands, process inspection, and shutdown. An empty
status means no Crabbox is attached to the conversation, not that a run failed.

Longer operations emit a request-in-progress update while awaiting the Gateway.
These updates do not claim intermediate provisioning stages or app readiness.
Command results retain stdout, stderr, exit and termination facts; background
results report the observed process state. Structured result details remain
available to tool consumers.

## Control UI

Open **Pages → Crabbox** to inspect visible workers. To run your session on
a worker, select **Launch from profile**, choose an available profile, and
select **Dispatch session**. Writers can dispatch sessions they created to
profiles granted by their [operator role](/gateway/operator-scopes#named-operator-roles).
Attaching a separate box, running commands on it, or stopping it still requires
the existing environment permissions.

Open **Crabbox** from the session menu to keep the fleet beside the chat. The
panel also opens once per run on a Crabbox tool call, or on the first tool call
in an active Crabbox worker session. An explicit desktop or portal presentation
takes precedence. The panel hides tool status if it cannot match the current
conversation and its revision. Closing the panel does not cancel a running operation.

## Direct CLI tools

Direct access to the Gateway host's Crabbox console is separate from session
placement. To opt in, set `plugins.entries.crabbox.config.console` on the
Gateway. The console uses the current session's tool policy. By default
(`access: "owner"`), console tools and inline snapshots are restricted to
Gateway owners (`operator.admin`) outside a sandbox. Set `access: "write"` to
also allow unsandboxed `operator.write` dashboard and main WebChat / Control UI
sessions (external channels, cron, hooks, subagents, and ACP remain owner-only;
inline snapshots require `operator.write`). Without `console`, the worker view
and command catalog still work.

For a chat that already has CLI access, set `console: { mode: "session", access: "write" }`.
The agent calls the same POSIX `exec` tool as the session. It uses that tool's
working directory, environment and approvals. Do not set `workspace` or
`passEnv`. This mode requires an admitted writer and an available session
`exec` tool. It never falls back to direct host execution or HTTPS. Direct
Control UI calls do not carry the agent's execution grant. Use the agent chat
for these commands and the CLI for background jobs, cleanup and terminal actions.
If [exec](/tools/exec) returns a process handle, the command is still running.
Follow its instructions to collect the result instead of starting the command again.

In the other modes, when `transport` is `auto` (default), supported brokered control-plane commands
(`status` with a lease ID, `inspect`, `whoami`, `capacity` without
`--provider`, `usage`, `heartbeat`, `share` read, `unshare`, `history`, `logs`,
and `events`) talk directly to the Crabbox
coordinator over HTTPS. Credentials are resolved in order: explicit
`console.coordinator`, layered `<workspace>/.crabbox.yaml`/`<workspace>/crabbox.yaml`
over `$XDG_CONFIG_HOME/crabbox/config.yaml` (default `~/.config/crabbox/config.yaml`),
and on macOS `~/Library/Application Support/crabbox/config.yaml`. Commands that
require local workspace state, complete paginated lease listing (`list`),
checkpoint lifecycle operations (`checkpoint`),
Cloudflare Access service-token authentication, SSH, sync, `stop`/`release`
cleanup, or direct local providers fall back transparently to the Crabbox CLI
binary (preferring the installed managed `0.85.1` binary, then `crabbox` on
`PATH`). Setting `transport: "coordinator"` routes `release`, `stop`, and
`doctor` (`/v1/health`) over HTTPS as well without spawning the CLI.

```json5 validate=false
{
  plugins: {
    entries: {
      crabbox: {
        enabled: true,
        config: {
          console: {
            workspace: "/srv/projects/example",
            mode: "observe",
          },
        },
      },
    },
  },
}
```

| Console setting  | Type     | Default                       | Meaning                                                                                                                                                                         |
| ---------------- | -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`           | string   | `observe`                     | `session` delegates to chat exec. `observe` permits reads and previews. `review` enables one-time approvals. `guarded` routes fresh, unsynced runs through a trusted launcher.  |
| `access`         | string   | `owner`                       | `owner` restricts all console tools and inline snapshots to `operator.admin`. `write` also permits unsandboxed `operator.write` dashboard/main WebChat and Control UI sessions. |
| `transport`      | string   | `auto`                        | `auto` uses coordinator HTTPS for supported brokered control-plane commands with CLI fallback. `coordinator` requires HTTPS. `cli` always spawns the binary.                    |
| `coordinator`    | object   | CLI config file               | Optional `{ url, token, mode? }` override for coordinator HTTPS (reuses workspace/user Crabbox CLI YAML when omitted).                                                          |
| `binary`         | string   | Managed binary, then `PATH`   | Absolute CLI or trusted wrapper path.                                                                                                                                           |
| `workspace`      | string   | Service user's home for reads | Trusted checkout. Required for reviewed or guarded changes.                                                                                                                     |
| `provider`       | string   | CLI default                   | Provider for commands with a provider flag. Required in guarded mode.                                                                                                           |
| `guardedRun`     | string   | Unset                         | Absolute launcher path. Receives `--` and the guest argument list. Required in guarded mode.                                                                                    |
| `requireDoctor`  | boolean  | `false`                       | Require a healthy provider before changes. Always on in guarded mode.                                                                                                           |
| `passEnv`        | string[] | `[]`                          | Additional environment variable names, never their values. Prefer a trusted wrapper.                                                                                            |
| `timeoutSeconds` | integer  | `900`                         | Maximum duration per command in seconds.                                                                                                                                        |
| `maxConcurrent`  | integer  | `4`                           | Active command limit.                                                                                                                                                           |
| `maxOutputKiB`   | integer  | `512`                         | Output limit per operation. Standard error is capped at 128 KiB.                                                                                                                |

Use **Commands** to search installed CLI help, preview the argument list and
request a change. For example, ask the agent to use `crabbox_guide` with
`action: "describe"` and `topic: "run"`. Use `crabbox_overview` to show a
lease snapshot in chat, or `crabbox:fleet` for a dashboard widget.

Use only trusted checkouts. Providers and jobs can execute code on the Gateway,
transfer files, create billable machines, or release resources. Credentials and
sensitive output do not belong in tool inputs or transcripts. Outside session mode, changes require
[one-time plugin approval](/plugins/plugin-permission-requests). Cleanup
previews by default. In guarded mode, existing CLI leases offer only inspection
and status. **Run command** always uses a fresh box in this mode. Sign-in and
interactive SSH return terminal instructions.

**Activity** shows up to 32 operations per session for 30 minutes after
completion. The Gateway keeps up to 128 operations in memory across sessions,
evicting the oldest completed results first. Canceling a local command does not prove
the remote machine was released. Refresh **Fleet** before retrying interrupted
work. **History** reads records kept by the Crabbox CLI.

<!-- openclaw-plugin-reference:manual-end -->
