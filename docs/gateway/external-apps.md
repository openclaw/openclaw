---
summary: "How to connect external apps, scripts, dashboards, CI jobs, and IDE extensions"
title: "Gateway integrations for external apps"
sidebarTitle: "External apps"
doc-schema-version: 1
read_when:
  - You are building an external app, script, dashboard, CI job, or IDE extension that talks to OpenClaw
  - You are choosing between Gateway RPC and the Plugin SDK
  - You are integrating with Gateway agent runs, sessions, events, approvals, models, or tools
  - You are pairing a hosting controller with an external wake scheduler
---

External apps talk to OpenClaw through the Gateway protocol: a WebSocket connection with RPC methods and events. Use it from a script, dashboard, CI job, IDE extension, or any other process.

Code that runs inside OpenClaw is a plugin. Use the [Plugin SDK](/plugins/sdk-overview) for that, and do not import `openclaw/plugin-sdk/*` in an external app.

<a id="app-code-vs-plugin-code" />

## What is available today

| Surface                                                       | Use it for                                                        |
| ------------------------------------------------------------- | ----------------------------------------------------------------- |
| [Gateway client guide](/gateway/clients#install-the-packages) | npm packages, auth, reconnect, history, events, and approvals     |
| [Embedding guide](/gateway/embedding)                         | Running the Gateway as a child process of your app                |
| [Gateway protocol](/gateway/protocol)                         | The connect handshake, auth scopes, and protocol versions         |
| [RPC methods](/gateway/protocol/rpc-methods)                  | Methods for agents, sessions, tasks, models, tools, and approvals |
| [`openclaw agent`](/cli/agent)                                | One-shot agent runs from a script                                 |
| [`openclaw message`](/cli/message)                            | Sending messages or channel actions from a script                 |

## Recommended path

1. Run a Gateway and connect to it with the [Gateway client](/gateway/clients).
2. Start an agent run with the `agent` RPC, and get its result with `agent.wait`.
3. Use the `sessions.*` methods for conversations that last.
4. For a UI, subscribe to Gateway events and ignore event types you do not know.
5. Pin the OpenClaw version you test against, and recheck the RPC reference when you upgrade.

`agent.wait` returns `status: "pending"` while a turn is queued. A timeout without a final result means only that the wait ended, so wait again. `status: "error"` can mean that the run was cancelled; `stopReason: "superseded"` means a newer run in the session replaced it.

## Cooperative host suspension

Use this when your hosting platform freezes, snapshots, or replaces a running Gateway.

### Freeze an idle Gateway

1. Stop incoming traffic that your host controls. The Gateway does not store messages that arrive while it is suspended.
2. Call `gateway.suspend.prepare` with a unique `requestId`.
3. If it returns `busy`, keep the process running and retry after `retryAfterMs`.
4. If it returns `ready`, save the `suspensionId`, then freeze or snapshot the whole process tree and its files before `expiresAtMs`.
5. After the thaw, or if you give up, call `gateway.suspend.resume` with the `suspensionId`.

From a shell, use `openclaw gateway suspend` and `openclaw gateway resume <suspensionId>`.

`ready` covers only work that OpenClaw tracks. Channel connections, open plugin WebSockets, and other plugin work can still be active.

### Drain a busy Gateway before you replace it

<Warning>
Stopping the Gateway after a drain can abort running turns and end terminal commands. Terminal commands and scrollback are not recovered. See [Restart recovery](/gateway/restart-recovery#what-is-not-resumed).
</Warning>

1. Call `gateway.suspend.prepare` with `drain: true`. New work is refused while running work continues.
2. If it returns `draining`, poll `gateway.suspend.status` every `retryAfterMs` until it returns `ready`. Ready means that pending chat writes are saved, not that all runs finished.
3. Get `pid` and `processInstanceId` from `system.info` before you start the drain. Pass them to `gateway.suspend.handoff` with `commit: true`. Allow at least 30 seconds for the response; with `openclaw gateway call`, add `--timeout 30000`.
4. After `committed`, stop and replace the process with your service manager. You cannot resume a committed shutdown.

If the handoff is refused or the method is unknown, do not stop the process.

```bash
openclaw gateway call gateway.suspend.prepare \
  --params '{"requestId":"host-operation-1","terminalPolicy":"preserve","drain":true}' \
  --json
openclaw gateway call gateway.suspend.status \
  --params '{"suspensionId":"<suspension-id>"}' \
  --json
openclaw gateway resume '<suspension-id>'
```

### Methods

| Method                    | Scope            | Params                                                          | Result                                                                                             |
| ------------------------- | ---------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `gateway.suspend.prepare` | `operator.admin` | `requestId`, `terminalPolicy?`, `drain?`                        | `busy`, `draining`, or `ready`                                                                     |
| `gateway.suspend.status`  | `operator.read`  | `suspensionId`, `includeLifecycle?`                             | `running`, `draining`, or `ready`                                                                  |
| `gateway.suspend.resume`  | `operator.admin` | `suspensionId`                                                  | `{"ok":true,"status":"running","resumed":true}`. `resumed` is `false` when it was already resumed. |
| `gateway.suspend.handoff` | `operator.admin` | `suspensionId`, `target: { pid, processInstanceId }`, `commit?` | `committed` with `commit: true`, else `armed`                                                      |

| Param              | Default      | Description                                                                                                         |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------- |
| `requestId`        | -            | Your own ID for this operation, up to 128 characters. Repeat it to get the same suspension back.                    |
| `terminalPolicy`   | `"preserve"` | `"terminate"` does not count open terminals as active work. Neither value closes terminals during preparation.      |
| `drain`            | `false`      | `false` returns `busy` when any work is active. `true` refuses new work and waits for pending chat writes.          |
| `includeLifecycle` | `false`      | Adds `ownerId` (your `requestId`) and, while draining, `phase`: `draining`, `interrupting`, or `exiting`.           |
| `commit`           | -            | `true` starts the shutdown. Without it, the handoff only allows a `SIGTERM` that you send before the lease expires. |

Responses can include these fields:

| Field          | Description                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suspensionId` | ID for status, resume, and handoff.                                                                                                                                  |
| `expiresAtMs`  | When the suspension ends by itself.                                                                                                                                  |
| `retryAfterMs` | How long to wait before you call again.                                                                                                                              |
| `reason`       | Why it is busy: `active-work` or `gateway-draining`.                                                                                                                 |
| `activeCount`  | Amount of tracked work.                                                                                                                                              |
| `blockers`     | Active work as `{ kind, count, message }`. One job can appear in several kinds. Messages can contain run IDs and session keys, so redact them before you share them. |
| `writeCustody` | Pending writes as `{ phase, count }`. If it is missing, assume that writes may be pending.                                                                           |

```json
{
  "status": "draining",
  "suspensionId": "2c3f...",
  "expiresAtMs": 1770000000000,
  "retryAfterMs": 5000,
  "activeCount": 2,
  "blockers": [
    { "kind": "root-request", "count": 1, "message": "1 active gateway request(s)" },
    { "kind": "terminal-persistence", "count": 1, "message": "1 pending terminal session write(s)" }
  ],
  "writeCustody": [{ "phase": "terminal-persistence", "count": 1 }]
}
```

### Time limits

- An idle suspension lasts two minutes. Repeat `prepare` with the same params to renew it.
- A drain lasts 45 seconds in total. Nothing extends it, so give up if you cannot finish in time.
- When a suspension expires, the Gateway accepts work again. Running work is not interrupted.
- A suspension does not survive a restart of the Gateway process.
- `prepare` is limited to 30 calls per minute. Use `status` to poll.

### While suspended

- `/healthz` stays up and `/readyz` returns `503`.
- HTTP APIs, webhooks, and plugin routes return `503` with `error.code: "gateway_unavailable"`. Other RPCs return a retryable `UNAVAILABLE`.
- Automatic cron runs pause until you resume.
- Operators can connect, check status, resume, and answer a pending approval or question. New node and worker connections are refused.
- Clients see `suspension: { phase }` in `hello-ok` and in `gateway.suspension` events. The phase is `accepting`, `preparing`, `draining`, or `prepared`. The Control UI shows **Suspending…** or **Suspended**.

### Errors

| Error                                                              | Meaning                                                                                                        |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `UNAVAILABLE` with `details.reason: "gateway-suspension-conflict"` | Another suspension is active, or you changed the params for the same `requestId`. Retry after `retryAfterMs`.  |
| `UNAVAILABLE` with `details.terminalPersistence` from `handoff`    | Chat writes are still pending. The details give the count, the age of the oldest one, and up to eight run IDs. |
| `INVALID_REQUEST` from `resume`                                    | The `suspensionId` does not match the active suspension.                                                       |

If your host cannot use WebSocket, use the [Admin HTTP RPC plugin](/plugins/admin-http-rpc). To wake a frozen host for scheduled jobs, see [Safe external cron projection](/plugins/hooks/lifecycle#safe-external-cron-projection).

## Related

- [Building a Gateway client](/gateway/clients)
- [Embedding OpenClaw](/gateway/embedding)
- [Gateway protocol](/gateway/protocol)
- [Gateway protocol RPC methods](/gateway/protocol/rpc-methods)
- [CLI agent command](/cli/agent)
- [CLI message command](/cli/message)
- [Plugin SDK overview](/plugins/sdk-overview)
