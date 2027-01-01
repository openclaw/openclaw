---
summary: "Codex app-server process cleanup after discovery timeouts and hard Gateway stops"
read_when:
  - Model discovery timed out and left Codex processes running
  - A Gateway stop left Codex app-server processes behind
  - A fresh stdio connection refuses to spawn
title: "Codex process recovery"
sidebarTitle: "Process recovery"
---

What happens to Codex processes after a discovery timeout or a Gateway crash, and how to fix a blocked start. Part of the [Codex harness](/plugins/codex-harness) guide.

## Timed-out model discovery

If discovery times out, OpenClaw stops using that Codex process. It closes when its other work finishes, and the next discovery starts a new one.

## Recovery after a hard Gateway stop

On macOS and Linux, OpenClaw stops Codex processes left by a Gateway that is no longer running. It does this at startup and before it starts a new Codex process. It leaves alone other live Gateways, other state directories, and WebSocket or Unix-socket app-servers that you manage.

If OpenClaw can't inspect or stop a leftover process, it doesn't start a new one. Follow the reported reason:

| Reason                                | What to do                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------- |
| Deadline (10 seconds)                 | Check host load and the Gateway logs, then retry. Don't change permissions. |
| Access denied                         | Check access to `/proc` on Linux or `ps` on macOS.                          |
| Other inspection failure              | Check that `/proc` or `ps` works and returns data.                          |
| The leftover process can't be stopped | Find that process, check what it is doing, and stop it. Then retry.         |
| Cleanup ran out of time               | Retry to finish the rest.                                                   |

OpenClaw finds only processes that it registered when it started them. It can't find children left by older versions or that detached. Windows has no equivalent recovery.
