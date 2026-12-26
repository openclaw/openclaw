---
summary: "CLI reference for `openclaw security` (audit and fix common security footguns)"
read_when:
  - You want to run a quick security audit on config/state
  - You want to apply safe "fix" suggestions (permissions, tighten defaults)
title: "Security CLI"
---

# `openclaw security`

Check your config and state for security problems, and fix the simple ones. See [Security](/gateway/security)
for the security model.

```bash
openclaw security audit
openclaw security audit --deep
openclaw security audit --deep --token <token>
openclaw security audit --deep --password <password>
openclaw security audit --auth password --password <password>
openclaw security audit --fix
openclaw security audit --json
```

## Audit modes

| Flag                    | Effect                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| (none)                  | Check config and files. Read-only.                                                                                          |
| `--deep`                | Also check the live Gateway and run the audit checks that plugins provide.                                                  |
| `--token <token>`       | Gateway token for the deep check. Not saved.                                                                                |
| `--password <password>` | Gateway password for the deep check. Not saved.                                                                             |
| `--auth password`       | Use with `--password` when you supply the Gateway password only at startup, so the audit can compare it with `hooks.token`. |
| `--fix`                 | Apply [safe fixes](#what-fix-changes), then audit.                                                                          |
| `--json`                | JSON output.                                                                                                                |

`runtime.node_security_patch` means that the Node running the audit is older than the recommended 24.24.0 or
26.15.1. If your Gateway service uses another Node, upgrade that one too.

## What it checks

### DM/trust model

- Several DM senders share the main session. Set `session.dmScope="per-channel-peer"`, or `per-account-channel-peer` for multi-account channels.
- `security.trust_model.group_scope_main`: group rooms share the main session, so every member shares that context. Use this only for trusted rooms. See [Groups](/channels/groups#session-keys).
- `security.trust_model.multi_user_heuristic`: your config looks like several people can reach the agent. OpenClaw is designed for one operator. For shared use, sandbox all sessions, limit file access to the workspace, and keep personal credentials off that Gateway. For people who do not trust each other, run separate Gateways.
- `security.trust_model.cross_agent_session_access_default`: agents can read each other's sessions and nothing limits it. Limit [session visibility or agent-to-agent access](/gateway/config-tools#tools-agenttoagent).
- A small model (300B parameters or less) has web or browser tools without a sandbox.

### Webhook/hooks

- `hooks.token` is the same as the Gateway token or password. Run `openclaw doctor --fix` to rotate it, then update your hook senders.
- `hooks.token` is short.
- `hooks.path="/"`.
- `hooks.allowedAgentIds` is unrestricted.
- Requests can set `sessionKey`, especially without `hooks.allowedSessionKeyPrefixes`.

See [Hook session and agent policy](/gateway/config-hooks#hook-session-and-agent-policy).

### Sandbox/tools

- Docker sandbox settings exist but sandbox mode is off.
- `gateway.nodes.commands.deny` has unknown entries or patterns. It matches exact command names only.
- `gateway.nodes.commands.allow` enables dangerous node commands.
- An agent's tool profile overrides `tools.profile="minimal"`.
- Write and edit tools are disabled, but `exec` can still change files.
- Open DMs or groups can use exec or file tools without a sandbox or workspace limit.
- Plugin tools are reachable through a permissive tool policy, including `tools.alsoAllow: ["group:plugins"]`.

### Sandbox browser

- The browser uses Docker `bridge` networking without `sandbox.browser.cdpSourceRange`.
- The sandbox uses `host` or `container:*` networking.
- A browser container is out of date. Run `openclaw sandbox recreate --browser --all`.

### Network/discovery

- `gateway.allowRealIpFallback=true`: clients can fake their address if a proxy is misconfigured.
- `discovery.mdns.mode="full"`: mDNS leaks metadata.
- `gateway.auth.mode="none"`: the HTTP API (`/tools/invoke` and enabled `/v1/*` endpoints) needs no secret.
- Tailscale Serve or Funnel counts as remote exposure, even with a loopback bind.

### Plugins/channels

- npm plugin or hook installs are not pinned, lack integrity data, or differ from the installed version.
- Channel allowlists use names, emails, or tags that people can change, instead of stable IDs.

If the audit reports that a file changed during a scan, run it again when edits finish.

### Dangerous flags

`config.insecure_or_dangerous_flags` lists every enabled override that starts with `dangerous` or `dangerously`. See
[Security](/gateway/security) for the full list.

## SecretRef behavior

If a reference cannot be resolved, the audit continues and reports it under `secretDiagnostics`. Secrets that are
stored as references, such as `${VAR}`, are not reported as plaintext.

## Suppressions

Accept a known finding with `security.audit.suppressions`. `checkId` must match exactly. `titleIncludes` and
`detailIncludes` narrow it by text, ignoring case:

```json
{
  "security": {
    "audit": {
      "suppressions": [
        {
          "checkId": "plugins.tools_reachable_permissive_policy",
          "detailIncludes": "Enabled extension plugins: example-plugin",
          "reason": "trusted local operator plugin"
        }
      ]
    }
  }
}
```

JSON output lists them under `suppressedFindings`, and the audit always shows
`security.audit.suppressions.active`. Each dangerous flag is a separate finding, so use `detailIncludes` to accept
only one.

An agent with exec access can change suppressions. Your exec approval policy is the only guard.

## JSON output

```bash
openclaw security audit --json | jq '.summary'
openclaw security audit --deep --json | jq '.findings[] | select(.severity=="critical") | .checkId'
openclaw security audit --fix --json | jq '{fix: .fix.ok, summary: .report.summary}'
```

If a fix fails unexpectedly, the command exits with `1` before the audit, and `--json` prints a
[JSON failure](/cli#json-failures). Run `openclaw security audit` to see the current state.

<a id="what-fix-changes" />

## What `--fix` changes

- Changes `groupPolicy="open"` to `"allowlist"`, including for accounts, groups, and topics. For WhatsApp, it fills `groupAllowFrom` from your stored `allowFrom` list when you have not set one.
- Restricts permissions on state, config, included config files, credentials, and agent databases, with `chmod` or Windows `icacls`.

If your config is invalid, it fixes only permissions. Correct the config and run it again. It skips an `agentDir`
outside the state directory when that directory is a symlink or others can write to it; `--fix --json` shows why.

It does **not** rotate tokens or keys, disable tools, change how the Gateway is exposed, or remove plugins and
skills.

## Related

- [CLI reference](/cli)
- [Security audit](/gateway/security)
