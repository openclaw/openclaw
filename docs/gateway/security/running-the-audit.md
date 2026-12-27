---
summary: "What `openclaw security audit` inspects and the order to fix its findings in"
read_when:
  - You changed config and want to know whether you drifted from safe defaults
  - You are about to expose a network surface
  - You have audit findings and need a triage order
title: "Running the security audit"
sidebarTitle: "Running the audit"
---

## `openclaw security audit`

Run this after any config change or before exposing network surfaces:

```bash
openclaw security audit
openclaw security audit --deep    # attempts a live Gateway check
openclaw security audit --fix     # apply safe remediations
openclaw security audit --json
```

`--fix` changes open group policies to allowlists and tightens permissions on state, config, and include files (`600` for files, `700` for directories, or an ACL reset on Windows).

When `gateway.bind` is unset on a local Gateway, the audit and Doctor show what the default **would be in the environment running the command**: `auto` (all interfaces) in a detected container, or `loopback` on a host or with Tailscale Serve/Funnel. They do not know the running listener from that default. A `--bind` startup flag or a different runtime environment can change it, such as when you audit a mounted container config from the host. Findings that depend on the inferred listener are conditional warnings, not critical findings. Explicit bind settings are evaluated as configured, and remote-mode checks retain the loopback fallback rather than using the CLI environment.

### What the audit checks (high level)

- **Inbound access:** can strangers trigger the bot through DMs or groups?
- **Tool damage:** could an open room lead to shell, file, or network actions?
- **Cross-agent access:** can agents read or message each other's sessions? This is `info` for one person's agents, and `warn` when the setup suggests different trust levels.
- **Command execution:** unrestricted exec, automatic skill approval, interpreters allowed without `strictInlineEval`, or shell access where file tools are denied. `security="full"` is the default for a trusted operator. It is a warning, not a bug.
- **Network exposure:** bind, auth, weak tokens, and Tailscale Serve or Funnel.
- **Browser control:** remote nodes, relay ports, and remote CDP endpoints.
- **Files:** permissions, symlinks, config includes, and synced folders.
- **Plugins:** loading without an allowlist.
- **Settings that do nothing:** sandbox settings while the sandbox is off, `tools.exec.host="sandbox"` without a sandbox, or `gateway.nodes.commands.deny` entries that are not exact command names such as `system.run`.

Each finding has a `checkId`, such as `gateway.bind_no_auth`. Look it up in [Security audit checks](/gateway/security/audit-checks) for its severity and fix.

### Priority order when triaging findings

1. Anything "open" + tools enabled: lock down DMs/groups first (pairing/allowlists), then tighten tool policy/sandboxing.
2. Public network exposure (LAN bind, Funnel, missing auth): fix immediately.
3. Browser control remote exposure: treat like operator access (tailnet-only, pair nodes deliberately, no public exposure).
4. Permissions: state/config/credentials/auth must not be group/world-readable.
5. Plugins: load only what you explicitly trust.
