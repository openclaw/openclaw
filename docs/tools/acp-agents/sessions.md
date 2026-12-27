---
summary: "Start ACP sessions from sessions_spawn or /acp spawn, with the parameter and mode reference"
title: "ACP agents sessions"
read_when:
  - You are starting an ACP session from an agent turn or from chat
  - You need the sessions_spawn parameter reference for runtime acp
  - You need the --bind and --thread mode tables
---

## Start ACP sessions

<Tabs>
  <Tab title="From sessions_spawn">
    An agent starts an ACP session with `runtime: "acp"`:

    ```json
    {
      "task": "Open the repo and summarize failing tests",
      "runtime": "acp",
      "agentId": "codex",
      "thread": true,
      "mode": "session"
    }
    ```

  </Tab>
  <Tab title="From /acp command">
    Your role must allow the OpenClaw agent.

    ```text
    /acp spawn codex --mode persistent --thread auto
    /acp spawn codex --mode oneshot --thread off
    /acp spawn codex --bind here
    /acp spawn codex --thread here
    ```

    Flags:

    - `--mode persistent|oneshot`
    - `--bind here|off`
    - `--thread auto|here|off`
    - `--cwd <absolute-path>`
    - `--label <name>`

    See [Slash commands](/tools/slash-commands).

  </Tab>
</Tabs>

### `sessions_spawn` parameters

<ParamField path="user" type="string">
  The `requester_profile.id` of another participant. The session then uses that person's permissions. This does not count as their approval. Omit it to keep the original requester.
</ParamField>

<ParamField path="task" type="string" required>
  Initial prompt sent to the ACP session.
</ParamField>
<ParamField path="runtime" type='"acp"' required>
  Must be `"acp"`. The default is `subagent`.
</ParamField>
<ParamField path="agentId" type="string">
  Harness id, or an OpenClaw agent configured for ACP. Defaults to `acp.defaultAgent`.
  A harness session belongs to the requesting agent. A configured agent owns its own
  sessions and delivers through its own channel account.
</ParamField>
<ParamField path="thread" type="boolean" default="false">
  Bind the session to a thread, on channels that support it.
</ParamField>
<ParamField path="mode" type='"run" | "session"' default="run">
  `"run"` is one-shot; `"session"` is persistent and requires `thread: true`.
  With `thread: true` and no `mode`, the session may be persistent.
</ParamField>
<ParamField path="cwd" type="string">
  Working directory. Defaults to the owning agent's workspace. If that directory is
  missing, the backend default is used; other access errors are returned.
</ParamField>
<ParamField path="label" type="string">
  Label shown for the session.
</ParamField>
<ParamField path="resumeSessionId" type="string">
  Resume an existing ACP session with its history. The session must have been recorded
  for the same backend and harness, and belong to the requester or a session it started.
  Unknown IDs are rejected.
</ParamField>
<ParamField path="streamTo" type='"parent"'>
  `"parent"` sends progress updates to the requesting session. To hide the assistant's
  commentary, set `streaming.progress.commentary=false`. Discord shows progress only with
  `streaming.mode: "progress"`. `acp.stream.tagVisibility` controls which status tags
  appear; `plan` is hidden by default.
</ParamField>

<ParamField path="runTimeoutSeconds" type="integer">
  Time limit for each ACP turn in seconds, 0 or greater. Omit it to use `agents.defaults.subagents.runTimeoutSeconds`
  (default `0`). A positive limit is capped at 24 hours and also applies to later turns in a
  persistent session until you change it. With `0`, the normal
  `agents.defaults.timeoutSeconds` limit still applies to ACP turns.
</ParamField>

Use `runTimeoutSeconds`. The tool rejects `timeoutSeconds`.

<ParamField path="model" type="string">
  Model for this session. Codex ACP accepts `openai/gpt-5.4`, or `openai/gpt-5.4/high` to
  also set reasoning effort. If omitted, OpenClaw uses the first of: the target agent's
  `subagents.model`, `agents.defaults.subagents.model`, the target agent's
  `model.primary`, then the harness default. An explicit model fails if the harness does
  not support model selection.
</ParamField>
<ParamField path="thinking" type="string">
  Thinking level. It overrides a reasoning suffix in `model`. For Codex ACP, `minimal`
  means low effort and `off` sends no effort setting. If omitted, OpenClaw uses the
  subagent thinking defaults, the target agent's `thinkingDefault`, then
  `params.thinking` for the model. Per-agent model settings override
  `agents.defaults.models`.
</ParamField>

## Spawn bind and thread modes

<Tabs>
  <Tab title="--bind here|off">
    | Mode   | Behavior                                                               |
    | ------ | ----------------------------------------------------------------------- |
    | `here` | Bind the current active conversation in place; fail if none is active. |
    | `off`  | Do not create a current-conversation binding.                          |

    `--bind` and `--thread` cannot be combined. Not every channel supports `--bind here`; see [supported bindings](/tools/acp-agents/bindings).

  </Tab>
  <Tab title="--thread auto|here|off">
    | Mode   | Behavior                                                                                            |
    | ------ | ------------------------------------------------------------------------------------------------- |
    | `auto` | In an active thread: bind that thread. Outside a thread: create/bind a child thread when supported. |
    | `here` | Require current active thread; fail if not in one.                                                  |
    | `off`  | No binding. Session starts unbound.                                                                 |

    On channels without threads, the default is `off`. On Discord and Telegram, `session.threadBindings.spawnSessions` must be `true` (the default).

  </Tab>
</Tabs>

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents bindings](/tools/acp-agents/bindings)
- [Sub-agents](/tools/subagents)
