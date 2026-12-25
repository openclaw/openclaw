---
summary: "Troubleshoot node pairing, foreground requirements, permissions, and tool failures"
read_when:
  - Node is connected but camera/screen/exec tools fail
  - You need the node pairing versus approvals mental model
  - A voice note has no transcript, a reply arrives as text only, or Talk will not start
title: "Node troubleshooting"
---

Use this page when a node is visible in status but node tools fail.

## Node goes offline after SSH logout (Linux)

On Linux, `openclaw node install` creates a **user-level** systemd service. Without
lingering, it stops when your last login session ends, even though it looked
healthy while you were connected.

Check lingering:

```bash
loginctl show-user "$USER" -p Linger
```

If it reads `Linger=no`, enable it (may require sudo):

```bash
sudo loginctl enable-linger "$USER"
```

Then restart the node service and verify it survives logout:

```bash
openclaw node restart
# log out, then from another machine:
openclaw nodes status
```

Don't run a user-level and a system-level service for the same node. The installer does
not detect this, so fully remove one before switching.

## Command ladder

```bash
openclaw status
openclaw gateway status
openclaw logs --follow
openclaw doctor
openclaw channels status --probe
```

Then run node-specific checks:

```bash
openclaw nodes pending
openclaw nodes status
openclaw nodes describe --node <idOrNameOrIp>
openclaw approvals get --node <idOrNameOrIp>
```

Healthy signals:

- Node is connected and paired for role `node`.
- `nodes describe` includes the capability you're calling.
- Exec approvals show the expected mode/allowlist.

If `system.run.prepare` fails before a command starts, look in the **node host's local
log** for `node host system.run.prepare failed`, which includes the stack trace. Redact
logs before sharing; see [logging](/gateway/logging#where-logs-live).

If container session hosting is disabled at startup, look in the node host's stderr for
`node host worker hosting disabled: ...` and follow the guidance there. On the macOS app,
use subsystem `ai.openclaw`, category `node-host-worker`; see
[macOS logging](/platforms/mac/logging). Fix the cause, then restart the node host.

If session capacity stays occupied, check the node log:

- `lost its cleanup anchor without recorded lineage completion`: stop any remaining
  worker processes and check the node-host logs. Another restart alone does not free
  the slot. On Windows, slots can also stay reserved if the node host exited before cleanup
  finished.
- `Idle worker cleanup failed`: the node retries every two minutes. Check the node host
  and, for containers, its container engine.

See the [database compatibility contract](/reference/database-schemas/versioning) before
downgrading a node with active workers.

## Node runtime version differs from the CLI

A packaged headless node updates itself, so it can be newer than the global CLI. Run
`openclaw nodes status --json` for the node's version; `openclaw --version` reports the
CLI version. See
[Headless node updates](/install/updating/automatic-updates#headless-node-updates).

If an idle node keeps deferring an update, one of its plugins may be unable to report
that its background work is finished. Update the plugin, or finish its work and then
update and restart the node manually.

## Foreground requirements

`camera.*` and `screen.*` are foreground-only on iOS/Android nodes.

If you see `NODE_BACKGROUND_UNAVAILABLE`, bring the node app to the foreground and retry.

## Permissions matrix

| Capability                   | iOS                                     | Android                                      | macOS node app                   | Typical failure code                          |
| ---------------------------- | --------------------------------------- | -------------------------------------------- | -------------------------------- | --------------------------------------------- |
| `camera.snap`, `camera.clip` | Camera (+ mic for clip audio)           | Camera (+ mic for clip audio)                | Camera (+ mic for clip audio)    | `*_PERMISSION_REQUIRED`                       |
| `screen.record`              | Screen Recording (+ mic optional)       | Screen capture prompt (+ mic optional)       | Screen Recording                 | `*_PERMISSION_REQUIRED`                       |
| `computer.act`               | n/a                                     | n/a                                          | Accessibility + Screen Recording | `COMPUTER_DISABLED`, `ACCESSIBILITY_REQUIRED` |
| `location.get`               | While Using or Always (depends on mode) | Foreground/Background location based on mode | Location permission              | `LOCATION_PERMISSION_REQUIRED`                |
| `system.run`                 | n/a (node host path)                    | n/a (node host path)                         | Exec approvals required          | `SYSTEM_RUN_DENIED`                           |

## Pairing versus approvals

Four separate gates control whether a node command succeeds:

1. **Device pairing**: can this node connect to the gateway?
2. **Node command surface approval**: has the declared command been approved through `openclaw nodes pending` and `openclaw nodes approve <nodeRequestId>`?
3. **Gateway node command policy**: is the RPC command ID allowed by `gateway.nodes.commands.allow` / `gateway.nodes.commands.deny` and platform defaults?
4. **Exec approvals**: can this node run a specific shell command locally?

The device and surface request IDs are different. For `system.run`, the shell allowlist
and ask policy live in the node's exec approvals, not the pairing record. Platform
permissions and foreground requirements still apply.

Quick checks:

```bash
openclaw devices list
openclaw nodes pending
openclaw nodes status
openclaw approvals get --node <idOrNameOrIp>
openclaw approvals allowlist add --node <idOrNameOrIp> "/usr/bin/uname"
```

- Pairing missing: approve the device with `openclaw devices approve <deviceRequestId>`, then restart a node paused on `PAIRING_REQUIRED`.
- Node connected with an empty command list: find its request in `openclaw nodes pending` and approve it with `openclaw nodes approve <nodeRequestId>`.
- `nodes describe` missing a command: check the Gateway node command policy and whether the node declared that command.
- `system.run` fails after surface approval: check Gateway policy, then the exec approvals and allowlist on that node.
- Approval mismatch: the command, cwd, or session changed after approval. Request approval again.

See [Pairing and status](/nodes/pairing-and-status) for the full approval flow.

## Common node error codes

| Code                                   | Meaning                                                                                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_BACKGROUND_UNAVAILABLE`          | App is backgrounded; bring it to the foreground.                                                                                                                                        |
| `CAMERA_DISABLED`                      | Camera toggle disabled in node settings.                                                                                                                                                |
| `*_PERMISSION_REQUIRED`                | OS permission missing/denied.                                                                                                                                                           |
| `LOCATION_DISABLED`                    | Location mode is off.                                                                                                                                                                   |
| `LOCATION_PERMISSION_REQUIRED`         | Requested location mode not granted.                                                                                                                                                    |
| `LOCATION_BACKGROUND_UNAVAILABLE`      | App is backgrounded but only While Using permission exists.                                                                                                                             |
| `COMPUTER_DISABLED`                    | Enable **Allow Computer Control** in the macOS app, then approve the pairing update.                                                                                                    |
| `ACCESSIBILITY_REQUIRED`               | Grant Accessibility to the current OpenClaw app bundle in macOS System Settings.                                                                                                        |
| `SYSTEM_RUN_DENIED: approval required` | Exec request needs explicit approval.                                                                                                                                                   |
| `SYSTEM_RUN_DENIED: allowlist miss`    | Command blocked by allowlist mode. On Windows node hosts, shell-wrapper forms like `cmd.exe /c ...` are treated as allowlist misses in allowlist mode unless approved via the ask flow. |

## Voice, audio, and Talk

Use this section when a voice note produces no transcript, a reply arrives as text only, or Talk or dictation will not start. These failures are usually provider, permission, or audio-device problems rather than node pairing.

| Symptom | Check | Where to look |
| --- | --- | --- |
| Voice note sent, but no transcript or an `[Attachment could not be read]` placeholder | Confirm which transcription provider or CLI was selected, and whether the file exceeded the 20 MB default cap or the entry's timeout. Provider errors and skipped entries appear in the Gateway log. | [Audio and voice notes](/nodes/audio), [Media understanding](/nodes/media-understanding) |
| Reply arrives as text only, or no voice note is sent | Run `/tts status` to see the active provider, the latest fallback chain, and per-attempt outcomes. Check that the channel accepts voice notes in the selected output format. | [TTS commands](/tools/tts/commands), [TTS output](/tools/tts/output) |
| Talk or dictation will not start | Grant microphone access to the client. In a browser, open the Control UI over HTTPS or localhost because browsers block the microphone on insecure origins. Confirm the Talk provider is ready. | [Talk mode](/nodes/talk), [Control UI Talk](/web/control-ui/chat#talk-mode-browser-realtime) |
| Talk stops hearing after a device change or interruption | Reconnect the audio device, then restart the Talk session. On macOS, a dropped relay retries on a short bounded schedule before falling back to native speech, and the overlay reports the reason. | [When realtime cannot start](/nodes/talk/macos-relay#when-realtime-cannot-start) |
| Voice wake does not react | Check microphone permission, keep the app in the foreground where the platform requires it, and confirm wake-word settings are enabled for the node. | [Voice wake](/nodes/voicewake) |

Inspect the Gateway log for the provider or device error:

```bash
openclaw logs --follow
```

Use `/tts status` in the chat where the reply failed; it reports the fallback chain for the latest attempt.

## Fast recovery loop

Run the [node checks above](#command-ladder) again.

If still stuck:

- Re-approve device pairing, then the node's command surface.
- Re-open the node app (foreground).
- Re-grant OS permissions.
- Recreate or adjust the exec approval policy.

For computer control, also check that Computer Control is enabled on the node, its pairing update is approved, the agent has a vision-capable model and the `computer` tool, and `screen.snapshot` succeeds. A `gateway.nodes.commands.deny` entry always wins.

## Related

- [Nodes overview](/nodes)
- [Camera nodes](/nodes/camera)
- [Location command](/nodes/location-command)
- [Computer use](/nodes/computer-use)
- [Exec approvals](/tools/exec-approvals)
- [Gateway pairing](/gateway/pairing)
- [Gateway troubleshooting](/gateway/troubleshooting)
- [Channel troubleshooting](/channels/troubleshooting)
