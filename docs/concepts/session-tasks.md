---
title: "Delegated session tasks"
summary: "Approve a fixed sequence of actions for a timer or another session to trigger once"
---

## Approve a task once

In a new Control UI conversation, the signed-in Gateway owner with admin access can ask
for a fixed task. For example, "In two minutes, check whether my paired laptop
advertises camera.list. Only if it does, reload the demo plugin." Review the exact
actions, trigger and expiry, then choose **Allow once** or **Deny**. Reloading
runs plugin code. Only approve a source you trust.

```json
{
  "action": "delegate",
  "steps": [
    { "action": "check_node", "node": "device-a", "command": "camera.list" },
    { "action": "reload_plugin", "pluginId": "demo" }
  ],
  "delayMs": 120000,
  "timeoutMs": 600000
}
```

- Use the `sessions` tool. Choose one to four steps. A failed step skips the rest.
  `check_node` checks a paired device ID against Gateway inventory, without invoking
  the command. A final `reload_plugin` requests a reload of one enabled external
  plugin, pinned to its source digest. Multi-plugin packages and broader reloads
  aren't supported. This doesn't approve new capabilities or restart the Gateway.
- For a manual handoff, **replace** `delayMs` with another visible same-agent
  dashboard's `sessionKey` and `expectedSessionId` from `sessions_list`. Share the
  returned `taskId` with that session. Any permitted turn there can call
  `sessions` with `action: "resume_task"` and just that ID. It gets an acceptance
  receipt, not the results, owner role or a choice of arguments. Sending a message
  alone does not trigger work.
- `timeoutMs` is the lifetime after approval (one hour maximum). The automatic delay
  must be positive and shorter. Approval waits at most 15 minutes or the requested
  lifetime, whichever is shorter.
- The original chat receives the result without a new model turn. Gateway logs
  record progress by task ID. Use `revoke_task` with the ID in the original
  owner chat to cancel just that task, or `/stop` there to stop pending work in
  the chat. Cancellation cannot undo a completed action. If delivery is interrupted,
  inspect the plugin before retrying.
- Pending grants do not survive a Gateway restart. Expiry, loss of authorization,
  session replacement or changed settings can also prevent execution or delivery.
  There is no automatic retry.
