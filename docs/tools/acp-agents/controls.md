---
summary: "Session target resolution and the full /acp command and runtime option reference"
title: "ACP agents controls"
read_when:
  - Operating /acp commands from chat
  - You need the /acp command reference
  - You need the runtime option mapping for a backend
---

## Session target resolution

Most `/acp` actions accept an optional target: a session key, session id, or session
label. OpenClaw looks in this order:

1. The target you give (or `--session` for `/acp steer`), tried as key, then id, then label.
2. The session bound to this conversation or thread.
3. The current session.

If none matches, you get `Unable to resolve session target: ...`.

### Session owner and harness

The OpenClaw agent that owns a session is separate from the harness it runs: a session
owned by `work` can run the `claude` harness. `/acp spawn` and `sessions_spawn` keep the
session under the requesting agent, unless the harness name is itself a configured agent.

## ACP controls

| Command              | What it does                                              | Example                                                       |
| -------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| `/acp spawn`         | Create ACP session; optional current bind or thread bind. | `/acp spawn codex --bind here --cwd /repo`                    |
| `/acp cancel`        | Stop the turn and waiting messages for target session.    | `/acp cancel agent:codex:acp:<uuid>`                          |
| `/acp steer`         | Queue an instruction to run after the in-flight turn.     | `/acp steer --session support inbox prioritize failing tests` |
| `/acp close`         | Close session and unbind thread targets.                  | `/acp close`                                                  |
| `/acp status`        | Show backend, mode, state, runtime options, capabilities. | `/acp status`                                                 |
| `/acp set-mode`      | Set the harness mode.                                     | `/acp set-mode plan`                                          |
| `/acp set`           | Generic runtime config option write.                      | `/acp set model openai/gpt-5.4`                               |
| `/acp cwd`           | Set runtime working directory override.                   | `/acp cwd /Users/user/Projects/repo`                          |
| `/acp permissions`   | Set approval policy profile.                              | `/acp permissions strict`                                     |
| `/acp timeout`       | Set runtime timeout (seconds).                            | `/acp timeout 120`                                            |
| `/acp model`         | Set runtime model override.                               | `/acp model anthropic/claude-opus-4-6`                        |
| `/acp reset-options` | Remove session runtime option overrides.                  | `/acp reset-options`                                          |
| `/acp sessions`      | List recent ACP sessions from store.                      | `/acp sessions`                                               |
| `/acp doctor`        | Backend health, capabilities, actionable fixes.           | `/acp doctor`                                                 |
| `/acp install`       | Print the install and enable steps.                       | `/acp install`                                                |

These commands need the owner on a channel, or `operator.admin` from a Gateway client.
Other authorized senders can use only `sessions`, `doctor`, `install`, and `help`, and
`/acp sessions` shows them only the current session.

- **`/acp cancel`** stops the current turn, its waiting messages, and its sub-agents. It also cancels a backend that is still working without an OpenClaw turn; channel `/stop` does not. It runs immediately, as do `/acp sessions` and `/acp help`. Other `/acp` actions wait for the running turn.
- **`/acp steer`** runs after the current turn finishes, in the same session. To redirect work in progress, run `/acp cancel` first, then send the new instruction.
- A backend that lacks a control returns an error.

### Runtime options mapping

| Command                      | Option               | Notes                                                                                                                   |
| ---------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `/acp model <id>`            | `model`              | Codex ACP accepts `openai/<model>`, with an optional reasoning suffix such as `openai/gpt-5.4/high`.                    |
| `/acp set thinking <level>`  | `thinking`           | Sent as the backend's own option: `thinking`, `effort`, `reasoning_effort`, or `thought_level`.                         |
| `/acp permissions <profile>` | `permissionProfile`  | Sent as the backend's own option, such as `approval_policy`, `permission_profile`, `permissions`, or `permission_mode`. |
| `/acp timeout <seconds>`     | `timeoutSeconds`     | Sent as the backend's own option, such as `timeout` or `timeout_seconds`.                                               |
| `/acp cwd <path>`            | `cwd`                | Applies to the next operation.                                                                                          |
| `/acp set <key> <value>`     | Any                  | `key=cwd` works like `/acp cwd`.                                                                                        |
| `/acp reset-options`         | Clears all overrides | Also works when an old directory or model stops the backend from starting.                                              |

- Changing the model can lower or remove the thinking level, if the new model does not support it.
- Unsupported models are rejected before your prompt is sent.
- With Cursor, use an advertised model ID, or a selector that matches exactly one variant. Unknown or ambiguous names fail.

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents runbook](/tools/acp-agents/runbook)
- [ACP agents setup](/tools/acp-agents-setup)
