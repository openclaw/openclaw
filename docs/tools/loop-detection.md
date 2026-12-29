---
summary: "How the tool repeat guard stops identical tool-call loops"
title: "Tool-loop detection"
read_when:
  - A user reports agents getting stuck repeating tool calls
  - You need to control repetitive-call protection
  - You are editing agent tool/runtime policies
  - You see a `tool_repeat_limit` stop
---

The tool repeat guard stops a model that calls the same tool with the same
arguments again and again. It is on by default.

<a id="repeated-tool-errors" />

## How it works

The guard counts how many times in a row the model calls the same tool with the same
arguments. Repeated calls count whether they succeed or fail.

- **3rd identical call in a row:** the call runs, and OpenClaw tells the model to change
  its approach.
- **20th identical call in a row:** OpenClaw blocks the call. By default, if the model made no other
  call, the turn ends with `tool_repeat_limit`:
  `OpenClaw stopped this turn: the model called <tool> with the same arguments 20 times in a row. Send a new message to continue.`

A different call or a new message from you resets the count. Calls to an unavailable tool
count by name only, even when the arguments change. For `exec`, changing only the display
`title` or `description` usually does not reset the count.

### Automatic recovery

Set `tools.loopDetection.recoveryAttempts` to `2` to give the model two chances to
finish instead of ending the turn. Recovery is off by default and can cost extra
model requests.

1. OpenClaw asks the model to check what already happened and try a different
   approach or answer with what it has.
2. If the guard stops it again, OpenClaw asks for an answer without more tools
   or an explanation of what's missing.

The blocked call stays blocked during recovery, even after a different call.
OpenClaw doesn't resend your message or replay the command. If the model hits the
limit again after the last attempt, the turn ends with `tool_repeat_limit`.
Stop cancels recovery. A new message from you resets the recovery budget.
Recovery instructions stay in the model's history until compaction so later
requests can reuse the same prompt. They don't appear in chat.

With recovery on, a channel can still show a live preview while it waits to send
an answer. For example, if OpenAI Responses doesn't mark text as a final answer,
OpenClaw waits to see whether a tool call follows before sending that text as a
separate message.

### Tools that repeat by design

Some tools poll or wait, so the guard skips them:

- `wait` (Code Mode)
- `process` with `poll`, `log` or `list`
- `agents_wait` and `subagents` with `list`
- `computer` with `screenshot` or `wait`

`sessions_yield` is **not** exempt.

A plugin tool can declare `repeatable: true`, or `repeatable: { actions: [...] }` to skip
only calls whose `action` argument is listed.

## Configuration

Global setting:

```json5
{
  tools: {
    loopDetection: {
      enabled: false, // turn the repeat guard off (default: on)
    },
  },
}
```

Per-agent override (optional, at `agents.entries.*.tools.loopDetection`):

```json5
{
  agents: {
    entries: {
      "safe-runner": {
        tools: {
          loopDetection: {
            enabled: true,
            recoveryAttempts: 2,
          },
        },
      },
    },
  },
}
```

Each per-agent field overrides the corresponding global field. Set
`recoveryAttempts: 0` on one agent to keep the guard but opt out of recovery.

| Field              | Type    | Default | Effect                                              |
| ------------------ | ------- | ------- | --------------------------------------------------- |
| `enabled`          | boolean | `true`  | Set `false` to disable both the guard and recovery. |
| `recoveryAttempts` | integer | `0`     | Allow 0, 1, or 2 recoveries per user message.       |

If your config still has older keys such as `warningThreshold`, `criticalThreshold`,
`detectors`, or `postCompactionGuard`, run `openclaw doctor --fix` to remove them.

## Logs

Each note and each stop writes a `tool loop:` diagnostic line and a `tool.loop`
diagnostic event with `detector=tool_repeat`. A note uses `action=warn`; a stop
uses `action=block`.

## Related

<CardGroup cols={2}>
  <Card title="Exec approvals" href="/tools/exec-approvals" icon="shield">
    Allow/deny policy for shell execution.
  </Card>
  <Card title="Thinking levels" href="/tools/thinking" icon="brain">
    Reasoning effort levels and provider-policy interaction.
  </Card>
  <Card title="Sub-agents" href="/tools/subagents" icon="users">
    Spawning isolated agents to bound runaway behavior.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-tools#tools-loopdetection" icon="gear">
    Full `tools.loopDetection` schema and merging semantics.
  </Card>
</CardGroup>
