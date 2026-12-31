---
summary: "How ACP output is delivered for interactive and parent-owned sessions, and the sandbox boundary"
title: "ACP agents delivery model"
read_when:
  - Troubleshooting ACP completion delivery or agent-to-agent loops
  - You are resuming an existing ACP session
  - You need the ACP sandbox security boundary
---

## Delivery model

An ACP session is either interactive, in a chat you can see, or background work for another agent. Output goes to a different place for each.

<AccordionGroup>
  <Accordion title="Interactive ACP sessions">
    A session is interactive when you start it with `/acp spawn ... --bind here` or
    `--thread ...`, or configure it with `bindings[].type="acp"`. Messages in the bound
    conversation go to the harness, and its output returns to the same place. Attachments
    are sent only when the harness supports them.

    A session another agent starts with `sessions_spawn` and `thread: true` answers in
    its thread when you write there, questions included. Work its parent sends it still
    reports back to the parent.

    With `acp.stream.deliveryMode: "live"`, WebChat shows output while the turn runs.

    When the agent asks for structured input, OpenClaw shows up to three questions at a
    time, with up to four choices each. URL requests show the full address with
    **Continue** and **Decline**; OpenClaw does not open it. Answers to secret fields are
    not stored. Unsupported requests are declined with an explanation.

  </Accordion>
  <Accordion title="Parent-owned one-shot ACP sessions">
    `sessions_spawn({ runtime: "acp", mode: "run" })` starts background work, like a
    sub-agent:

    - The result goes back to the parent, which writes the reply you see.
    - If the harness can load or resume sessions, `sessions_send` to the same child key
      continues its conversation. Reset or deletion ends that.
    - The child reports back by itself. The parent should not chat with it as a peer.

  </Accordion>
  <Accordion title="sessions_send and A2A delivery">
    After `sessions_send` to a peer session, OpenClaw waits for the reply, lets the two
    sessions exchange a limited number of turns, and posts an announcement to the visible
    chat. It skips this for delegated work that already reports back to its parent.

    When a parent queues a new follow-up to its persistent ACP session or a completed
    one-shot session with `timeoutSeconds: 0`, it gets the result once when the turn
    finishes. If the send returns the reply inline, there is no second notice.

    An accepted result has two fields:

    | Field | Values |
    | --- | --- |
    | `targetDisposition` | `queued` or `steered` |
    | `delivery.status` | `pending` until the reply is returned; `skipped` when the result is already reported another way |

  </Accordion>
  <Accordion title="Resume an existing session">
    Use `resumeSessionId` to continue a previous ACP session with its history, for
    example one you started in the CLI on this host, or one that a restart interrupted.

    ```json
    {
      "task": "Continue where we left off - fix the remaining test failures",
      "runtime": "acp",
      "agentId": "codex",
      "resumeSessionId": "<previous-session-id>"
    }
    ```

    - It works only with `runtime: "acp"`, as does `streamTo`.
    - The value is the harness's own session id on this host, not an OpenClaw session key.
    - `mode: "session"` still requires `thread: true`.
    - The agent must support `session/load` (Codex and Claude Code do).
    - If the id is not found, the spawn fails. It does not start a new session.

  </Accordion>
  <Accordion title="Post-deploy smoke test">
    Ask an agent to call `sessions_spawn` with `runtime: "acp"`, `agentId: "codex"`,
    `mode: "run"`, and the task `Reply with exactly LIVE-ACP-SPAWN-OK`. The spawn should be
    accepted with a `childSessionKey`, and the reply should come back.

  </Accordion>
</AccordionGroup>

## Sandbox compatibility

ACP sessions run on the host, **not** inside the OpenClaw sandbox.

<Warning>
**Security boundary:**

- The harness can read and write according to its own CLI permissions and the selected `cwd`.
- `tools.exec.mode` (including `deny`) does not apply to the harness.
- Harnesses load the project's own config from the session `cwd`. Claude reads `.claude/settings.json`, `.claude/settings.local.json` and `.mcp.json`; Codex reads `.codex/config.toml`. MCP servers and hooks declared there can run commands on the Gateway host, some as soon as the session opens, without an approval prompt from OpenClaw. **Starting an ACP session in a directory trusts its project config**, including a repository an agent just cloned.
- `acp.allowedAgents` limits which harnesses can start, not what they load.
- To stop an agent from starting ACP sessions, deny `exec` by name (`tools.deny: ["exec"]`) or set `acp.enabled: false`.
- Use `runtime: "subagent"` for sandbox-enforced OpenClaw-native work.

</Warning>

Limits:

- If the requester session is sandboxed, ACP spawns are blocked for both `sessions_spawn({ runtime: "acp" })` and `/acp spawn`.
- `sessions_spawn` with `runtime: "acp"` does not support `sandbox: "require"`.
- Sessions with `read-only`, `guarded`, or `workspace` [permissions](/gateway/permission-modes) cannot spawn ACP agents. Use `runtime: "subagent"`, or choose **Full access** explicitly.

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents sessions](/tools/acp-agents/sessions)
- [Sandboxing](/gateway/sandboxing)
