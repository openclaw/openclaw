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
- **20th identical call in a row:** OpenClaw blocks the call. By default, if every
  call in the batch is blocked, the turn ends with `tool_repeat_limit`:
  `OpenClaw stopped this turn: the model called <tool> with the same arguments 20 times in a row. Send a new message to continue.`

A different call or a new message from you resets the count. Calls to an unavailable tool
count by name only, even when the arguments change. For `exec`, changing only the display
`title` or `description` usually does not reset the count.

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

`recoveryAttempts` applies to in-process embedded turns, including those run by
the Gateway and `openclaw agent --local`. Worker-hosted turns honor `enabled` but
ignore `recoveryAttempts`. With the guard on, a worker ends the turn with
`tool_repeat_limit` when every call in a batch is blocked.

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
            recoveryAttempts: 1,
          },
        },
      },
    },
  },
}
```

Each per-agent field overrides the matching global field.

| Field              | Type             | Default | Effect                                                               |
| ------------------ | ---------------- | ------- | -------------------------------------------------------------------- |
| `enabled`          | boolean          | `true`  | Set `false` to turn the tool repeat guard off.                       |
| `recoveryAttempts` | integer (0 to 2) | `0`     | Extra model requests per user message for in-process embedded turns. |

Set `recoveryAttempts: 1` to give the model a chance to answer from earlier results
when the guard blocks every call in a batch.
Blocked calls still do not run. Each assistant response uses at most one attempt,
even if it contains several blocked calls. Retries and compaction share the same
budget. A new user message starts a fresh budget. If the model repeats the call
after spending the budget, the turn stops. Extra requests can add cost and delay.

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
