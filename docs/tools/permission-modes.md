---
summary: "Permission modes for host exec, Codex Guardian approvals, and ACPX harness sessions"
read_when:
  - Choosing auto, ask, allowlist, full, or deny for command permissions
  - Configuring Codex Guardian-reviewed approvals through tools.exec.mode
  - Comparing OpenClaw exec approvals with ACPX harness permissions
title: "Permission modes"
---

`tools.exec.mode` decides which host commands an agent can run and when it must ask. It does not choose where commands run. That is [`tools.exec.host`](/tools/exec).

## Recommended default

Use `auto` for coding agents that need useful host access without a prompt for every new command:

```bash
openclaw config set tools.exec.mode auto
openclaw approvals get
openclaw gateway restart
```

`openclaw approvals get` shows the requested policy, the host policy, and the effective result. To check the effective policy again later, run `openclaw exec-policy show`.

## OpenClaw host exec modes

Each mode sets a `security` value (allowlist strictness) and an `ask` value (when to prompt):

| Mode        | security / ask          | Behavior                                                            | Use when                                               |
| ----------- | ----------------------- | ------------------------------------------------------------------- | ------------------------------------------------------ |
| `deny`      | `deny` / `off`          | Block OpenClaw host exec; ACP harnesses are separate (see below).   | The agent must not run host commands itself.           |
| `allowlist` | `allowlist` / `off`     | Run only allowlisted commands; silently deny misses.                | You have a known-safe command set.                     |
| `ask`       | `allowlist` / `on-miss` | Run allowlist matches; ask a human on misses.                       | A human should review every new command.               |
| `auto`      | `allowlist` / `on-miss` | Run allowlist matches; an automatic reviewer checks other commands. | Coding sessions need practical guarded access.         |
| `full`      | `full` / `off`          | Run host exec without ordinary policy prompts.                      | This trusted host should skip ordinary policy prompts. |

In `auto` mode, the reviewer can allow a low- or medium-risk command once, deny it with a reason, or ask you. If the review fails, OpenClaw asks you. Login and interactive shell wrappers always need your approval. See [Exec modes](/tools/exec#modes).

To limit exec for one provider or model, set `tools.byProvider["provider/model"].exec.mode`. See [per-model exec ceiling](/gateway/config-tools/tool-policy#per-model-exec-ceiling).

<Warning>
`tools.exec.mode` does not stop [ACP harnesses](/tools/acp-agents) started with `sessions_spawn`. Each one runs as its own process on the Gateway host, with its own permissions. To block those too, set `tools.deny: ["exec"]` or `acp.enabled: false`.
</Warning>

[`tools.exec.strictInlineEval`](/tools/exec#inline-eval-strictinlineeval) (default `false`) requires approval for inline code such as `python -c`, `node -e`, and `sed` programs, even when `tools.exec.mode` is `full`. It does not apply in full-permission sessions with effective `full`/`off` policy, or in permitted elevated-full execution. See [Session permission modes](/gateway/permission-modes) and [Elevated mode](/tools/elevated).

For the approvals file, allowlist format, safe bins, and forwarding, see [Exec approvals](/tools/exec-approvals).

## Codex Guardian mapping

In native Codex sessions, `tools.exec.mode: "auto"` uses Codex's Guardian review when your local Codex requirements allow it. Typical values:

| Codex field         | Typical value     |
| ------------------- | ----------------- |
| `approvalPolicy`    | `on-request`      |
| `approvalsReviewer` | `auto_review`     |
| `sandbox`           | `workspace-write` |

`auto` replaces any Codex sandbox and approval settings you configured. `deny` and `allowlist` block Codex local execution entirely. Use `full` only when you want no approvals.

For setup, see [Codex harness](/plugins/codex-harness).

## ACPX harness permissions

ACPX sessions cannot prompt in a terminal. With `approve-reads`, OpenClaw asks you about write and shell requests in chat. `nonInteractivePermissions` applies only when nobody can answer. Set these keys under `plugins.entries.acpx.config`:

| Setting                     | Values          | Meaning                                     |
| --------------------------- | --------------- | ------------------------------------------- |
| `permissionMode`            | `approve-reads` | Auto-approve reads only.                    |
| `permissionMode`            | `approve-all`   | Auto-approve writes and shell commands.     |
| `permissionMode`            | `deny-all`      | Deny all permission prompts.                |
| `nonInteractivePermissions` | `fail`          | Abort when no reviewer can answer a prompt. |
| `nonInteractivePermissions` | `deny`          | Deny when no reviewer can answer a prompt.  |

For example, to skip all ACPX prompts:

```bash
openclaw config set plugins.entries.acpx.config.permissionMode approve-all
openclaw config set plugins.entries.acpx.config.nonInteractivePermissions fail
```

With the default reload mode, the ACPX plugin picks up these changes automatically.

Native `acp-…` chat runtimes follow the chat's access instead. In a **Full access** chat, their tool requests run without an approval prompt. See [Permissions for native chat runtimes](/tools/acp-agents-setup#permissions-for-native-chat-runtimes).

For setup and failure modes, see [ACP agents setup](/tools/acp-agents-setup#permission-configuration).

## Choosing a mode

| Goal                                          | Configure                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| Block the agent's own host commands           | `tools.exec.mode: "deny"`                                                              |
| Also block ACP harness spawns                 | `tools.deny: ["exec"]`, or `acp.enabled: false`                                        |
| Let known-safe commands run only              | `tools.exec.mode: "allowlist"`                                                         |
| Ask a human for every new command shape       | `tools.exec.mode: "ask"`                                                               |
| Use Codex/OpenClaw auto-review before humans  | `tools.exec.mode: "auto"`                                                              |
| Skip ordinary host exec approval prompts      | `tools.exec.mode: "full"` plus matching host approvals, with `strictInlineEval: false` |
| Make non-interactive ACPX sessions write/exec | `plugins.entries.acpx.config.permissionMode: "approve-all"`                            |

If a command still prompts or fails after changing mode, inspect both layers:

```bash
openclaw approvals get
openclaw exec-policy show
```

Host exec normally uses the stricter of OpenClaw config and the host's approvals file. ACPX permissions and host exec approvals are independent, so changing one does not loosen the other.

## Related

- [Exec approvals](/tools/exec-approvals)
- [Codex harness](/plugins/codex-harness)
- [ACP agents setup](/tools/acp-agents-setup#permission-configuration)
