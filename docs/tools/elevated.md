---
summary: "Elevated exec mode: run commands outside the sandbox from a sandboxed agent"
read_when:
  - Adjusting elevated mode defaults, allowlists, or slash command behavior
  - Understanding how sandboxed agents can access the host
title: "Elevated mode"
---

A sandboxed agent runs its `exec` commands inside the sandbox. **Elevated mode** lets it run commands outside
the sandbox instead, with your approval rules. It cannot bypass a sandbox that the session creator's role
requires.

<Info>
  Elevated mode only changes behavior when the agent is **sandboxed**. For unsandboxed agents, exec already runs on the host.
</Info>

## Directives

Control elevated mode per-session with slash commands:

| Directive        | What it does                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `/elevated on`   | Run outside the sandbox, with the configured approvals                                    |
| `/elevated ask`  | Same as `on` (alias)                                                                      |
| `/elevated full` | Run outside the sandbox, and skip approvals if your exec policy already allows everything |
| `/elevated off`  | Return to sandbox-confined execution                                                      |

Also available as `/elev on|off|ask|full`.

Send `/elevated` with no argument to see the current level.

## How it works

<Steps>
  <Step title="Check availability">
    Elevated must be enabled in config and the sender must be on the allowlist:

    ```json5
    {
      tools: {
        elevated: {
          enabled: true,
          allowFrom: {
            discord: ["user-id-123"],
            whatsapp: ["+15555550123"],
          },
        },
      },
    }
    ```

  </Step>

  <Step title="Set the level">
    Send a directive-only message to set the session default:

    ```text
    /elevated full
    ```

    Or use it inline (applies to that message only):

    ```text
    /elevated on run the deployment script
    ```

  </Step>

  <Step title="Commands run outside the sandbox">
    Commands run on the Gateway, or on a `node` when that is the configured or session exec target.
    `/elevated full` skips approvals only when the effective policy is security `full` and ask `off`.
    Otherwise your normal approval rules apply.
  </Step>
</Steps>

## Resolution order

1. **Inline directive** on the message (applies only to that message)
2. **Session override** (set by sending a directive-only message)
3. **Global default** (`agents.defaults.elevatedDefault` in config)

## Availability and allowlists

- **Global gate**: `tools.elevated.enabled` (enabled unless set to `false`)
- **Sender allowlist**: `tools.elevated.allowFrom` with per-channel lists
- **Per-agent gate**: `agents.entries.*.tools.elevated.enabled` (enabled unless set to `false`; cannot override a disabled global gate)
- **Per-agent allowlist**: `agents.entries.*.tools.elevated.allowFrom` (when set, adds a second sender check using the same channel rules)

All gates must pass. At either allowlist scope, a missing channel entry can use a fallback
provided by that channel plugin. An explicitly empty channel list denies access.

Allowlist entry formats:

| Prefix                  | Matches                         |
| ----------------------- | ------------------------------- |
| (none)                  | Sender ID, E.164, or From field |
| `name:`                 | Sender display name             |
| `username:`             | Sender username                 |
| `tag:`                  | Sender tag                      |
| `id:`, `from:`, `e164:` | Explicit identity targeting     |

## What elevated does not control

- **Tool policy**: if `exec` is denied by tool policy, elevated cannot override it.
- **Required role sandboxing**: if the authenticated session creator's operator role required a sandbox, elevated mode cannot run commands on the Gateway or a node.
- **Host selection**: elevated uses the configured exec target. It does not let the agent choose any host.
- **Separate from `/exec`**: the `/exec` directive adjusts per-session exec defaults (host, security, ask, node) for authorized senders and does not require elevated mode.

<Note>
  The `!` chat command (alias `/bash`) needs both `tools.elevated` and `commands.bash: true` (see [Slash commands](/tools/slash-commands)). If you disable elevated, `!` stops working too.
</Note>

## Related

<CardGroup cols={2}>
  <Card title="Exec tool" href="/tools/exec" icon="terminal">
    Shell command execution from the agent.
  </Card>
  <Card title="Exec approvals" href="/tools/exec-approvals" icon="shield">
    Approval and allowlist system for `exec`.
  </Card>
  <Card title="Sandboxing" href="/gateway/sandboxing" icon="box">
    Gateway-level sandbox configuration.
  </Card>
  <Card title="Sandbox vs Tool Policy vs Elevated" href="/gateway/sandbox-vs-tool-policy-vs-elevated" icon="scale-balanced">
    How the three gates compose during a tool call.
  </Card>
  <Card title="Multi-agent sandbox and tools" href="/tools/multi-agent-sandbox-tools" icon="shield">
    Per-agent sandbox and tool limits.
  </Card>
  <Card title="Thinking levels" href="/tools/thinking" icon="brain">
    The reasoning budget an elevated run uses.
  </Card>
</CardGroup>
