---
summary: "Symptom, likely cause, and fix for ACP backend, plugin wiring, and delivery failures"
title: "ACP agents troubleshooting"
read_when:
  - Troubleshooting ACP backend, plugin wiring, or completion delivery
  - You hit an ACP error message and need the fix
  - An ACP session stalls, fails early, or leaks internal context
---

## Troubleshooting

| Symptom                                                                                   | Likely cause                                                            | Fix                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACP runtime backend is not configured`                                                   | Plugin missing, disabled, or blocked.                                   | Install and enable `acpx`, include it in `plugins.allow` if you use that list, then run `/acp doctor`.                                                                                            |
| `ACP is disabled by policy (acp.enabled=false)`                                           | ACP globally disabled.                                                  | Set `acp.enabled=true`.                                                                                                                                                                           |
| `ACP dispatch is disabled by policy (acp.dispatch.enabled=false)`                         | Automatic dispatch from normal thread messages disabled.                | Set `acp.dispatch.enabled=true` to resume automatic thread routing; explicit `sessions_spawn({ runtime: "acp" })` calls still work.                                                               |
| `ACP agent "<id>" is not allowed by policy`                                               | Agent not in allowlist.                                                 | Use allowed `agentId` or update `acp.allowedAgents`.                                                                                                                                              |
| `/acp doctor` reports backend not ready right after startup                               | Plugin missing, disabled, or blocked, or its command is unavailable.    | Fix the reported install or policy error and rerun `/acp doctor`.                                                                                                                                 |
| Harness command not found                                                                 | CLI or adapter not installed, or the first `npx` download failed.       | Install it on the Gateway host, or set the agent command in the acpx config.                                                                                                                      |
| Model-not-found from the harness                                                          | Model id is valid for another provider/harness but not this ACP target. | Use a model listed by that harness, configure the model in the harness, or omit the override.                                                                                                     |
| Claude Code works in the terminal, but ACP reports `Authentication required`              | Proxy settings are only in Claude Code's user settings file.            | Supply the proxy variables to the Claude adapter. See [Agent process environment](/tools/acp-agents-setup#agent-process-environment).                                                             |
| Vendor auth error from the harness                                                        | OpenClaw is healthy, but the target CLI/provider is not logged in.      | Log in or provide the required provider key on the Gateway host environment.                                                                                                                      |
| `Unable to resolve session target: ...`                                                   | Bad key/id/label token.                                                 | Run `/acp sessions`, copy exact key/label, retry.                                                                                                                                                 |
| `--bind here requires running /acp spawn inside an active ... conversation`               | `--bind here` used without an active bindable conversation.             | Move to the target chat/channel and retry, or use unbound spawn.                                                                                                                                  |
| `Conversation bindings are unavailable for <channel>.`                                    | Adapter lacks current-conversation ACP binding capability.              | Use `/acp spawn ... --thread ...` where supported, configure top-level `bindings[]`, or move to a supported channel.                                                                              |
| `--thread here requires running /acp spawn inside an active ... thread`                   | `--thread here` used outside a thread context.                          | Move to target thread or use `--thread auto`/`off`.                                                                                                                                               |
| `Only <user-id> can rebind this channel/conversation/thread.`                             | Another user owns the active binding target.                            | Rebind as owner or use a different conversation or thread.                                                                                                                                        |
| `Thread bindings are unavailable for <channel>.`                                          | Adapter lacks thread binding capability.                                | Use `--thread off` or move to supported adapter/channel.                                                                                                                                          |
| `Sandboxed sessions cannot spawn ACP sessions ...`                                        | ACP runtime is host-side; requester session is sandboxed.               | Use `runtime="subagent"` from sandboxed sessions, or run ACP spawn from a non-sandboxed session.                                                                                                  |
| `sessions_spawn sandbox="require" is unsupported for runtime="acp" ...`                   | `sandbox="require"` requested for ACP runtime.                          | Use `runtime="subagent"` for required sandboxing, or use ACP with `sandbox="inherit"` from a non-sandboxed session.                                                                               |
| `ACP agents use their own permissions and require Full access.`                           | The requester has `read-only`, `guarded`, or `workspace` permissions.   | Use `runtime="subagent"`, or choose **Full access** explicitly.                                                                                                                                   |
| `Cannot apply --model ... did not advertise model support`                                | The harness does not support model selection.                           | Choose another harness, or set the model in the harness itself.                                                                                                                                   |
| Missing ACP metadata for bound session                                                    | Stale/deleted ACP session metadata.                                     | Detach with `/session unbind`, then recreate with `/acp spawn --bind here` or `/acp spawn --thread here`.                                                                                         |
| ACP input request is declined or cancelled                                                | The form or URL is invalid or too large, or the turn ended.             | Read the reason shown and retry while the turn is still running.                                                                                                                                  |
| `PermissionPromptUnavailableError: Permission prompt unavailable in non-interactive mode` | A write or command needed approval, but no one could be asked.          | Run the turn from a chat that supports approvals. Use `permissionMode=approve-all` only if you want no prompts. See [Permission configuration](/tools/acp-agents-setup#permission-configuration). |
| ACP session fails early with little output                                                | A permission prompt was blocked.                                        | Look for `AcpRuntimeError` in the Gateway log. Use a client that supports approvals, or set `nonInteractivePermissions=deny` to continue without the action.                                      |
| ACP session stalls indefinitely after completing work                                     | The harness finished but did not report completion.                     | Run `/acp close`, then update OpenClaw.                                                                                                                                                           |
| Harness sees `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>`                                      | Internal text reached the harness.                                      | Update OpenClaw and retry.                                                                                                                                                                        |

<Note>
`Command blocked by PreToolUse hook: Native hook relay unavailable` comes from
native Codex, not ACP. Start a fresh session with `/new` or `/reset`. If it returns,
restart the Gateway. See
[Codex harness troubleshooting](/plugins/codex-harness/troubleshooting).
</Note>

If a warning says tool actions may have already run, check their results before
retrying.

## Oversized harness messages

acpx limits each message from a harness to 64 MiB. If a run fails with
`ACP_MESSAGE_TOO_LARGE` or `ACP message exceeded ACPX_MAX_ACP_MESSAGE_BYTES`, reduce the
output, or set `ACPX_MAX_ACP_MESSAGE_BYTES` in the Gateway environment to a larger byte
count and restart the Gateway. `0` removes the limit.

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents setup](/tools/acp-agents-setup)
- [ACP agents controls](/tools/acp-agents/controls)
