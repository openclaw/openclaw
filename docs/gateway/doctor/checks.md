---
summary: "What doctor checks and repairs, grouped by area"
title: "What doctor checks"
read_when:
  - You want an overview of what doctor will touch before running it
  - You are looking for the page that explains a doctor finding
---

This page lists what `openclaw doctor` checks. For the details of each check, open the page linked in its section. To see findings without changing anything, use [read-only lint mode](/gateway/doctor/running#read-only-lint-mode).

## What it does (summary)

<AccordionGroup>
  <Accordion title="Health, UI, and updates">
    - Offers an update first on git installs, when you run it interactively.
    - Rebuilds the Control UI when it is out of date.
    - Checks Gateway health and offers a restart.
    - Reports missing native filesystem (`fs-safe`) and process (`proc-safe`) helpers, with the fix.
    - On Windows, reports when child commands cannot run inside an AppContainer. Run OpenClaw outside the AppContainer, or use a Node build with libuv 1.53.0 or newer.
    - Reports skills, plugins, and MCP servers with problems. If it cannot confirm that an MCP process stopped, stop that process before you rerun Doctor.
    - Reports a remote MCP server as a warning (`mcp-service-unavailable`) if it does not answer when Doctor connects, or answers only with HTTP 401, 403, or 5xx. Every other MCP failure is an error, for example a local server that does not start, HTTP 429, or a server that connects but does not list its tools. A gate that uses `--severity-min error` can therefore pass while a remote MCP server is down. A gate that uses `--severity-min warning` still reports it and fails.
    - Skips MCP connections during an update. Afterward, run `openclaw doctor --lint --only core/doctor/runtime-tool-schemas` to check MCP tools.

  </Accordion>
  <Accordion title="Config and migrations">
    See [Config and migration repairs](/gateway/doctor/config-migrations) and [Provider and route repairs](/gateway/doctor/provider-repairs).

    - Renames or removes legacy config keys and value shapes.
    - Moves old `openai-codex` and Codex CLI settings to the current `openai` and `codex` forms, and checks OAuth TLS prerequisites.
    - Warns about OpenCode provider overrides, legacy Chrome extension config, and Chrome MCP readiness.
    - Lists deprecated models you use and suggests replacements. It does not change your model choices.
    - Warns when `plugins.allow` blocks plugins that your tool policy needs.
    - Removes stale plugin config. When `plugins.enabled` is `false`, it leaves plugin entries alone.
    - Migrates old state files, plugin manifests, cron jobs, and Tailscale logins.
    - Separates owner profiles that were merged by mistake. Reconnect after this repair.
    - Removes retired QMD memory config. See [Migrating from QMD](/concepts/memory-builtin#migrating-from-qmd).
    - Moves a workspace `TOOLS.md` into the `## Tools` section of `AGENTS.md` and archives the original. If the move would let more users read your notes, it keeps both files and warns.
    - Reports old HTTPS Tailscale Serve routes that point to a LAN-bound Gateway. It does not remove them. Check that a route is stale, then clear its root handler yourself.

  </Accordion>
  <Accordion title="State and integrity">
    See [State, session, and plugin repairs](/gateway/doctor/state-and-sessions).

    - Removes stale session locks and repairs duplicated transcript branches from 2026.4.24.
    - Checks permissions on sessions, transcripts, the state directory, and the config file.
    - Warns when a SQLite database is on NFS, SMB, or SSHFS. Move it to a local disk. Doctor cannot detect every network or VM mount.
    - May leave a temporary SQLite snapshot directory behind on NFS. Remove it after OpenClaw exits, once no process has its files open.
    - Reports model logins that expired, will end within 24 hours, or are in cooldown. Sign in again by the date shown.
    - Finds the Claude CLI and tells you when it is missing or outside the service `PATH`.

  </Accordion>
  <Accordion title="Gateway, services, and supervisors">
    See [Gateway, service, and security checks](/gateway/doctor/gateway-and-services).

    - Repairs the sandbox image when sandboxing is on.
    - Finds legacy, duplicate, or stopped Gateway services, and audits the launchd, systemd, or schtasks config.
    - Removes shell proxy values that an install copied into the service.
    - Checks the service runtime and port conflicts (default `18789`).
    - Reports channel warnings from the running Gateway. For channel permissions, use `openclaw channels capabilities`, for example `openclaw channels capabilities --channel discord --target channel:<channel-id>`.
    - Migrates legacy Matrix state with `--fix`.
    - Reports when Gateway load may slow WhatsApp. See [Gateway diagnostics](/gateway/diagnostics).

  </Accordion>
  <Accordion title="Auth, security, and pairing">
    - Warns about channels that accept DMs from anyone.
    - Offers to generate a Gateway token when none exists. It never overwrites a SecretRef.
    - Reports pending device pairing requests and devices whose tokens no longer match.

  </Accordion>
  <Accordion title="Workspace and shell">
    - Reports project clones with shallow history. `--fix` fetches the full history.
    - Enables systemd lingering on Linux.
    - Warns when bootstrap files are near or over the size limit.
    - Checks skill requirements for each agent. `--fix` can disable a skill that no agent can use, but not for a missing local binary, because a paired node may provide it.
    - Installs or updates shell completion.
    - Checks that memory search has a working embedding provider.
    - Checks source installs for dependency and UI asset problems.

  </Accordion>
</AccordionGroup>

## Related

- [Doctor](/gateway/doctor)
- [Run doctor](/gateway/doctor/running)
