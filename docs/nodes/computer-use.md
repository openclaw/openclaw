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

**Cloud sessions.** In a [cloud session](/gateway/cloud-sessions#desktop-and-computer-control), the tool always uses the session's own desktop. A conversation on the Gateway can attach a temporary Crabbox by passing its `environmentId` on the first `computer` call. See [Cloud Worker Desktop](/gateway/cloud-workers/desktop).

**Taking control.** When you take control in the Desktop panel, the agent's input to that desktop pauses, but it can still see the screen. Input that was already sent may finish. Ask the agent to resume when you are done; your viewer then becomes view-only. Interrupted actions are not repeated.

## Show the desktop on a phone

On an iOS or Android app that supports it, ask the agent to show the desktop. It opens view-only in the current conversation. Tap **Take control** to use it yourself. The agent can also open it when it needs you for a [manual step](/tools/ask-user#required-manual-steps).

Agents use the `screen` tool with `action: "desktop_show"` and an `environmentId`: `gateway`, `node:<nodeId>`, or the cloud environment ID.

- Set up the screen sharing service first: macOS Screen Sharing, Windows TightVNC, or Linux TigerVNC. It must show the **same desktop** that the agent controls.
- A Gateway that runs as a service outside the graphical session may have no desktop to show.
- Windows UAC screens and locked sessions may not be visible.
- An Android connection saved with a TLS fingerprint cannot show the desktop.

## Requirements

- An allowed agent model that accepts images and supports tools.
- Tool policy that permits at least one available `computer` action. Gateway `take_control` requires `desktop.host.enabled`. The `coding` profile excludes it; see [Authorization](#authorization).
- **Paired Mac:** **Allow Computer Control** enabled (the default), with **Accessibility** and **Screen Recording** granted to OpenClaw. Full control also needs [mouse and keyboard control](/platforms/mac/permissions#separate-computer-control-grants). Development builds without the CUA driver show **driver not bundled**.
- **Windows/Linux:** the bundled `cua-computer` plugin enabled on Windows x64/ARM64 or glibc-based Linux x64/ARM64, in the intended desktop session. You do not need a separate `cua-driver`, daemon, or MCP server.
- **Paired node:** connected, advertising both `computer.act` and `screen.snapshot`, with the pairing update approved on the Gateway.

## Gateway desktop

On the Gateway computer, open **Settings → Gateway → Computer Control** and choose **Enable**, or use the optional step during local onboarding. Review the named computer, then choose **Allow and test**. This lets agents with the `computer` tool see and control its signed-in desktop, even from chat on another device. Screenshots can include private information. **Skip for now** leaves access unchanged. A remote administrator can turn access off, but cannot set it up, test it or repair it.

Stay at that computer to approve OS permissions. On a Mac, grant **OpenClaw Gateway Desktop** full **Accessibility** access, mouse and keyboard control (Event Posting), and **Screen & System Audio Recording** (**Screen Recording** on older macOS versions). Permissions for the paired **OpenClaw.app** do not apply to this helper.

Keep the screen unlocked and the temporary test window visible on the main display. OpenClaw checks that it can see the window, click a field, enter text and read it back. If the check fails, follow the prompt or finish without enabling access.

- **Linux:** Choose Xorg, not Wayland. Keep your desktop’s screen locker running. If OpenClaw can’t verify this login is unlocked, desktop access pauses. Unlock and retry without reapproving. The test uses accessibility, not keystrokes, and needs Python 3 with ctypes, GTK 3 and AT-SPI, not Python GI.
- **Windows:** Stay signed in at the computer. If approval is unverified, choose **Test again**. OpenClaw checks the existing approval first. If it’s missing, choose **Enable** to approve this computer.

OpenClaw remembers approval on this Gateway computer and profile across restarts, sign-ins and updates. Copying the configuration does not transfer approval. If you enabled the plugin manually, your current routing stays in place until you choose **Allow and test**. Older versions do not understand `desktop.computer`. Before downgrading, turn off desktop control, then restore your pre-setup configuration. Removing the field alone restores manual routing if the provider is enabled.

After approval, continue or choose **Turn off Gateway desktop control**. Restart the Gateway if automatic reload is disabled. Cancelling won’t revoke saved access. **Turn off** in Computer Control leaves OS permissions, cloud sessions and paired nodes unchanged. Retesting never grants access.

A saved approval is not a readiness check. Desktop status can show unknown availability or permissions when the Gateway has no current evidence. The last test applies only to that desktop and profile and may be unavailable after a restart. On a Mac, choose **Repair**, then **Repair and test** to repair a missing or unverified signed helper for an approved desktop. Repair keeps the previous helper. Approve OS prompts on the Gateway Mac, never on a remote client.

The helper must be able to resolve the Gateway profile’s database settings independently. Settings available only in the running Gateway process are unsupported. Configure them for the profile before retrying; the Gateway does not forward database secrets to the desktop helper.

To enable the provider manually and check its files without testing desktop control:

```bash
openclaw plugins enable cua-computer
openclaw doctor --lint --only cua-computer/driver-artifacts
```

On a headless Linux Gateway, also enable the [managed desktop](/gateway/config-browser-ui-desktop#desktop). Computer control then uses the same display as the Control UI Desktop panel, with no node or pairing. Closing the panel does not stop active computer use; stopping or restarting the desktop does.

For an existing native desktop, the provider uses the desktop session and permissions of the Gateway process. Seeing the desktop over VNC does not mean that computer control works.

RPC clients can call `computer.status`. `probe: false` only reads the status; `probe: true` (the default) prepares the computer and waits up to one minute for readiness.

## The `computer` agent tool

The tool takes one action per call. Pass `target: "gateway"` for the Gateway desktop, or `target: "node"` or `node` for a paired node. Without either, the first call uses the Gateway desktop if configured, otherwise the only connected node that supports computer control. With several nodes, `node` is required. Later calls keep the same host.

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

Input returns a new view of the window or screen, or "screen unchanged since previous frame". If that view fails, look again without repeating the input. Screenshots go to the model only and are never sent to the chat.

## CUA Driver provider

### macOS app-owned daemon

Select **CUA** in the Computer Control provider picker. It uses OpenClaw's macOS permissions. CUA actions are missing while the driver is not ready, for example after a permission change.

#### Trust model

You authorize computer use as a whole: by exposing the tool, approving the node, enabling the provider, and granting OS permissions. After that, no single action asks for approval. The CUA driver runs unrestricted.

Other users and remote clients cannot reach the driver, but programs running as your own user can. CUA does not contain a compromised user account.

A Gateway client on `127.0.0.1` does not get `operator.write` automatically. It must sign in and pass [device pairing and scope approval](/gateway/pairing).

`deliveryMode` applies only to window input; desktop input always uses the foreground. Check the visible result before repeating an action, because an accepted input does not prove that the app responded.

CUA cannot hold keys. On Linux, `left_mouse_down` and `left_mouse_up` work only on a background window, with `windowRef` and a current `observationId` that includes an image.

#### Browser profiles

`browser_prepare` can start a separate Chromium with a new temporary or named profile. It never uses or changes your existing browser profiles.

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

Updating OpenClaw also updates the driver. To roll back, install the previous OpenClaw package, rerun the doctor check, and restart the node.

## The `computer.act` node command

The tool sends input through `node.invoke` with `command: "computer.act"` and reads through `screen.snapshot`; see [Camera and screen nodes](/nodes/camera). A node must advertise both.

For direct `node.invoke` calls:

- Include an `executionId` UUID in the action parameters.
- For CUA, use the same `executionId` in the preceding `screen.snapshot` call. Copy its `displayFrameId` into the action and its `width` into `refWidth`. A snapshot without an `executionId` cannot authorize later input.

For node implementers: descriptors declare `contractVersion: 2`. Invalid descriptors or results, including unknown fields, are rejected with `COMPUTER_CONTRACT_MISMATCH`. Results may include optional numeric `cursorX` and `cursorY`.

## Authorization

1. For the [Gateway desktop](#gateway-desktop), choose **Allow and test**. For a paired Mac, enable **Dashboard → Settings → This Mac → Capabilities → Allow Computer Control**, with permissions under **This Mac → Permissions**. On Windows/Linux, follow the [setup above](#experimental-sdk-setup).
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

No `gateway.nodes.commands.allow` entry is needed. Once approved, `computer.act` stays available with no expiry and no confirmation for each action.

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
- Peekaboo cannot see OpenClaw's macOS approval panels, and its input is refused while an approval is pending. You can still click or press **Command-Return**. This does not cover browser automation, the CUA driver, or third-party automation. Do not combine ask-mode exec with unrestricted computer use for a model you do not trust.
- On macOS, computer use needs an unlocked desktop and ends when the Mac locks. It keeps the Mac awake for at most one hour.
- CUA recordings and transferred files stay on the computer host. The model gets only `openclaw:computer-resource` handles.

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

If the web Desktop panel disconnects, check the [Gateway logs](/gateway/logging) for `desktop observer closed` and `node stream closed`, and the node logs for `node stream closed`. The `trigger` field shows why. A `closeCode` of `1006` alone does not prove a network or proxy failure.

### macOS desktop availability

If the Desktop panel reports **This Mac is locked** or an unknown lock state, check **Dashboard → Settings → This Mac → Desktop availability**. Unlock the Mac through its normal login screen, then start a new computer execution; the old one does not resume. If the viewer does not show the login controls, use another supported login path.

For a dedicated Mac, enable [**Keep computer awake**](/platforms/mac/permissions#desktop-availability-and-keeping-awake) in **This Mac**. Screen Sharing may still lock the Mac when its last viewer disconnects.

<a id="macos-permission-troubleshooting" />

### macOS permissions

For **OpenClaw Gateway Desktop**, follow the [Gateway desktop](#gateway-desktop) prompts on the Gateway Mac. The steps below apply to the paired Mac app.

**Dashboard → Settings → This Mac → Permissions** shows **Mouse and keyboard control** when Accessibility is granted but input access is missing or limited. Screen capture can work while input is denied.

If the status says **Accessibility grant may be stale**, open **System Settings → Privacy & Security → Accessibility**, remove OpenClaw with **−**, re-add `/Applications/OpenClaw.app`, then quit and reopen OpenClaw.

## Relationship to other desktop-control paths

See [Peekaboo bridge](/platforms/mac/peekaboo) for how this relates to the PeekabooBridge host, [Codex Computer Use](/plugins/codex-computer-use), and the direct `cua-driver` MCP.
