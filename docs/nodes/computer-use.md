---
summary: "Capability-based control of Gateway and paired node desktops through the computer tool"
read_when:
  - Letting the Gateway agent see and control its own or a paired desktop
  - Enablement, permissions, or safety for computer use
  - Extending the computer.act node command or its fulfillers
title: "Computer use"
doc-schema-version: 1
---

Computer use lets an agent with a vision-capable model see and control the Gateway's own desktop or a paired node's desktop through one `computer` tool. Two providers can drive a desktop:

- **macOS app:** **Peekaboo** (default) or **CUA**, chosen in **Dashboard → Settings → This Mac → Capabilities**.
- **Windows and Linux:** the optional, experimental `cua-computer` plugin.

A failed CUA action is never retried through Peekaboo.

**Cloud sessions.** In a [cloud session](/gateway/cloud-sessions#desktop-and-computer-control), the tool always uses the session's own desktop. A conversation whose agent stays on the Gateway can attach a temporary Crabbox by passing its `environmentId` on the first `computer` call; a missing or stopped attachment never redirects input to another computer. See [Cloud Worker Desktop](/gateway/cloud-workers/desktop).

Taking control in the Desktop panel pauses ordinary agent input to that desktop. Cloud environments also cancel pending input; input already dispatched on a Gateway host or paired node may finish. The agent can still observe the screen. When asked to resume, it calls `action: "take_control"` to return your viewer to view-only and capture a fresh screenshot of the same desktop. You can take control again at any time. Interrupted actions are not replayed.

## Show the desktop on a phone

On a compatible iOS or Android build that advertises `ui-desktop-commands`, ask
the agent to show the selected desktop. The agent uses
`screen` with `action: "desktop_show"` and an exact `environmentId`: `gateway`,
`node:<nodeId>`, or the task's cloud environment ID. The native viewer opens
view-only in the requesting foreground conversation. **Take control** explicitly
enables human input. Hiding or reopening the viewer never answers a question.
A real human-only blocker can instead use the same source in an
[`ask_user` manual-step handoff](/tools/ask-user#required-manual-steps).

With desktop sharing, `desktop.host.native: true`, and Computer Control enabled, paired computers
can stream the same native provider that supplies agent screenshots and input.
The Gateway's own desktop can use its configured computer provider. An existing
loopback VNC server on the implicit port `5900` keeps its existing route and
authentication, even when a native provider is configured. Native streaming is
off by default. When enabled, it starts only if the default port refuses the
connection and neither external attach settings nor managed mode select another route. For a native stream, Gateway access,
node pairing, command policy, and **Take control** authorize the viewer; there
is no additional VNC password or macOS account sign-in. Pairing does not grant
OS permissions or enable a disabled provider.

On macOS, the signed OpenClaw app owns Screen Recording, Accessibility, and
Computer Control. On Windows and Linux, enable the experimental `cua-computer`
provider in the interactive desktop session. The native stream captures a fresh
image for viewer updates and supports provider-backed clicks, completed drags,
scrolling, text, and shortcuts using letters or named keys. Shortcuts using
digits or punctuation, arbitrary held keys, and desktop resizing are unavailable.
This is not a video frame-rate guarantee.

A Gateway running outside the graphical session may have no usable desktop.
Windows secure/UAC screens and locked sessions can be unavailable. Linux native
Wayland is not qualified; use the supported X11 setup. Managed desktop creation
remains Linux-only. External VNC routes retain their separate
server authentication; verify it shows the same desktop as the computer provider
before claiming a human-to-agent recheck. Android connections saved with a TLS
fingerprint continue to refuse embedded pages; use a separately authorized
supported trust route for positive viewer tests.

## Requirements

- A vision-capable agent model.
- Tool policy that exposes `computer`. The `coding` profile excludes it; see [Authorization](#authorization).
- **macOS:** **Allow Computer Control** enabled (the default), with **Accessibility** and **Screen Recording** granted to OpenClaw. Peekaboo also needs Event Posting access. Development builds without the CUA driver show **driver not bundled**.
- **Windows/Linux:** the bundled `cua-computer` plugin enabled on Windows x64/ARM64 or glibc-based Linux x64/ARM64, in the intended desktop session. You do not need a separate `cua-driver`, daemon, or MCP server.
- **Paired node:** connected, advertising both `computer.act` and `screen.snapshot`, with the pairing update approved on the Gateway.

## Gateway desktop

Enable `cua-computer` on the Gateway host and check its files:

```bash
openclaw plugins enable cua-computer
openclaw doctor --lint --only cua-computer/driver-artifacts
```

On a headless Linux Gateway, also enable the [managed desktop](/gateway/config-browser-ui-desktop#desktop). Computer control then uses the same display as the Control UI Desktop panel, with no node or pairing. Closing the panel does not stop active computer use; stopping or restarting the desktop does.

For an existing native desktop, the provider uses the Gateway process's desktop environment and permissions. A visible VNC stream does not prove computer control is available.

RPC clients can call `computer.status`. `probe: false` only reads the status; `probe: true` (the default) prepares the computer and waits up to one minute for readiness.

## The `computer` agent tool

The tool takes one action per call. Pass `target: "gateway"` for the Gateway desktop, or `target: "node"` or `node` for a paired node. With neither, the first call uses the configured Gateway computer, otherwise the only connected computer-capable node; with several nodes, `node` is required. Later calls keep the selected host. An unavailable Gateway computer never redirects input to a node.

Screen actions available from each provider:

- Reads: `screenshot`, which returns a `frameId`.
- Pointer: `left_click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `mouse_move`, `left_click_drag` (with `startCoordinate`), `left_mouse_down`, `left_mouse_up`.
- Scroll: `scroll` with `scrollDirection` (`up|down|left|right`) and `scrollAmount` (wheel ticks).
- Keyboard: `type` (text), `key` (combo such as `cmd+shift+t` or `Return`), `hold_key` (`text` combo held for `duration` seconds).
- Pacing: `wait` (`duration` seconds), followed by a screenshot.

A provider may also offer:

- Windows and elements: `list_apps`, `list_windows`, `get_accessibility_tree`, `get_cursor_position`, `get_window_state`, `launch_app`, `kill_app`, `bring_to_front`, `set_value`, `zoom`, `escalate_scope`, `invoke_menu`.
- Browser (CUA): `get_browser_state`, `browser_prepare`, `browser_navigate`, `browser_click`, `browser_type`, `browser_dialog`, `browser_set_input_files`, `browser_download`, `browser_pointer`.
- Recording (CUA): `get_recording_state`, `start_recording`, `stop_recording`, `replay_trajectory`.

An unsupported action returns a refusal that lists the available ones. Recording and file-transfer actions are unavailable through MCP, where computer control ends with the agent run.

**Coordinates**

- Screen coordinates are non-negative integer pixels in the most recent screenshot and must include its `frameId`; an explicit `screenIndex` must match that frame. A display change blocks the action. Take a new screenshot whenever the scene may have changed.
- Window coordinates follow `details.coordinateSpace`: `image-pixels` for CUA, `global-logical-points` for Peekaboo. Prefer `elementRef` for accessibility elements, whose bounds are in native screen coordinates.
- Browser coordinates are viewport CSS pixels.

**Windows and browsers**

- CUA's `get_window_state` returns an image and an `observationId`. Window pixel input requires both. With labeled controls, `includeScreenshot: false` skips the image. Peekaboo always requires an image.
- CUA `run_steps` takes `windowRef`, the latest `observationId`, and up to 64 steps like `[{"type":"notes","elementRef":"fieldRef"},{"click":"buttonRef"}]`. The batch stops before typing that follows a click, because the click can change focus. Steps that already ran are not undone.
- For a browser, get `windowRef` from `list_windows`, then call `get_browser_state` for a `browserRef` and `pageRef`. Page actions require both; `browser_prepare` also requires `windowRef`. Read browser state again after navigation.
- For modifier keys, pass `shift`, `ctrl`, `alt` or `cmd` in `text` on click and scroll actions.
- `set_value.value` and `browser_type.text` keep leading and trailing whitespace.

**Platform notes**

- On Windows and Linux, window-scoped cursor motion moves an agent overlay. To hover with the real pointer, use desktop `mouse_move`.
- On macOS, use CUA to inspect or control OpenClaw's own windows; Peekaboo excludes them. Peekaboo background scrolling requires a window and an element from its current observation.

Window input returns a new observation when supported; other input returns a fresh screenshot, or "screen unchanged since previous frame". If the follow-up view fails, observe again without repeating the input. Screenshots go to the model only and are never sent to the chat.

## CUA Driver provider

### macOS app-owned daemon

Select **CUA** in the Computer Control provider picker. The signed app runs the bundled driver itself, so it uses OpenClaw's macOS permissions. The CUA commands disappear while the driver is not ready, for example after a permission change.

#### Trust model

The Gateway authorizes computer use through tool exposure, the dangerous-command allowlist, device and command pairing approval, node-local provider enablement, and OS permissions. The driver only executes: it runs in unrestricted mode with its own approvals bypassed, and no action gets its own prompt. The model cannot choose the driver endpoint or arguments.

The driver socket excludes remote clients and other local users, but not processes running as the same logged-in user. CUA does not contain a compromised user account.

A Gateway client on `127.0.0.1` does not receive `operator.write` automatically; it must authenticate and pass [device pairing and scope approval](/gateway/pairing).

`deliveryMode` applies only to window input; desktop input always uses the foreground. An acknowledged input does not prove that the application responded, so check the visible change before repeating it.

CUA cannot hold keys. On Linux, `left_mouse_down` and `left_mouse_up` work only on a background window, with `windowRef` and a current `observationId` that includes an image.

#### Browser profiles

`browser_prepare` can launch a separate Chromium with a new ephemeral or named isolated profile. It never modifies, copies, terminates, or attaches to an existing browser profile.

### Windows and Linux (experimental, direct SDK)

Computer control on these platforms is off until you enable the `cua-computer` plugin. Explicitly disabling the plugin also disables its cloud computer policy.

#### Windows MSIX desktop exception

The Windows MSIX `openclaw` alias runs in an **IsolationSession**, even from your terminal. `computer.act` and `screen.snapshot` then use an isolated agent desktop that you may not be able to see. The node host warns on stderr when this applies.

[Windows Hub](/platforms/windows#alternative-windows-hub) is the supported node for your interactive Windows desktop, but **Hub does not currently implement `computer.act`**; see [openclaw/openclaw-windows-node#1871](https://github.com/openclaw/openclaw-windows-node/issues/1871). A separately installed npm CLI node running as the interactive user is an **unsupported workaround**.

#### Experimental SDK setup

On a Linux or non-MSIX Windows node:

1. Enable the plugin and check its files:

   ```bash
   openclaw plugins enable cua-computer
   openclaw doctor --lint --only cua-computer/driver-artifacts
   ```

   A clean check prints `no findings`. On a `COMPUTER_DRIVER_*` error, reinstall or update OpenClaw and check again. Do not download a standalone `cua-driver` or add one to `PATH`.

2. Start `openclaw node run` from the intended desktop session.

3. Approve the pairing update that includes `computer.act`.

This provider controls only the primary display. `hold_key`, `left_mouse_down`, and `left_mouse_up` are unavailable, and clicks, scrolling, and dragging with held modifiers are rejected. `key` accepts named keys, letters, and combos such as `cmd+c` or `Return`; send digits and punctuation through `type`.

Updating OpenClaw updates the driver and keeps desktop configuration, plugin enablement, and pairing. To roll back, install the previous OpenClaw package, rerun the doctor check, and restart the node.

## The `computer.act` node command

The tool sends input through `node.invoke` with `command: "computer.act"` and reads through `screen.snapshot`; see [Camera and screen nodes](/nodes/camera). A node must advertise both.

For direct `node.invoke` calls:

- Include an `executionId` UUID in the action parameters.
- For CUA, use the same `executionId` in the preceding `screen.snapshot` call. Copy its `displayFrameId` into the action and its `width` into `refWidth`. A snapshot without an `executionId` cannot authorize later input.

Providers using `registerComputerUseProvider` can opt into shared desktop viewing
with `supportsRevocableDesktop: true`. Only opt in if `snapshot` and `act` recheck
`assertAuthority` immediately before the driver operation, including after
queueing. Unscoped snapshots must never authorize input.

For node implementers: descriptors declare `contractVersion: 2`. Invalid descriptors or result envelopes, including unknown fields and invalid types, are rejected with `COMPUTER_CONTRACT_MISMATCH`. Results may include optional numeric `cursorX` and `cursorY`.

## Authorization

1. Enable the provider: on macOS, **Dashboard → Settings → This Mac → Capabilities → Allow Computer Control**, with permissions under **This Mac → Permissions**. On Windows/Linux, follow the [setup above](#experimental-sdk-setup).
2. For a node, approve the pairing update on the Gateway.
3. Expose the tool. Local onboarding selects the Full [tool profile](/gateway/config-tools/tool-policy#tool-profiles) when none is configured. For an explicit `coding` profile:

   ```json5
   {
     tools: {
       alsoAllow: ["computer"],
       // Sandboxed agents need this second gate too:
       sandbox: { tools: { alsoAllow: ["computer"] } },
     },
   }
   ```

No `gateway.nodes.commands.allow` entry is needed, and `gateway.nodes.commands.deny` always wins. Once approved, `computer.act` stays available with no expiry and no per-action confirmation. On macOS, a paired Gateway can drive the pointer and keyboard as soon as the macOS grants exist.

To stop it, turn off **Allow Computer Control** or disable the plugin on the node, or deny the command on the Gateway. A deny always wins:

```json5
{
  gateway: {
    nodes: { commands: { deny: ["computer.act"] } },
  },
}
```

An authenticated operator with `operator.write` can invoke an enabled, paired command through `node.invoke`.

## Safety

- Treat screen content as untrusted; it can carry prompt injection.
- Peekaboo cannot see OpenClaw's macOS approval panels, and its input is refused while an approval is pending. You can still click or press **Command-Return**. These guards do not cover browser automation, the CUA driver, or third-party automation. Do not combine ask-mode exec with unrestricted computer use for a model you do not trust.
- Cancelling, disconnecting, pausing, or disabling stops macOS text input before the next character.
- On macOS, capture and input require an unlocked desktop. The Mac is kept awake during computer use for at most one hour. Lock, logout, or an unknown state ends the execution.
- CUA recording, replay, upload, and download files stay on the computer host; the model receives only opaque `openclaw:computer-resource` handles.

## Troubleshooting

### Gateway computer unavailable

Run the [Gateway desktop](#gateway-desktop) commands and check the Gateway logs for the provider's startup error. For managed Linux desktops, install TigerVNC, XFCE, and D-Bus, and check that an external VNC listener has not taken precedence. For an existing desktop, check that the Gateway runs in the intended graphical session. The Desktop panel alone does not enable CUA.

### CUA Driver error codes

| Code                                                 | Cause                                                                                                                            | Fix                                                                                                                                                                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPUTER_DRIVER_UNAVAILABLE`                        | The driver cannot start, or the desktop session or permissions are unavailable.                                                  | On macOS, check that CUA is selected and ready. Elsewhere, start the node in the intended desktop session; for MSIX, see the [exception](#windows-msix-desktop-exception). Reinstall if the runtime is missing. |
| `COMPUTER_DRIVER_PACKAGE_MISSING`                    | A driver package or library is missing or unreadable.                                                                            | Reinstall OpenClaw, rerun the doctor check, then restart the node.                                                                                                                                              |
| `COMPUTER_DRIVER_VERSION_MISMATCH`                   | Driver packages do not match the pinned version.                                                                                 | Update or reinstall OpenClaw, then rerun the doctor check.                                                                                                                                                      |
| `COMPUTER_DRIVER_DIGEST_MISMATCH`                    | A driver file does not match its pinned SHA-256 digest.                                                                          | Do not replace the file manually. Reinstall OpenClaw, rerun the doctor check, then restart the node.                                                                                                            |
| `COMPUTER_DRIVER_PLATFORM_UNSUPPORTED`               | No driver exists for this platform, such as musl Linux.                                                                          | Use Windows x64/ARM64 or glibc-based Linux x64/ARM64.                                                                                                                                                           |
| `COMPUTER_REFUSED_<code>`                            | The driver refused, for example `background_unavailable`, `background_occluded`, or `foreground_unavailable` (KDE/KWin Wayland). | Bring the target window forward, switch to X11, or use a supported compositor.                                                                                                                                  |
| `COMPUTER_STALE_FRAME`                               | The coordinates refer to an old screenshot.                                                                                      | Take a fresh `screenshot`.                                                                                                                                                                                      |
| `COMPUTER_STALE_OBSERVATION`                         | A window or browser reference is out of date.                                                                                    | Run `get_window_state` or `get_browser_state` again and use the new references.                                                                                                                                 |
| `COMPUTER_UNSUPPORTED_ACTION`                        | The provider cannot perform the action, such as `hold_key` or a modifier-held click.                                             | Use a supported action.                                                                                                                                                                                         |
| `COMPUTER_UNSUPPORTED_DISPLAY`                       | A non-primary `screenIndex`, a geometry mismatch, or a cursor outside the primary display.                                       | Use the primary display only.                                                                                                                                                                                   |
| `COMPUTER_UNSUPPORTED_KEY`                           | A digit, punctuation, or unknown `key` value.                                                                                    | Send the text through `type`.                                                                                                                                                                                   |
| `COMPUTER_DRIVER_ERROR` / `COMPUTER_INVALID_REQUEST` | The driver failed, or the action arguments were malformed.                                                                       | Check the driver state, take a screenshot, and correct the arguments.                                                                                                                                           |

<a id="desktop-stream-troubleshooting" />

### Desktop stream

If the web Desktop panel disconnects, check the [Gateway logs](/gateway/logging) for `desktop observer closed` and `node stream closed`, and the node logs for `node stream closed`. Records include the `trigger` and `closeCode`; observer records add `cleanupCode`. A `closeCode` of `1006` alone does not prove a network or proxy failure.

### macOS desktop availability

If the Desktop panel reports **This Mac is locked** or an unknown lock state, check **Dashboard → Settings → This Mac → Desktop availability**. Unlock the Mac through its normal login screen, then start a new computer execution; the old one does not resume. If the viewer does not show the login controls, use another supported login path.

For a dedicated Mac, enable [**Keep computer awake**](/platforms/mac/permissions#desktop-availability-and-keeping-awake) in **This Mac**. Screen Sharing may still lock the Mac when its last viewer disconnects.

<a id="macos-permission-troubleshooting" />

### macOS permissions

**Dashboard → Settings → This Mac → Capabilities** checks Accessibility, Event Posting, and Screen Recording separately. Screen capture can work while input is denied.

If the status says **Accessibility grant may be stale**, open **System Settings → Privacy & Security → Accessibility**, remove OpenClaw with **−**, re-add `/Applications/OpenClaw.app`, then quit and reopen OpenClaw.

## Relationship to other desktop-control paths

See [Peekaboo bridge](/platforms/mac/peekaboo) for how this relates to the PeekabooBridge host, [Codex Computer Use](/plugins/codex-computer-use), and the direct `cua-driver` MCP.
