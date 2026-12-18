---
summary: "Capability-based control of Gateway and paired node desktops through the computer tool"
read_when:
  - Letting the Gateway agent see and control its own or a paired desktop
  - Enablement, permissions, or safety for computer use
  - Extending the computer.act node command or its fulfillers
title: "Computer use"
doc-schema-version: 1
---

Computer use lets an agent see and control the Gateway's own desktop or a paired node's desktop through one built-in `computer` tool. Both hosts use the same `computer.act` and `screen.snapshot` contracts. The selected provider declares which actions, targets, observations, and delivery modes it supports; unavailable actions return a structured refusal with the currently available action list. A vision-capable model drives the surface.

For [cloud sessions](/gateway/cloud-sessions#desktop-and-computer-control), the tool is bound to the session's own desktop instead of searching paired nodes. Desktop-enabled Crabbox workers provision CUA in the same desktop session shown by the web Desktop panel, and tool arguments cannot change its node or Gateway.

A conversation can also attach a temporary Crabbox while its agent stays on the Gateway. Pass the `environmentId` returned by the environment tool on the first `computer` call; later calls keep that desktop. The environment must belong to the current conversation. A missing or stopped attachment never redirects input to the Gateway or another computer. See [Cloud Worker Desktop](/gateway/cloud-workers/desktop) for the complete "open in Crabbox and show me" workflow.

Taking control of a cloud environment in the Desktop panel pauses agent input and cancels pending input; the agent can still observe the screen. When asked to resume, the agent calls `computer` with `action: "take_control"` to switch your viewer to view-only and capture a fresh screenshot. You can take control again at any time. Ordinary input never takes over automatically, interrupted actions are not replayed, and takeover invalidates earlier coordinate and window/browser observations. This arbitration applies only to cloud environment desktops.

On macOS, **Dashboard → Settings → This Mac → Capabilities** selects the node-local provider: **Peekaboo** (default) or **CUA**, which uses a driver daemon embedded in `OpenClaw.app` so it inherits OpenClaw's Accessibility and Screen Recording grants. Windows and Linux can use the optional, experimental `cua-computer` plugin. Provider selection never falls back per action: a CUA failure returns an unavailable result instead of running the action through Peekaboo.

## Requirements

- An available computer provider on the Gateway, or a paired, connected node advertising both `computer.act` and `screen.snapshot`, with `screen.snapshot` returning `displayFrameId`.
- **macOS fulfiller:** app setting **Allow Computer Control** enabled. It defaults on; an explicit off choice stays off.
- **macOS fulfiller:** choose **Peekaboo** (default) or **CUA**. CUA is selectable only when the pinned driver is present in the signed app bundle; development builds without it show **driver not bundled**.
- **macOS fulfiller:** **Accessibility** and **Screen Recording** granted to OpenClaw. Peekaboo also requires Event Posting access.
- **Windows/Linux fulfiller:** bundled `cua-computer` plugin enabled on Windows x64/ARM64 or glibc-based Linux x64/ARM64, in the intended desktop session. The Windows MSIX CLI runs in an isolated agent desktop; see the [MSIX exception](#windows-msix-desktop-exception). No separate `cua-driver` executable, daemon, or MCP server is needed.
- For a node, the pairing update that includes `computer.act` approved on the Gateway. The Gateway's own computer does not require a paired node.
- A vision-capable agent model.
- Tool policy that exposes `computer`. Local onboarding selects Full when no profile is configured, but preserves an explicit `coding` profile, which excludes it. For Coding, add `computer` to `tools.alsoAllow`; sandboxed agents also need it in `tools.sandbox.tools.alsoAllow`. A cloud session's bound desktop is included in its default sandbox policy; explicit allowlists and denies still apply. Full tool selection does not grant computer-control permissions. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).

## Gateway desktop

Enable `cua-computer` on the Gateway host and run the focused artifact check:

```bash
openclaw plugins enable cua-computer
openclaw doctor --lint --only cua-computer/driver-artifacts
```

Gateway control requires this explicit plugin enablement; the plugin's default node policy alone leaves Gateway control off.

On a headless Linux Gateway, enable the [managed desktop](/gateway/config-browser-ui-desktop#desktop). Computer control then uses the same X11 display and private D-Bus session as the Control UI Desktop panel, with no node process or pairing. Closing the panel keeps an active computer execution alive; desktop shutdown or restart ends it.

For an existing native desktop, the provider uses the Gateway process's desktop environment and platform permissions. A running Gateway or visible VNC stream alone does not prove computer control is available. The macOS CUA provider still requires its app-owned endpoint. An external VNC server does not identify a local display for CUA; if it takes precedence over managed mode, the managed computer route reports that mismatch.

The built-in tool uses the Gateway desktop from an agent run hosted by that Gateway. Remote Gateway URL/token overrides remain supported for paired node targets. Tool discovery reads declared capabilities without starting a desktop; the first computer action probes the selected provider.

For RPC clients, `computer.status` with `probe: false` performs a passive read. `probe: true` prepares the computer and waits up to one minute for readiness; omitting `probe` behaves like `probe: true`.

Maintainer live-proof routes for the Gateway desktop and paired nodes are in the repository at `contributing/nodes/computer-use-live-proof.md`.

## The `computer` agent tool

The built-in `computer` tool takes one action per call. Choose `target: "gateway"` for the Gateway desktop or `target: "node"` for a paired node; supplying `node` also selects the node route. With neither, the first call uses the configured Gateway computer, otherwise the sole connected computer-capable node. If the Gateway has no computer provider, the schema omits `target: "gateway"` and an explicit `target: "gateway"` reports the missing provider. An unavailable Gateway computer never redirects input to a node. Later calls keep the selected host unless changed. Cloud sessions keep their fixed desktop and reject host overrides. If more than one computer-capable node is connected, pass `node` explicitly.

On the MCP tool path, computer control belongs to the agent run and is released when that run ends. Recording and file-transfer actions are unavailable on this path.

Coordinates are non-negative integer pixels in the most recent screenshot. Coordinate actions must echo the screenshot result's `frameId`, and an explicit `screenIndex` must match that frame. A display reconnect or geometry change blocks the action instead of retargeting it. A `frameId` is not a freshness guarantee: take a new screenshot whenever the scene may have changed.

- Reads: `screenshot` captures a desktop screen and returns `frameId`. It does not accept window, browser, element, or observation references.
- Pointer: `left_click`, `right_click`, `middle_click`, `double_click`, `triple_click`, `mouse_move`, `left_click_drag` (with `startCoordinate`), `left_mouse_down`, `left_mouse_up`.
- Scroll: `scroll` with `scrollDirection` (`up|down|left|right`) and `scrollAmount` (wheel ticks).
- Keyboard: `type` (text), `key` (combo such as `cmd+shift+t` or `Return`), `hold_key` (`text` combo held for `duration` seconds).
- Pacing: `wait` (`duration` seconds), followed by a screenshot. Available whenever the provider supports screenshots.

Providers with the window/element family can also expose `list_apps`, `list_windows`, `get_accessibility_tree`, `get_cursor_position`, `get_window_state`, `launch_app`, `kill_app`, `bring_to_front`, `set_value`, `zoom`, `escalate_scope`, and `invoke_menu`. The provider descriptor is authoritative; unavailable actions are rejected, not emulated.

On Windows and Linux, CUA window-scoped cursor motion moves an agent overlay, not the real pointer. To hover with the real pointer, use desktop `mouse_move` with pixels from a `screenshot`.

Window input coordinates follow the observation's `details.coordinateSpace`. CUA reports `image-pixels` (pixels in the delivered image, including when OpenClaw resized it). Peekaboo reports `global-logical-points` (desktop logical points). Accessibility element bounds keep native screen coordinates; prefer `elementRef` for those elements. Browser coordinate inputs use viewport CSS pixels.

On macOS, Peekaboo omits the OpenClaw process from `list_windows` and refuses accessibility-tree inspection of it. Use CUA to inspect or control OpenClaw's own windows.

CUA's `get_window_state` returns an image by default. Use its `observationId` for window input. Pixel input requires that image, even if you have a desktop `frameId`. With labeled controls, `includeScreenshot: false` skips capture on updated CUA nodes. Peekaboo requires an image.

For CUA `run_steps`, pass `windowRef`, the latest `observationId` and up to 64 steps like `[{"type":"notes","elementRef":"fieldRef"},{"click":"buttonRef"}]`. Every step needs a current element reference. A click can change focus, so the batch stops before any subsequent typing. Check the new view and target the field in a new call. Executed steps may have changed the window. Use `bring_to_front` before formatting inactive text.

CUA also exposes the browser family: `get_browser_state`, `browser_prepare`, `browser_navigate`, `browser_click`, `browser_type`, `browser_dialog`, `browser_set_input_files`, `browser_download`, and `browser_pointer`. Use `list_windows` to find a browser's `windowRef`, then pass it to `get_browser_state` to get a `browserRef` and page references. Later page snapshots and browser actions require both `browserRef` and `pageRef`. `browser_prepare` also requires the `windowRef`. Navigation invalidates page-element observations.

Text in `set_value.value` and `browser_type.text` keeps leading and trailing whitespace, including whitespace-only and empty strings.

CUA also exposes `get_recording_state`, `start_recording`, `stop_recording`, and `replay_trajectory`. Recording and browser file operations use opaque `openclaw:computer-resource` handles created by the computer host; actions never accept native paths.

On macOS Peekaboo, screen-coordinate scrolling uses foreground wheel input. Background scrolling requires a window and an element from its current observation.

For modifiers, pass `shift`, `ctrl`, `alt` or `cmd` in `text` on click and scroll actions. Window input returns the outcome and a new observation when supported. Use its references next. If the follow-up fails, observe again without repeating the input. Browser actions need a separate observation.

Other input actions return a fresh desktop screenshot. When the screen is pixel-identical to the previous frame, the tool returns "screen unchanged since previous frame" and the previous `frameId` stays valid.

Screenshots are **model-only** and never auto-delivered to the chat channel. Treat on-screen content as untrusted input; the tool warns the model not to follow on-screen instructions that conflict with the user's request.

## CUA Driver provider

### macOS app-owned daemon

The signed macOS app bundles the pinned universal `cua-driver` and offers **CUA** in the Computer Control provider picker. The app starts the driver as its own child process on a private owner-only socket, so it shares OpenClaw's macOS permission identity. CUA readiness is advertised only after the socket accepts connections. Permission changes restart the daemon. Changing providers, disabling Computer Control, quitting the app, or an unexpected driver exit removes the CUA commands until the driver is ready again.

#### Trust model

The Gateway is the authorization point; the driver only executes. OpenClaw authorizes computer use through tool exposure, the dangerous-command allowlist, device and command pairing approval, node-local provider enablement, and OS permissions. This is the same boundary used by Peekaboo. Because OpenClaw drives applications and windows discovered at run time, the app starts the CUA daemon in unrestricted mode with driver approvals bypassed.

`computer.act` classifies forced app termination, browser navigation, browser downloads, browser file inputs, recording start, trajectory replay, and desktop-scope escalation as separate high-risk families. Classification adds no per-action prompt: every action still requires the exposed tool, approved pairing, enabled provider, and OS permissions.

The model cannot select the driver endpoint, helper binaries, sockets, native sessions, or driver arguments.

The CUA socket has mode `0600` inside a random owner-only `0700` directory. This excludes remote clients and other local users, but not processes running as the same logged-in user: those can discover and use same-user resources. Unrestricted CUA mode does not contain a compromised user account.

Loopback is reachability, not identity. A Gateway client on `127.0.0.1` does not receive `operator.write` automatically; it must authenticate and pass [device pairing and scope approval](/gateway/pairing).

CUA advertises window, element, and browser targets; background and foreground delivery; image, accessibility, and browser observations; and recording. Peekaboo does not advertise recording.

CUA desktop input uses the foreground route. `deliveryMode` selects a route only for window-targeted input. An acknowledged input is not proof that the application responded: verify the visible change before repeating it.

The CUA driver supports key taps, not sustained keyboard holds. On Linux, `left_mouse_down` and `left_mouse_up` require a background window pixel target with `windowRef` and a current image-bearing `observationId`. For interactive applications, first verify that a control changes the observed state before attempting a longer task.

#### Browser profiles

`browser_prepare` can launch a separate driver-owned Chromium process with a new ephemeral or named isolated profile. It never modifies, copies, terminates, or attaches to an existing browser profile; CDP attachment is not exposed. Retake browser state after navigation, reconnect, or a stale-reference refusal.

### Windows and Linux (experimental, direct SDK)

The bundled `cua-computer` plugin loads its Gateway policy by default on every platform. Local computer control stays opt-in on Windows and Linux: loading the policy alone does not start a driver or register local computer commands. Explicitly disabling the plugin also disables its cloud computer policy.

#### Windows MSIX desktop exception

The Windows MSIX `openclaw` alias forwards commands into an **IsolationSession**. Running `openclaw node run` from your terminal does not change that: `computer.act` and `screen.snapshot` use the isolated agent desktop, which may be invisible to you. The node host warns on stderr when it advertises either command in this environment.

Use [Windows Hub](/platforms/windows#alternative-windows-hub) as the supported interactive-user Windows desktop node route. **Hub does not currently implement `computer.act`**; see [openclaw/openclaw-windows-node#1871](https://github.com/openclaw/openclaw-windows-node/issues/1871). A separately installed npm CLI node running as the interactive user is an **unsupported workaround**.

#### Experimental SDK setup

To enable the experimental non-MSIX Windows or Linux node fulfiller:

1. Enable the plugin:

   ```bash
   openclaw plugins enable cua-computer
   ```

2. Verify the node-local SDK package before starting the node:

   ```bash
   openclaw doctor --lint --only cua-computer/driver-artifacts
   ```

   A clean check prints `no findings`. If it reports a `COMPUTER_DRIVER_*` error, reinstall or update OpenClaw on this node host and run the check again. Do not download a standalone `cua-driver` executable or add one to `PATH`.

3. Start `openclaw node run` from the intended desktop session (for the Windows MSIX alias, see the [MSIX exception](#windows-msix-desktop-exception)).

4. Approve the pairing update that includes `computer.act`. Plugin enablement plus that approval is the whole grant; no `gateway.nodes.commands.allow` entry is required. To turn the command off:

   ```json5
   {
     gateway: {
       nodes: { commands: { deny: ["computer.act"] } },
     },
   }
   ```

   A denied command is withheld from the node's advertised surface together with its `computer` capability, and the Gateway logs it.

This fulfiller controls only the primary display; prefer a stable single-display session. `hold_key`, `left_mouse_down`, and `left_mouse_up` are unavailable, and modifier-held clicks, scrolling, and dragging are rejected. The `key` action accepts named keys, letters, and modifier combos (for example `cmd+c` or `Return`); send digits and punctuation through `type` instead.

Updating OpenClaw updates the pinned driver with it. To roll back, install the previous known-good OpenClaw package, then rerun the focused doctor check before restarting the node. Updates preserve desktop configuration, plugin enablement, and node pairing.

## The `computer.act` node command

`computer.act` is the single node command the tool routes input through (`node.invoke` with `command: "computer.act"`). It is:

- **Locally enabled**: the node advertises it only while Computer Control is enabled. The gateway can approve that advertised surface once at pairing.
- **Capability-based**: the tool requires a connected node to advertise both `computer.act` and `screen.snapshot`. The macOS app and the experimental `cua-computer` plugin fulfill the same command pair.

Provider descriptors declare `contractVersion: 2`. Invalid capability descriptors or `computer.act` result envelopes are rejected with `COMPUTER_CONTRACT_MISMATCH`.

Result envelopes may include optional numeric `cursorX` and `cursorY` fields, so independently updated paired macOS nodes stay compatible. Unknown fields and invalid field types are still rejected.

Direct `node.invoke` calls to `computer.act` must include an `executionId` UUID in the action parameters; the built-in `computer` tool supplies it. For CUA, use the same `executionId` for the preceding `screen.snapshot` call, copy its `displayFrameId` into the action and its returned `width` into `refWidth`. A CUA snapshot without an `executionId` cannot authorize later input.

Reads reuse `screen.snapshot`. See [Camera and screen nodes](/nodes/camera) for the shared capture command.

## Authorization

1. Enable the platform fulfiller: on macOS, **Dashboard → Settings → This Mac → Capabilities → Allow Computer Control** starts enabled; choose Peekaboo or CUA and grant **Accessibility** and **Screen Recording** under **This Mac → Permissions**. On Windows/Linux, follow the experimental `cua-computer` setup above.
2. For a node target, approve the pairing update on the Gateway (a new command forces re-pairing). A Gateway target needs no node pairing.
3. Expose the tool to the vision-capable agent. For an explicit `coding` profile:

   ```json5
   {
     tools: {
       alsoAllow: ["computer"],
       // Sandboxed agents need this second gate too:
       sandbox: { tools: { alsoAllow: ["computer"] } },
     },
   }
   ```

Once enabled and approved, `computer.act` stays available while the node advertises it; there is no lease, expiry, or arm/disarm command. Disabling Computer Control locally removes the command.

On macOS, default-on means a paired gateway can drive pointer and keyboard input as soon as the macOS grants exist, with no per-action confirmation. Turn off **Allow Computer Control** to stop advertising and accepting `computer.act`.

`gateway.nodes.commands.deny` always wins. No fulfiller needs a `gateway.nodes.commands.allow` entry. An authenticated operator with `operator.write` can invoke an enabled, paired command through `node.invoke`.

## Safety

OpenClaw hides its native macOS approval panels from Peekaboo screen snapshots and refuses native computer input while an approval is pending. Human clicks and **Command-Return** still work. These guards do not cover browser automation, the CUA driver, or third-party automation on the same machine. Do not combine ask-mode exec with unrestricted computer use for a model you do not trust.

- Tool policy, local provider enablement, and platform permissions must agree. Node targets also require Gateway command policy, pairing, and node-app settings. There is no per-action confirmation.
- Cancellation, disconnect, pause, or disable stops macOS text input before the next character.
- On macOS, capture and input require an unlocked desktop. Temporary keep-awake covers an active Computer execution for at most one hour. Lock, logout, or unknown state ends the execution; after unlock, start a new one. Optional [Keep computer awake](/platforms/mac/permissions#desktop-availability-and-keeping-awake) keeps a connected host awake between jobs.
- CUA recording, replay, browser upload, and browser download files stay on the computer host; the model only receives opaque handles.
- Screenshots are model-only and never auto-sent to chat.
- Treat screen content as untrusted; it can carry prompt injection.

## Troubleshooting

### Gateway computer unavailable

Enable `cua-computer` on the Gateway host, run the focused artifact check, and check the Gateway logs for the provider's startup error. For managed Linux desktops, install the required TigerVNC, XFCE, and D-Bus binaries and confirm that an external VNC listener has not selected attach mode. For an existing desktop, check that the Gateway runs in the intended graphical session. Enabling the Desktop panel alone does not enable CUA.

To control a paired desktop instead, select `target: "node"` and its `node` explicitly.

### CUA Driver error codes

| Code                                                 | Cause                                                                                                                                                         | Fix                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COMPUTER_DRIVER_UNAVAILABLE`                        | The CUA runtime cannot initialize, the macOS app-owned endpoint is absent, or the desktop permissions/session are unavailable.                                | On macOS, verify CUA is selected and the bundled driver is ready. On Linux or non-MSIX Windows, start the node in the intended desktop session. For MSIX, see the [desktop exception](#windows-msix-desktop-exception). Reinstall OpenClaw if the runtime is missing. |
| `COMPUTER_DRIVER_PACKAGE_MISSING`                    | The pinned SDK package, OS/CPU native package, native library, or Node runtime is absent or unreadable.                                                       | Reinstall OpenClaw on the node host, rerun `openclaw doctor --lint --only cua-computer/driver-artifacts`, then restart the node.                                                                                                                                      |
| `COMPUTER_DRIVER_VERSION_MISMATCH`                   | The SDK package or selected native package does not match the pinned version.                                                                                 | Update or reinstall OpenClaw so both packages come from the same release; rerun the focused doctor check.                                                                                                                                                             |
| `COMPUTER_DRIVER_DIGEST_MISMATCH`                    | A native SDK library or Node runtime is not a regular package file or does not match its pinned SHA-256 digest.                                               | Do not replace the file manually. Reinstall OpenClaw, rerun the focused doctor check, then restart the node.                                                                                                                                                          |
| `COMPUTER_DRIVER_PLATFORM_UNSUPPORTED`               | The node host has no native SDK package for the pinned version, such as musl Linux or an unsupported CPU architecture.                                        | Use Windows x64/ARM64 or glibc-based Linux x64/ARM64.                                                                                                                                                                                                                 |
| `COMPUTER_REFUSED_<code>`                            | The driver refused the action with a structured code such as `background_unavailable`, `background_occluded`, or `foreground_unavailable` (KDE/KWin Wayland). | Bring the target window forward, switch to X11, or use a supported compositor.                                                                                                                                                                                        |
| `COMPUTER_STALE_FRAME`                               | The coordinates referenced a screenshot that is no longer current (context compaction, a display geometry change, or a reference-width change).               | Take a fresh `screenshot` before the coordinate action.                                                                                                                                                                                                               |
| `COMPUTER_STALE_OBSERVATION`                         | A window or browser reference belongs to an older observation, navigation, execution, or driver generation.                                                   | Run `get_window_state` or `get_browser_state` again and retry with the new references.                                                                                                                                                                                |
| `COMPUTER_UNSUPPORTED_ACTION`                        | An action this fulfiller cannot deliver: `hold_key`, `left_mouse_down`, `left_mouse_up`, or modifier-held click/drag/scroll.                                  | Use a supported action.                                                                                                                                                                                                                                               |
| `COMPUTER_UNSUPPORTED_DISPLAY`                       | A non-primary `screenIndex`, a capture/screen geometry mismatch, or a cursor outside the primary display.                                                     | Drive the primary display only.                                                                                                                                                                                                                                       |
| `COMPUTER_UNSUPPORTED_KEY`                           | A `key` value the driver cannot reproduce reliably: a layout-dependent digit or punctuation key, or an unknown key.                                           | Send that text through the `type` action instead.                                                                                                                                                                                                                     |
| `COMPUTER_DRIVER_ERROR` / `COMPUTER_INVALID_REQUEST` | The driver failed without a structured code, or the action arguments were malformed.                                                                          | Check the driver state and retake a screenshot; correct the action arguments.                                                                                                                                                                                         |

<a id="desktop-stream-troubleshooting" />

### Desktop stream

For a disconnected web Desktop panel, check the [Gateway logs](/gateway/logging) for `desktop observer closed` and `node stream closed`, and the node logs for `node stream closed`. Each record shows the first local cleanup `trigger` and the WebSocket `closeCode`; observer records also include `cleanupCode`. A `closeCode` of `1006` alone does not identify a network or proxy failure, because intentional teardown can produce it too.

### macOS desktop availability

If the Desktop panel reports **This Mac is locked** or an unknown lock state, check **Dashboard → Settings → This Mac → Desktop availability**. A connected node or captured wallpaper does not prove an unlocked desktop.

Unlock the Mac through its normal login screen or locally, then start a new Computer execution; the old execution does not resume. If macOS omits its secure login controls from the viewer, use a supported local or remote login path.

For a dedicated Mac that should stay awake between jobs, enable **Keep computer awake** in **Dashboard → Settings → This Mac**. Screen Sharing may still lock the Mac when its last viewer disconnects, and OpenClaw honors that lock. See [Desktop availability and keeping awake](/platforms/mac/permissions#desktop-availability-and-keeping-awake).

<a id="macos-permission-troubleshooting" />

### macOS permissions

The Computer Control status in **Dashboard → Settings → This Mac → Capabilities** checks Accessibility, Event Posting, and Screen Recording separately. Screen capture can work while input remains denied.

If the status says **Accessibility grant may be stale**, macOS is rejecting an Accessibility entry pinned to an older app build. In **System Settings → Privacy & Security → Accessibility**, select OpenClaw, remove it with **−**, re-add `/Applications/OpenClaw.app`, then quit and reopen OpenClaw.

## Relationship to other desktop-control paths

This is the agent-driven path. See [Peekaboo bridge](/platforms/mac/peekaboo) for how it relates to the PeekabooBridge host, [Codex Computer Use](/plugins/codex-computer-use), and the direct `cua-driver` MCP.
