---
summary: "The /codex command surface, Fast mode controls, and local thread inspection"
read_when:
  - You need the /codex command surface
  - You are comparing shared Fast mode with Codex fast mode
  - You are inspecting a bad Codex run
title: "Codex commands and diagnostics"
sidebarTitle: "Commands and diagnostics"
---

The `/codex` slash command, Fast mode, and ways to inspect a Codex run. Part of the [Codex harness](/plugins/codex-harness) guide.

## Commands and diagnostics

`/codex` works on any channel that supports OpenClaw text commands. An owner or an `operator.admin` Gateway client can use everything. Other authorized senders can use only help, model listings, and read-only views of their own conversation's binding, model, permissions, Fast mode, and goal.

| Command                                                                            | Result                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/codex status`                                                                    | Shows app-server connectivity, models, account, rate limits, MCP servers, and skills.                                                                                                             |
| `/codex models`                                                                    | Lists live app-server models.                                                                                                                                                                     |
| `/codex account`                                                                   | Shows account and rate limits for the selected connection. Native Codex accounts are separate from OpenClaw profiles, even with the same email address.                                           |
| `/codex mcp`, `/codex skills`                                                      | Lists MCP server status, or skills.                                                                                                                                                               |
| `/codex threads [filter]`                                                          | Lists recent threads.                                                                                                                                                                             |
| `/codex resume <thread-id>`                                                        | Attaches this session to an existing thread.                                                                                                                                                      |
| `/codex bind [thread-id] [--cwd <path>] [--model <model>] [--provider <provider>]` | Attaches this chat. Without a thread ID, the next message creates a separate thread.                                                                                                              |
| `/codex binding`                                                                   | Describes the current binding.                                                                                                                                                                    |
| `/codex detach`, `/codex unbind`                                                   | Detaches it.                                                                                                                                                                                      |
| `/codex stop`, `/codex steer <text>`                                               | Stops or steers the active turn.                                                                                                                                                                  |
| `/codex goal [status\|set <objective>\|pause\|resume\|block\|complete\|clear]`     | Reads or updates the thread's native goal. Codex doesn't continue the goal by itself; use OpenClaw's [`/goal`](/tools/goal) for that.                                                             |
| `/codex model <model>`                                                             | Changes the model for this conversation.                                                                                                                                                          |
| `/codex fast [on\|off\|status]`                                                    | Changes the [native speed preference](#shared-fast-mode-and-codex-fast-mode).                                                                                                                     |
| `/codex permissions [default\|yolo\|status]`                                       | `default` (also `guardian`, `guarded`, or `approve`) selects `guarded`; it doesn't clear the session's permission mode. `yolo` selects full access and needs `operator.admin`, even for an owner. |
| `/codex compact`                                                                   | Compacts the session like `/compact`, and reports the new token count or why it was skipped.                                                                                                      |
| `/codex review`                                                                    | Reviews uncommitted changes. See [Native review](#native-review).                                                                                                                                 |
| `/codex plugins list`, `/codex plugins available`                                  | Lists configured plugins, or marketplace plugins for the workspace.                                                                                                                               |
| `/codex plugins install <plugin>@<marketplace>`                                    | Installs and authorizes one plugin.                                                                                                                                                               |
| `/codex plugins enable <name>`, `/codex plugins disable <name>`                    | Changes a plugin's saved policy.                                                                                                                                                                  |
| `/codex sessions --host <node> [filter]`                                           | Lists Codex CLI sessions on a paired node. Continue one here with `/codex resume <session-id> --host <node> --bind here`.                                                                         |
| `/codex computer-use [status\|install]`                                            | Checks or installs Computer Use.                                                                                                                                                                  |
| `/codex diagnostics [note]`                                                        | Asks, then sends [Codex feedback](/plugins/codex-harness/queue-and-feedback#codex-feedback-upload) for this thread.                                                                               |
| `/codex help`                                                                      | Lists the full command tree.                                                                                                                                                                      |

### Native review

- `/codex review --base <branch>` reviews changes against a branch.
- `/codex review --commit <sha>` reviews one commit. Use 7–40 hexadecimal characters.
- `/codex review <instructions>` reviews with your instructions.

Only an unquoted `--base` or `--commit` at the start selects a Git target. Quote unusual names, for example `--base "rachel's-fix"`. Codex uses the thread's checkout, which can differ from the Gateway's workspace. The reply confirms that the review started; it doesn't contain the findings.

### Attach a thread

- `/codex bind` without a thread ID copies recent visible messages from an existing Codex harness session. It doesn't copy that session's tools or instructions. Finish or stop running work first.
- The first `/codex resume` of a thread needs the local stdio app-server with the agent's own Codex home, and an idle thread. For threads in a shared user home or on another app-server, use [Codex supervision](/plugins/codex-supervision) or native Codex.
- A child thread controlled by a parent can't be attached. Continue it through its parent.
- If the thread's saved tools don't match the current harness tools, OpenClaw reports it and leaves the thread alone. Use `/new`, or continue the thread in native Codex.

If an OpenClaw-managed thread was deleted, the next turn starts a new one with the same model and provider. For a `/codex bind` conversation, OpenClaw resumes the same thread after an app-server restart. If the history is unavailable, rebind and resend. A turn with an unknown outcome is never repeated.

### Shared Fast mode and Codex fast mode

`/fast` sets the shared OpenClaw policy. `/codex fast` sets the preference of the attached native thread. Shared Fast mode wins when it is set; `appServer.serviceTier` and the native preference apply only when it isn't.

| Setting                                              | Tier sent to Codex                                      |
| ---------------------------------------------------- | ------------------------------------------------------- |
| `/fast on`                                           | `priority`                                              |
| `/fast off`                                          | `null`, which clears the OpenClaw tier                  |
| Shared Auto                                          | Decided for each model call                             |
| `/fast ultrafast`, or `fastModeDefault: "ultrafast"` | `ultrafast` when available, otherwise `priority`        |
| `/fast default`                                      | Clears the session setting; lower defaults still apply  |
| `/codex fast off`                                    | `flex` on later turns; doesn't change the shared policy |

When Codex disables `fast_mode`, OpenClaw sends Standard instead of `priority` for new and resumed chats, including when Ultrafast falls back to Fast. Your saved speed applies again when Fast becomes available. A managed `fast_mode` requirement overrides the local setting. Allowing Fast does not turn it on.

Ultrafast needs an explicit shared selection, a model whose authenticated catalog lists the tier, and `appServer.enableUltrafast` not set to `false`. Fast, Auto, and a native `serviceTier: "ultrafast"` never upgrade to it. `/codex fast status` and `/codex binding` show the preference, not the tier OpenAI used for a finished request.

### Report a problem

Start with `/diagnostics [note]` in the affected conversation. It creates a Gateway report and, for Codex sessions, asks before it sends Codex feedback. See [Diagnostics export](/gateway/diagnostics). Use `/codex diagnostics [note]` only for the Codex upload without the Gateway report.

### Verify tool access before a Codex turn

No command lists the exact tools a Codex turn will get. Before a pilot, check:

- the saved tool policy
- the target session's [`tools.effective` preview](/gateway/protocol/operator-methods#operator-helper-methods)
- `/codex status` for connectivity and MCP servers

The real turn can differ, because credentials, discovery, and restricted-turn policy apply when it starts. If you may run inference, run a pilot in an isolated test session and [inspect its thread](#inspect-codex-threads-locally). `/diagnostics` and `/codex diagnostics` are not offline checks: approving either sends thread logs to OpenAI.

### Inspect Codex threads locally

Open the native thread on the app-server host:

```bash
CODEX_HOME="/path/to/selected-native-home" codex resume <thread-id>
```

Find the ID with `/codex threads [filter]`, `/codex binding`, or a finished `/diagnostics` reply. By default `CODEX_HOME` is `codex-home` in the agent directory. With `homeScope: "user"` it is your own Codex home.
