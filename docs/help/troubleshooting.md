---
summary: "Symptom first troubleshooting hub for OpenClaw"
read_when:
  - OpenClaw is not working and you need the fastest path to a fix
  - You want a triage flow before diving into deep runbooks
title: "General troubleshooting"
---

Start here to find the cause, then open the linked page for the full fix.

For support, visit [community.openclaw.ai](https://community.openclaw.ai/). See [Get support](/help/support) for safe diagnostics and for reporting bugs and security problems.

## First 60 seconds

Run these commands in order:

```bash
openclaw triage --non-interactive
openclaw status
openclaw status --all
openclaw gateway probe
openclaw gateway status
openclaw doctor
openclaw channels status --probe
openclaw logs --follow
```

What a healthy result looks like:

- [Triage](/cli/triage) saves sanitized diagnostics. In an interactive terminal, omitting the flag can start a repair agent using your account.
- `openclaw status` shows configured channels, no auth errors.
- `openclaw status --all` produces a full, shareable report.
- `openclaw gateway probe` shows `Reachable: yes`. A missing `operator.read` scope limits diagnostics; it does not mean the connection failed.
- `openclaw gateway status` shows `Runtime: running` and a successful connectivity check.
- `openclaw doctor` reports no blocking errors.
- `openclaw channels status --probe` shows `works` or `audit ok` for each account. If the Gateway is down, it shows only your config.
- `openclaw logs --follow` shows no repeating fatal errors.

## A reply stopped under the AI provider's cybersecurity policy

The AI provider ended the reply. If tools ran before that, check what they changed. Their actions are not undone.

## Assistant feels limited or missing tools

Check the global tool profile, then run Doctor to look for conflicts.

```bash
openclaw config get tools.profile
openclaw doctor
```

The profile determines which tools the agent starts with.

- `minimal` allows `session_status` and Gateway maintenance (`update.run`, `restart`, and `update.cleanup`), but not configuration reads.
- `messaging` is for agents that only chat.
- `coding` covers repo, file, shell, and runtime work.
- `full` allows all core tools and optional plugin tools. It is the default from local onboarding.
- When unset, all core tools are allowed, but optional plugin tools are not selected.

`agents.entries.*.tools` can change this for one agent.

After changing the global profile, run `openclaw config get tools.profile` again and retry in chat. No restart is needed. The `full` profile doesn't grant **Full access** in the chat **Permissions** menu. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).

## Anthropic long context 429

`HTTP 429: rate_limit_error: Extra usage is required for long context requests`
→ [Anthropic 429 extra usage required for long context](/gateway/troubleshooting#anthropic-429-extra-usage-required-for-long-context).

## Local OpenAI-compatible backend works directly but fails in OpenClaw

Direct `/v1/chat/completions` calls work, but `openclaw infer model run` or agent turns fail:

1. Error mentions `messages[].content` expecting a string: set
   `models.providers.<provider>.models[].compat.requiresStringContent: true`.
2. Only agent turns fail: set
   `models.providers.<provider>.models[].compat.supportsTools: false` and retry.
3. Small calls work but larger prompts crash the backend: this is a limit of
   the model or server. See
   [Local OpenAI-compatible backend passes direct checks but agent runs fail](/gateway/troubleshooting#local-openai-compatible-backend-passes-direct-probes-but-agent-runs-fail).

## Plugin install fails with missing openclaw extensions

`package.json missing openclaw.extensions` means that the plugin package is in a format OpenClaw does not accept.

Fix in the plugin package:

1. Add `openclaw.extensions` to `package.json`, pointing at built runtime
   files (usually `./dist/index.js`).
2. Republish, then run `openclaw plugins install <package>` again.

```json
{
  "name": "@openclaw/my-plugin",
  "version": "1.2.3",
  "openclaw": {
    "extensions": ["./dist/index.js"]
  }
}
```

Reference: [Plugin architecture](/plugins/architecture)

## Install policy blocks plugin installs or updates

After an update, plugins are out of date, disabled, or show `blocked by install policy`, `install policy failed closed`, or `Disabled "<plugin>" after plugin update failure`. Check `security.installPolicy`.

The policy applies to plugin installs and updates. An OpenClaw update often needs a matching update of the `@openclaw/*` plugins.

These policies often block updates:

- One fixed old version for all OpenClaw plugins, such as `@openclaw/*@2026.5.3`.
- A block on every npm or network source, or on every `request.mode: "update"`.
- A policy command that is missing, slow, or not executable. The install is then blocked.
- A rule that ignores the request's `openclawVersion`.

Allow `@openclaw/*` updates that fit the installed OpenClaw version. If you block npm by default, add an exception for the plugins you use, for updates as well as installs.

Recovery:

```bash
openclaw doctor --deep
openclaw gateway stop
openclaw plugins update --all
openclaw gateway start
openclaw status --all
```

`plugins update` is offline-only, so stop the Gateway before it and start the Gateway again after, even if the update fails. If your policy is strict on purpose, relax it, run `openclaw plugins update --all` with the Gateway stopped, then restore it. If a failed update disabled a plugin, inspect it before you enable it again:

```bash
openclaw plugins inspect <plugin-id> --runtime --json
openclaw plugins enable <plugin-id>
```

Reference: [Operator install policy](/tools/skills-config#operator-install-policy-security-installpolicy)

## Plugin present but blocked by suspicious ownership

`openclaw doctor`, setup, or startup warnings show:

```text
blocked plugin candidate: suspicious ownership (... uid=1000, expected uid=0 or root)
plugin present but blocked
```

A different user owns the plugin files than the user that runs OpenClaw. Do not remove the plugin config. Fix the file ownership, or run OpenClaw as the owner of the state directory.

Docker installs run as `node` (uid `1000`). Repair the host bind mounts:

```bash
sudo chown -R 1000:1000 /path/to/openclaw-config /path/to/openclaw-workspace
openclaw doctor --fix
```

If you run OpenClaw as root on purpose:

```bash
sudo chown -R root:root /path/to/openclaw-config/npm
openclaw doctor --fix
```

Deeper docs: [Blocked plugin path ownership](/tools/plugin#blocked-plugin-path-ownership), [Docker: Permissions and EACCES](/install/docker#permissions-and-eacces)

## Agent database fails with "unable to open database file" in a restricted container

Agent or gateway startup fails while initializing the agent database with:

```text
fts5: error creating shadow table standing_intents_fts_docsize: unable to open database file
```

or another `unable to open database file` error (SQLite `SQLITE_CANTOPEN`,
errcode 14), even though the state directory itself is writable.

SQLite creates temporary files (large sorts and FTS5 index builds during
schema creation) in the first directory from this selection order that
exists and passes an ordinary `access(2)` permission check:
`sqlite3_temp_directory` API value, `SQLITE_TMPDIR`, `TMPDIR`, `/var/tmp`,
`/usr/tmp`, `/tmp`, current directory. In restricted containers (for example
Landlock/seccomp sandboxes) the selected directory can pass that ordinary
permission check while the sandbox policy still denies file creation there;
the temporary-file open then fails with CANTOPEN.

The startup error now reports the candidates in selection order with their
ordinary-permission status, and qualifies that the check does not prove file
creation is permitted under the effective sandbox policy. Fix in selection
order, before restarting OpenClaw:

1. If `SQLITE_TMPDIR` is set, unset it or point it at a directory the
   sandbox policy allows writes to — it takes precedence over `TMPDIR` and
   every other candidate.
2. Otherwise set `TMPDIR` to a path the sandbox policy allows writes to.
3. Or make the selected system temporary directory (often `/var/tmp`)
   writable in the container policy.

OpenClaw does not modify filesystem permissions or silently relocate temp
storage; the operation stops with the diagnostic instead. Compare with
[plugin ownership](#plugin-present-but-blocked-by-suspicious-ownership) when
the state path itself is the problem.

## Decision tree

```mermaid
flowchart TD
  A[OpenClaw is not working] --> B{What breaks first}
  B --> C[No replies]
  B --> D[Dashboard or Control UI will not connect]
  B --> E[Gateway will not start or service installed but not running]
  B --> F[Channel connects but messages do not flow]
  B --> G[Cron or heartbeat did not fire or did not deliver]
  B --> H[Node is paired but tool fails camera canvas screen exec]
  B --> I[Exec suddenly asks for approval]
  B --> J[Browser tool fails]
```

Each branch has a section below.

<AccordionGroup>
  <Accordion title="No replies">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw channels status --probe
    openclaw pairing list --channel <channel> [--account <id>]
    openclaw logs --follow
    ```

    Good output:

    - `Runtime: running`
    - A successful connectivity check
    - `Capability: read-only`, `write-capable`, or `admin-capable`
    - Channel shows transport connected and, where supported, `works` or
      `audit ok` in `channels status --probe`
    - Sender is approved (or DM policy is open/allowlist)

    Log signatures:

    - `drop guild message (mention required` → Discord mention gating blocked the message.
    - `pairing request` → sender unapproved, waiting on DM pairing approval.
    - `blocked` / `allowlist` in channel logs → sender, room, or group filtered.

    Deep pages: [No replies](/gateway/troubleshooting#no-replies), [Channel troubleshooting](/channels/troubleshooting), [Pairing](/channels/pairing)

  </Accordion>

  <Accordion title="Dashboard or Control UI will not connect">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw logs --follow
    openclaw doctor
    openclaw channels status --probe
    ```

    Good output:

    - `Dashboard: http://...` shown in `openclaw gateway status`
    - A successful connectivity check
    - `Capability: read-only`, `write-capable`, or `admin-capable`
    - No auth loop in logs

    Log signatures:

    - `device identity required` → the page is not secure. Open it over HTTPS or on localhost.
    - `origin not allowed` → the Control UI does not accept this browser `Origin`.
    - repeated `unauthorized` or `AUTH_TOKEN_MISMATCH` → wrong token or password, wrong auth mode, or an outdated device token.
    - `too many failed authentication attempts (retry later)` → this browser is locked out for a while after repeated failures.
    - `gateway connect failed:` → UI targets the wrong URL/port, or the gateway is unreachable.

    Deep pages: [Dashboard/Control UI connectivity](/gateway/troubleshooting#dashboard-control-ui-connectivity), [Control UI](/web/control-ui), [Authentication](/gateway/authentication)

  </Accordion>

  <Accordion title="Gateway will not start or service installed but not running">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw logs --follow
    openclaw doctor
    openclaw channels status --probe
    ```

    Good output:

    - `Service: ... (loaded)`
    - `Runtime: running`
    - A successful connectivity check
    - `Capability: read-only`, `write-capable`, or `admin-capable`

    Log signatures:

    - `Gateway start blocked: set gateway.mode=local` or `existing config is missing gateway.mode` → run `openclaw config set gateway.mode local` if this machine should run the Gateway. If `gateway.mode` disappeared by itself, check the config for other missing settings too.
    - `refusing to bind gateway ... without auth` → set a token or password, or configure `trusted-proxy`, before you bind beyond loopback.
    - `another gateway instance is already listening` or `EADDRINUSE` → port already taken.

    Deep pages: [Gateway service not running](/gateway/troubleshooting#gateway-service-not-running), [Supervision and service lifecycle](/gateway#supervision-and-service-lifecycle), [Configuration](/gateway/configuration)

  </Accordion>

  <Accordion title="Channel connects but messages do not flow">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw logs --follow
    openclaw doctor
    openclaw channels status --probe
    ```

    Good output:

    - Channel transport connected.
    - Pairing/allowlist checks pass.
    - Mentions detected where required.

    Log signatures:

    - `mention required` → group mention gating blocked processing.
    - `pairing` / `pending` → DM sender not approved yet.
    - `not_in_channel`, `missing_scope`, `Forbidden`, `401/403` → channel permission token issue.

    Deep pages: [Channel connected, messages not flowing](/gateway/troubleshooting#channel-connected-messages-not-flowing), [Channel troubleshooting](/channels/troubleshooting)

  </Accordion>

  <Accordion title="Cron or heartbeat did not fire or did not deliver">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw automations status
    openclaw automations list
    openclaw automations runs <jobId> --limit 20
    openclaw logs --follow
    ```

    Good output:

    - `automations status` shows the scheduler enabled with a next wake.
    - `automations runs` shows recent `ok` entries.
    - The job is enabled. Heartbeat checks are ordinary automation jobs; if an older setup stopped checking after an upgrade, see [Heartbeat migration](/gateway/heartbeat).

    Log signatures:

    - `cron: scheduler disabled; jobs will not run automatically` → cron is turned off.

    Deep pages: [Cron and heartbeat delivery](/gateway/troubleshooting#cron-and-heartbeat-delivery), [Scheduled tasks: Troubleshooting](/automation/cron-jobs#troubleshooting)

  </Accordion>

  <Accordion title="Node is paired but tool fails camera canvas screen exec">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw nodes status
    openclaw nodes describe --node <idOrNameOrIp>
    openclaw logs --follow
    ```

    Good output:

    - Node listed as connected and paired for role `node`.
    - Capability exists for the command you are invoking.
    - Permission state granted for the tool.

    Log signatures:

    - `NODE_BACKGROUND_UNAVAILABLE` → bring the node app to the foreground.
    - `*_PERMISSION_REQUIRED` → OS permission denied/missing.
    - `SYSTEM_RUN_DENIED: approval required` → exec approval is pending.
    - `SYSTEM_RUN_DENIED: allowlist miss` → command not on the exec allowlist.

    Deep pages: [Node paired, tool fails](/gateway/troubleshooting#node-paired-tool-fails), [Node troubleshooting](/nodes/troubleshooting), [Exec approvals](/tools/exec-approvals)

  </Accordion>

  <Accordion title="Exec suddenly asks for approval">
    Check the configured host and [permission mode](/tools/permission-modes).

    ```bash
    openclaw config get tools.exec.host
    openclaw config get tools.exec.mode
    ```

    The default host setting (`auto`) uses the sandbox when one is active and the Gateway otherwise.
    On the Gateway and nodes, the default mode is `full`, but host or session
    settings can still require approval.

    Run `openclaw approvals get --gateway` to see the effective Gateway policy.
    For a node, use `openclaw approvals get --node <id>`. Check session overrides
    with `/exec` in chat.

    Use `ask` to request approval for commands the policy doesn't already
    allow, or `allowlist` to block them.

    If `mode` is unset, check `openclaw config get tools.exec` for legacy
    `security` or `ask` fields. If present, run `openclaw doctor --fix` to
    migrate supported pairs. If either remains, you can keep the old policy.
    To switch modes, replace the legacy fields with `mode` in the same
    `exec` block in one edit. Leave the other settings unchanged.

    Once the legacy fields are gone, restore `full` only if you trust the
    agent to run commands on the host without routine approval.

    ```bash
    openclaw config set tools.exec.mode full
    ```

    Log signatures:

    - `Approval required.` → command is waiting on `/approve ...`.
    - `SYSTEM_RUN_DENIED: approval required` → node-host exec approval is pending.
    - `exec host=sandbox requires a sandbox runtime for this session` → turn on sandbox mode or choose another host.

    Deep pages: [Exec](/tools/exec), [Exec approvals](/tools/exec-approvals), [Security: What the audit checks](/gateway/security/running-the-audit#what-the-audit-checks-high-level)

  </Accordion>

  <Accordion title="Browser tool fails">
    ```bash
    openclaw status
    openclaw gateway status
    openclaw browser status
    openclaw logs --follow
    openclaw doctor
    ```

    Good output:

    - Browser status shows `running: true` and a chosen browser/profile.
    - `openclaw` profile starts, or `user` profile sees local Chrome tabs.

    Log signatures:

    - `unknown command "browser"` → `plugins.allow` is set and excludes `browser`.
    - `Failed to start Chrome CDP on port` → local browser launch failed.
    - `browser.executablePath not found` → configured binary path is wrong.
    - `browser.cdpUrl must be http(s) or ws(s)` → configured CDP URL uses an unsupported scheme.
    - `browser.cdpUrl has invalid port` → configured CDP URL has a bad or out-of-range port.
    - `No Chrome tabs found for profile="user"` → the Chrome MCP attach profile has no open local Chrome tabs.
    - `Remote CDP for profile "<name>" is not reachable` → configured remote CDP endpoint unreachable from this host.
    - `Browser attachOnly is enabled ... not reachable` → attach-only profile has no live CDP target.
    - Wrong viewport, dark mode, locale, or offline state on an attached or remote browser → run `openclaw browser stop --browser-profile <name>`.

    Deep pages: [Browser tool fails](/gateway/troubleshooting#browser-tool-fails), [Missing browser command or tool](/tools/browser/setup#missing-browser-command-or-tool), [Browser: Linux troubleshooting](/tools/browser/troubleshooting#linux), [Browser: WSL2/Windows remote CDP troubleshooting](/tools/browser/troubleshooting#wsl2-gateway-with-windows-chrome)

  </Accordion>

</AccordionGroup>

## Related

- [FAQ](/help/faq) — frequently asked questions
- [Gateway Troubleshooting](/gateway/troubleshooting) — gateway-specific issues
- [Doctor](/gateway/doctor) — automated health checks and repairs
- [Channel Troubleshooting](/channels/troubleshooting) — channel connectivity issues
- [Scheduled tasks: Troubleshooting](/automation/cron-jobs#troubleshooting) — cron and heartbeat issues
