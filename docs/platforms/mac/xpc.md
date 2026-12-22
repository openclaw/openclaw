---
summary: "Run node commands through the signed macOS app and fix local execution errors"
read_when:
  - Making a headless Mac node run commands through OpenClaw.app
  - Seeing TIMEOUT, UNKNOWN, or "Exec policy unavailable" from a Mac node
title: "macOS IPC"
---

OpenClaw.app can run `system.run` commands for the Mac node, so they use the app's macOS
permissions and approval prompts. The node and app talk over a local socket on this Mac;
nothing is exposed to the network.

## Run commands through the app

The app's built-in node does this already. A separately installed
[headless node host](/nodes/node-host#headless-node-host-cross-platform) runs commands
itself by default, even when the app is open. To use the app instead, set
`OPENCLAW_NODE_EXEC_HOST=app` in the node service environment and restart that service. This
affects every `system.run` request on that node. If the app is unavailable, the command
fails and does not run locally.

The app prompts if needed, runs the command in your GUI session, and returns the output. The
node reports a `permissions` map, so agents can see whether screen, camera, microphone,
speech, automation, and accessibility access is available.

## Limits

| Limit           | Value                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Approval prompt | 15 seconds, in addition to the command's `timeoutMs`                                                                       |
| Default timeout | 20 seconds. `timeoutMs: 0` disables it                                                                                     |
| Request size    | 1 MiB. Larger requests fail with `INVALID_REQUEST` and reason `too-large`; put large scripts or data in a file on that Mac |

Update the macOS app and the node host together. Older apps accept only 256,000 bytes.

## Troubleshooting

| Error                       | What it means                                                                                                                                       |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TIMEOUT`, `UNKNOWN`        | The command may have run. Check its effects before you retry; OpenClaw does not run it again                                                        |
| `COMPANION_APP_UNAVAILABLE` | The app did not receive the request. Run `openclaw-mac --profile <name> status --json` with the node's profile name, which starts the app if needed |
| `Exec policy unavailable`   | The command did not start. Check the local Gateway and the selected database                                                                        |

An app that is older than the CLI may be unable to read its local credentials. Update the app,
run the matching `openclaw doctor --fix`, and reconnect.

## Related tools

- `openclaw-mac` controls the app's Gateway connections. See
  [remote control](/platforms/mac/remote#macos-app-setup).
- The `peekaboo` CLI uses a separate socket. See [Peekaboo bridge](/platforms/mac/peekaboo).
- The agent's `computer` tool uses neither. See [Computer use](/nodes/computer-use).

## Security

- The exec and control sockets accept only processes of the same macOS user that hold the
  local token. Requests are signed and expire quickly.
- Permission prompts come only from OpenClaw.app. Keep its signed bundle ID and path stable;
  see [macOS permissions](/platforms/mac/permissions#requirements-for-stable-permissions).

## Related

- [macOS app](/platforms/macos)
- [macOS IPC flow (Exec approvals)](/tools/exec-approvals#macos-ipc-flow)
