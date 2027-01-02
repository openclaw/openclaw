---
summary: "Dynamic tool timeout order, turn execution budgets, and local settlement"
read_when:
  - You need the dynamic tool timeout order
  - You are changing the turn execution budget
  - You are debugging a turn that never settles
title: "Codex timeouts and turn settlement"
sidebarTitle: "Timeouts"
---

How long a Codex turn and its tools can run, and what happens when time runs out. Part of the [Codex harness](/plugins/codex-harness) guide.

## Timeouts

| What                        | Limit                                                                      |
| --------------------------- | -------------------------------------------------------------------------- |
| Turn                        | `agents.defaults.timeoutSeconds`: 48 hours by default. `0` means unlimited |
| `/btw` side question        | 10 minutes                                                                 |
| App-server control request  | `appServer.requestTimeoutMs`: 60 seconds by default                        |
| Shared app-server startup   | 10 times `requestTimeoutMs`: 10 minutes by default                         |
| OpenClaw tool call          | See [Tool timeouts](#tool-timeouts)                                        |
| Saving results after a turn | 2 minutes                                                                  |

### Tool timeouts

For an OpenClaw tool, the first available value applies:

1. The call's `timeoutMs`. For `browser`, plus 30 seconds.
2. The call's `timeoutSeconds`, plus 30 seconds.
3. For `image_generate`: `agents.defaults.mediaModels.image.timeoutMs`, otherwise 120 seconds.
4. For `view_image` through OpenClaw: the `timeoutSeconds` of the selected `tools.media.models[]` entry, otherwise 60 seconds.
5. For `message`: 600 seconds.
6. Otherwise 90 seconds.

The maximum is 600 seconds (`600000` ms). These tools have their own limits:

| Tool                                          | Limit                                                                                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents_wait`, `ask_user`, `secrets` requests | Their own wait, plus 30 seconds                                                                                                                                    |
| Delegated `openclaw`                          | 930 seconds (`930000` ms), which includes 10 minutes for approval. The model can't change it                                                                       |
| `github_publish`                              | 210 seconds for `upload_evidence`, 630 seconds for other actions                                                                                                   |
| Crabbox                                       | 20 minutes to create, 10 minutes to shut down, and the command's own limit for remote commands, plus preparation and 30 seconds                                    |
| `exec` without a per-call timeout             | Gateway and sandbox calls get at least 90 seconds. Allow the command timeout (default 1800 seconds) or time to yield a handle, plus 30 seconds.                    |
| `node_exec`                                   | `timeoutSeconds`, otherwise the exec tool's default (1800 seconds). `0` turns off the command timer. Approval in the [Mac app](/platforms/mac/xpc) gets extra time |
| `autoreview`                                  | The time left in the parent turn. In `/btw`, the ten-minute limit                                                                                                  |

Gateway and paired-device commands with no per-call timeout get time for each bounded preparation, automatic review, approval, and execution phase as it starts. Ordinary preparation still has the 90-second stall cutoff. Repeated requests for the same running call share its active deadline.

When a tool times out, Codex gets an error and the turn continues. Stop and the turn limit still end any tool.

### Session catalog reads

If the session list times out, the sidebar keeps showing the last list and OpenClaw tries again. A timeout doesn't mean that native work stopped.

### Turn execution and settlement

Progress doesn't extend the turn limit. An unlimited turn ends only when Codex finishes or fails, or when you use Stop. A quiet turn isn't treated as finished or failed.

- If Codex finished but OpenClaw can't save everything within two minutes, you still get the complete final answer. Without a complete answer, the turn counts as timed out.
- If Stop can't confirm that Codex stopped, check the original work before you repeat a tool with side effects.
- OpenClaw retries a failed turn once, only on local stdio and only if nothing was sent or changed. Otherwise it reports the failure. Check the current state before you retry.

These settings are retired: `appServer.turnCompletionIdleTimeoutMs`, `appServer.turnAssistantCompletionIdleTimeoutMs`, and `appServer.postToolRawAssistantCompletionIdleTimeoutMs`. `openclaw doctor --fix` removes them and doesn't convert them to a turn limit.
