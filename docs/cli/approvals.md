---
summary: "CLI reference for `openclaw approvals` and `openclaw exec-policy`"
read_when:
  - You want to edit exec approvals from the CLI
  - You need to manage allowlists on gateway or node hosts
  - You need to list or resolve a pending approval without a chat surface
  - An agent cannot run commands and you need to distinguish tool access from approvals
title: "Approvals"
---

# `openclaw approvals`

View and edit the approval policy for shell commands, and answer pending approvals. Alias: `openclaw exec-approvals`.

See [Exec approvals](/tools/exec-approvals) for how approvals work.

## Common commands

```bash
openclaw approvals get
openclaw approvals get --node <id|name|ip>
openclaw approvals get --gateway
openclaw approvals pending
openclaw approvals resolve <id> <allow-once|allow-always|deny>
```

`get` shows the requested `tools.exec` policy, the host's approvals policy, and the effective result. The host policy is the one that is enforced. `get` does not include per-session overrides; run `/exec` in the session to see those.

### Choose the host

`get`, `set`, and `allowlist` act on one host:

| Target                  | Host                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| no flag                 | This machine.                                                                                            |
| `--gateway`             | The configured Gateway.                                                                                  |
| `--node <id\|name\|ip>` | A node. It must support `system.execApprovals.get/set` (macOS app, headless node, or Windows companion). |

They also accept `--url`, `--token`, `--timeout`, and `--json`.

If a Gateway is running on this machine, the CLI edits through it and needs `operator.admin`. When that fails, nothing is written directly. Update or stop the Gateway before you retry. After an uncertain save, run `openclaw approvals get --json` before you retry. If the policy changed since you read it, the save is rejected; reload it and apply your edit again.

## Pending approvals

List pending exec, plugin, and OpenClaw system-agent approvals from the Gateway:

```bash
openclaw approvals pending
openclaw approvals pending --json
```

Copy the complete ID from the `Full request text` block into `resolve`:

```bash
openclaw approvals resolve <id> allow-once
openclaw approvals resolve <id> allow-always
openclaw approvals resolve <id> deny --reason "Not expected during maintenance"
```

- `allow-always` applies only to the same command, arguments, and working directory.
- For an automation (cron) run, `allow-always` creates a [standing grant](#standing-grants). It lasts for `tools.exec.grantExpiryDays`, or until revoked if that is unset. Use `--expires-in-days <n>` to set another lifetime.
- `--reason` only appears in the CLI output. It is not saved.
- Repeating the same decision succeeds. A conflicting decision, or an expired or missing approval, exits non-zero.

`pending` and `resolve` always use the Gateway and accept `--url`, `--token`, and `--timeout`. They need the `operator.admin` scope, and `resolve` also needs `operator.approvals`. The standard CLI pairing has both. JSON entries include `id`, `summary`, `createdAtMs`, and `expiresAtMs`; `resolve` accepts these raw IDs too.

### Disable new permanent approvals

Set `allowAlways` to `false` in `defaults` or in one agent's entry. Existing grants and allowlists stay. Update both the Gateway and the node first; with an older Gateway, the node can reject even **Allow once**.

This example uses `jq` to change the Gateway default. Review the file before you apply it.

```bash
openclaw approvals get --gateway --json | jq -e '.file | objects | .defaults.allowAlways = false' > approvals.json
openclaw approvals set --gateway --file approvals.json
openclaw approvals get --gateway --json | jq '.file.defaults.allowAlways'
```

The last command should print `false`. Check agent-specific overrides as well. For a node, replace `--gateway` with `--node <id>`. See [permanent exec grants](/tools/exec-approvals#permanent-exec-grants-allowalways).

## Standing grants

List and revoke the grants that let automations run a command without asking:

```bash
openclaw approvals grants list
openclaw approvals grants list --json
openclaw approvals grants revoke <grant-id>
```

The list shows the automation, the exact command, the use count, and the expiry. After you revoke a grant, the next run asks again. Editing or deleting the automation also cancels its grants. See [Standing grants for automations](/tools/exec-approvals#standing-grants-for-automations).

## Reconcile legacy approvals after an update

When Doctor reports conflicting legacy exec approvals, inspect both policies locally:

```bash
openclaw approvals reconcile
openclaw approvals reconcile --json
```

The preview reports policy defaults, agent and allowlist counts, and whether policy
and socket settings match. It does not print socket credentials, agent names, or
command patterns, and it does not modify either policy. If local credential custody
needs repair, the policy comparison remains available and the socket comparison is
reported as unavailable. Run it with the same
`--profile` or `OPENCLAW_STATE_DIR` as the affected Gateway.

If the current SQLite policy is the intended policy, stop the Gateway and node
hosts for that state directory, then explicitly preserve it:

```bash
openclaw approvals reconcile --keep-current
openclaw doctor --fix
```

This action requires a valid current SQLite policy. It saves a verified, private
archive of the legacy JSON before removing the retired input under exclusive
maintenance ownership. It leaves the current policy unchanged. Ordinary Doctor
and update runs retain conflicting legacy input rather than silently selecting it.
On macOS, private archive creation requires the matching fs-safe native helper with
ACL inspection. If unavailable, the command preserves the source and reports recovery
guidance. Restore optional native dependencies or re-enable the helper as directed,
then start a fresh process and retry.
If you intend to change policy, review it and use `approvals set` after reconciliation.
Restart the Gateway after completing the repairs.

## Replace approvals from a file

`set` replaces the whole policy. It reads JSON or JSON5 from `--file` or `--stdin`.

```bash
openclaw approvals set --file ./exec-approvals.json
openclaw approvals set --stdin <<'EOF'
{ version: 1, defaults: { security: "full", ask: "off", askFallback: "full" } }
EOF
openclaw approvals set --node <id|name|ip> --file ./exec-approvals.json
openclaw approvals set --gateway --file ./exec-approvals.json
```

Windows companion nodes use their own format:

```bash
openclaw approvals set --node <id|name|ip> --stdin <<'EOF'
{
  defaultAction: "deny",
  rules: [{ pattern: "hostname", action: "allow" }]
}
EOF
```

`rules` is required and replaces the full list. `defaultAction` is optional. If the node reports its policy as disabled, enable it on that machine first. These nodes do not support `allowlist add` or `allowlist remove`.

## "Never prompt" / YOLO example

<Warning>
With this policy, agents run any command on the host without asking.
</Warning>

On the local machine, use the preset:

```bash
openclaw exec-policy preset yolo
```

For a Gateway, set the host policy, then the matching config on the Gateway host:

```bash
openclaw approvals set --gateway --stdin <<'EOF'
{
  version: 1,
  defaults: {
    security: "full",
    ask: "off",
    askFallback: "full"
  }
}
EOF
openclaw config set tools.exec.host gateway
openclaw config set tools.exec.mode full
```

Set `askFallback` explicitly, because it defaults to `deny`. Set `tools.exec.host` too: `auto` uses a sandbox when one is available.

For a node, use `--node <id|name|ip>` instead of `--gateway`, and set `tools.exec.host` to `node`.

## Allowlist helpers

```bash
openclaw approvals allowlist add "~/path/to/**/bin/rg"
openclaw approvals allowlist add --agent main --node <id|name|ip> "/usr/bin/uptime"
openclaw approvals allowlist add --agent "*" "/usr/bin/uname"

openclaw approvals allowlist remove "~/path/to/**/bin/rg"
```

`--agent <id>` limits the rule to one agent. The default is `"*"`, all agents.

A pattern matches the executable only, not its arguments. A pattern such as `"python3 safe.py"` therefore prints a warning. To restrict arguments, set [`argPattern`](/tools/exec-approvals#restricting-arguments-with-argpattern) with `openclaw approvals set`.

If `remove` finds the pattern only under other agents, it names them. Run it again with `--agent`.

## `openclaw exec-policy`

Check why an agent can or cannot run commands, or change the local policy and config together.

```bash
openclaw exec-policy show
openclaw exec-policy show --agent main
openclaw exec-policy show --session agent:main:main
openclaw exec-policy show --agent main --verbose
openclaw exec-policy show --agent main --json

openclaw exec-policy preset yolo
openclaw exec-policy preset cautious --json

openclaw exec-policy set --host gateway --security full --ask off --ask-fallback full --json
```

### Inspect terminal access

An agent needs two things to run commands: the `exec` tool and a command approval. `show` reports them separately, with a suggested next step. For example, `agents.entries.main.tools.profile: "messaging"` removes terminal tools even when `tools.profile` is `"full"`, and no approval setting brings them back.

| Flag              | Description                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`    | Agent to inspect. Needed when you have several.                                                                                               |
| `--session <key>` | Check the tools of an existing session through the Gateway. Accepts `--url`, `--port`, `--token`, `--password`, and `--timeout`.              |
| `--verbose`       | Add policy sources and the full approval tables.                                                                                              |
| `--json`          | Add `toolAccess` with `local` findings and, with `--session`, a `live` result. If no agent is selected, return `toolAccessSelectionRequired`. |

Read the result:

- **OFF** or **BLOCKED**: a policy excludes the terminal tools. **PARTIAL** means only some are excluded. If `alsoAllow` can fix it, the report gives the config path and tool names. Add them to the existing list.
- **UNVERIFIED**: local policy allows the tool, or the Gateway or session could not be checked. This does not prove that the tool works.
- **PREVIEW**: the session's tool list was fetched. It can be cached, and it does not prove that a tool will run. In JSON, `live.status: "verified"` means the same.

To be certain, run a command in the session. Approvals shown here are for the local host. For other hosts use `openclaw approvals get --gateway` or `--node`.

### Synchronize local command approvals

`preset` and `set` update `tools.exec.*` in the local config and the local approvals policy together. They do not change tool profiles, the Gateway host, or nodes.

| Command                      | Values                         |
| ---------------------------- | ------------------------------ |
| `preset <name>`              | `yolo`, `cautious`, `deny-all` |
| `set --host <host>`          | `auto`, `sandbox`, `gateway`   |
| `set --security <level>`     | `deny`, `allowlist`, `full`    |
| `set --ask <mode>`           | `off`, `on-miss`, `always`     |
| `set --ask-fallback <level>` | `deny`, `allowlist`, `full`    |

`set` changes only the flags you pass. `--host node` is rejected; use `openclaw approvals set --node <id|name|ip>`. All commands accept `--json`.

## Upgrade note

After you upgrade from `2026.7.1` or earlier, run `openclaw doctor --fix` if the update did not. It removes old generated grants that were not tied to a directory. Manual allowlist rules stay. Run the affected workflows again to approve them.

## Related

- [CLI reference](/cli)
- [Exec approvals](/tools/exec-approvals)
- [Nodes](/nodes)
