---
summary: "macOS permission persistence (TCC) and signing requirements"
read_when:
  - Debugging missing or stuck macOS permission prompts
  - Screen Recording still appears missing after granting access
  - Deciding whether to grant Accessibility to node or a CLI runtime
  - Understanding locked desktops or keeping the computer awake
  - Packaging or signing the macOS app
  - Changing bundle IDs or app install paths
  - Gateway commands cannot reach devices on the local network
  - LAN or tailnet clients stop reaching a Node service after a Node upgrade
title: "macOS permissions"
---

macOS ties each permission to the app's code signature, bundle identifier, and path. If any of these change, macOS treats the app as new and may drop permissions or hide prompts.

Open **Dashboard → Settings → This Mac → Permissions** in the macOS app to check each permission, request access, or open the right System Settings pane. The page also controls location access and precision.

## When a tool needs permission

If a tool needs a missing permission, the command stops with `PERMISSION_MISSING`. The Control UI conversation shows a card that names the Mac and what is missing. Follow the card's button:

| Button                   | What it does                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------- |
| **Grant _permission_**   | Requests access from macOS                                                            |
| **Open System Settings** | For access you denied earlier, or a stale grant. macOS does not show the prompt again |
| **Relaunch OpenClaw**    | macOS needs the app to restart                                                        |
| **Enable _capability_**  | Turns on a capability that is off in OpenClaw                                         |
| **Try again**            | Tells the agent to continue. Granting access does not repeat the command by itself    |

In a browser, on iOS, or for another Mac, open OpenClaw on the Mac that needs access. Use **Settings → This Mac → Permissions** for macOS permissions or **Settings → This Mac → Capabilities** for OpenClaw capabilities. Then ask the agent to try again.

The error's `state` is `not-determined`, `denied`, `restart-required`, `stale-grant`, or `disabled-in-openclaw`. These are separate from the agent's tool approvals.

- **Camera:** listing cameras needs only OpenClaw's camera switch. Taking photos or video, or moving the camera, also needs the macOS Camera permission.
- **Location:** if Location Services is off for the Mac, turn it on first, then choose **Enable Location**.
- **Screen Recording and Accessibility:** these show **Not granted** until confirmed. Click **Grant** before looking for OpenClaw in System Settings.

Turning on camera access, Computer Control, Desktop sharing, Keep computer awake, the Peekaboo bridge, cookie sync, continuous Voice Wake, precise location, or more location access needs confirmation in a native dialog. So does adding cookie domains, or changing the sync destination while sync is on. Turning these off does not.

## Requirements for stable permissions

- Same path: run a release app from `/Applications/OpenClaw.app`; keep development builds at one fixed path such as `dist/OpenClaw.app`.
- Same bundle identifier: release builds use `ai.openclaw.mac`; development builds default to `ai.openclaw.mac.debug`. Each has a separate permission identity.
- Signed app: unsigned or ad-hoc signed builds do not persist permissions.
- Consistent signature: use a real Apple Development or Developer ID certificate so the signature stays stable across rebuilds.

Ad-hoc signatures change on every build, so macOS forgets earlier grants.

## Screen Recording still appears missing after granting access

If Quick Chat still shows **Needs additional permissions: Screen Recording**:

1. Click **Grant** in OpenClaw.
2. If macOS opens System Settings, enable the running OpenClaw app under **Privacy & Security -> Screen & System Audio Recording** (called **Screen Recording** on older macOS versions).
3. Return to OpenClaw and retry the screenshot.
4. If access still appears missing, quit and reopen OpenClaw from the same path.

If you have both a release and a development build, grant access to the one you are running. They have separate permissions.

## Apple Events Automation

If an agent cannot control Mail, check which app macOS names in the permission prompt. If no prompt appears, open **System Settings → Privacy & Security → Automation**, expand the requesting app, and enable **Mail**.

A [headless node](/nodes/node-host#headless-node-host-cross-platform) runs commands itself by default and can appear under a different name, such as `node`. Granting access to a shared `node` lets other scripts that use it control Mail too. Prefer [running commands through the signed app](/platforms/mac/xpc).

To test, ask the agent to run this on the same Mac node. It reads no messages, and a version number means access works. Running it in Terminal tests Terminal instead.

```sh
/usr/bin/osascript -e 'tell application id "com.apple.mail" to get version'
```

## Accessibility grants for Node and CLI runtimes

Grant Accessibility to OpenClaw.app, Peekaboo.app, or another signed helper, not to a generic `node`. A grant for `node` lets every script and package that runs with it control your Mac.

If you already granted it to `node`, remove that entry in **System Settings → Privacy & Security → Accessibility**. Then grant the signed app.

**System-wide presence detection** is a separate setting that also needs Accessibility. See [Active computer presence](/nodes/presence).

## Separate Computer Control grants

Full Computer Control needs **Accessibility**, **Screen Recording**, and mouse and keyboard control (Event Posting). If **Mouse and keyboard control** still says **Not granted** after you grant full Accessibility access, quit and reopen OpenClaw.

On macOS 27 or later, **Limited** under **Mouse and keyboard control** means Peekaboo can use Accessibility for background clicks. Check which apps you approved in **System Settings → Privacy & Security → System & App Protection Override**. Choose **Ask First** to approve access when prompted. To type, double-click, or click at screen coordinates, grant full Accessibility access. Restarting alone won’t expand limited access.

If OpenClaw reports **Accessibility grant may be stale**, select OpenClaw under **System Settings -> Privacy & Security -> Accessibility**, remove it with **-**, and re-add `/Applications/OpenClaw.app`. Then quit and reopen OpenClaw.

## Desktop availability and keeping awake

**Dashboard → Settings → This Mac** shows **Desktop availability** as **Locked**, **Unlocked**, or **Unknown**. A connected node or a working Screen Sharing connection does not mean the desktop is unlocked.

While an agent uses the computer, OpenClaw keeps the Mac awake for up to one hour. To keep a dedicated Mac awake between jobs, enable **Keep computer awake** on the same page. It is off by default, works only while this Mac is connected and hosting, and does not change macOS power or lock settings.

Locking the Mac or logging out stops active computer use. OpenClaw does not unlock the Mac or resume the task. Sign in locally or through Screen Sharing, then start again. Screen Sharing can lock the Mac when its last viewer disconnects, even with **Keep computer awake** on.

You can also sign in through the web Desktop viewer, but macOS can hide its login screen there. See [Computer use troubleshooting](/nodes/computer-use#macos-desktop-availability).

## Recovery checklist when prompts disappear

1. Quit the app.
2. Remove the app entry in System Settings -> Privacy & Security.
3. Relaunch the app from the same path and re-grant permissions.
4. If the prompt still does not appear, reset TCC entries with `tccutil` and try again.
5. Some permissions only reappear after a full macOS restart.

Example resets (using OpenClaw's bundle ID, `ai.openclaw.mac`):

```bash
sudo tccutil reset Accessibility ai.openclaw.mac
sudo tccutil reset ScreenCapture ai.openclaw.mac
```

## Files and folders permissions (Desktop/Documents/Downloads)

macOS may also restrict Desktop, Documents, and Downloads for terminal and background processes. If file reads or directory listings hang, grant access to the process that does the work, for example Terminal, the app, or the SSH process. Or move the files into the OpenClaw workspace (`~/.openclaw/workspace`).

## Local Network access for the Gateway

On macOS 15 and later, a Gateway that runs as a LaunchAgent may need **Local Network** permission to reach LAN devices. A command can work in Terminal and fail from the Gateway with `EHOSTUNREACH` ("No route to host"), with no permission prompt.

1. Run `openclaw gateway status --deep` to find the service's Node executable.
2. Open **System Settings → Privacy & Security → Local Network** and allow the matching entry, often **node**.
3. Retry through the Gateway, not in Terminal.

If the entry is missing, retry the LAN operation and check again. Check again too after replacing or upgrading Node. Doctor does not detect this permission.

If access does not help, check routing, the firewall, and the device. A connected node that already reaches the device can run the command with `exec`'s `host=node` and `node` parameters; see [Exec](/tools/exec).

See Apple's [Local Network settings](https://support.apple.com/guide/mac-help/mchla4f49138/mac) and
[local network privacy technote](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

## Incoming connections after a Node upgrade

If LAN or tailnet clients stop reaching a Node service, such as a Gateway with `gateway.bind` set to `lan` or `tailnet`, after a Homebrew Node upgrade while `localhost` still works, check the macOS Application Firewall. Homebrew installs the new executable at a versioned Cellar path that may have no firewall rule, and the prompt can go unnoticed on a headless Mac.

Use the Node executable that runs the service (`openclaw gateway status --deep` shows the Gateway's), which may differ from `node` on your `PATH`:

```bash
NODE_BIN="$(readlink -f "$(command -v node)")"   # or the service's Node path
/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate
/usr/libexec/ApplicationFirewall/socketfilterfw --getappblocked "$NODE_BIN"
sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add "$NODE_BIN"
sudo /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "$NODE_BIN"
```

The rule applies to every service using that Node executable. Recheck it after future Node upgrades. A loopback-only Gateway behind Tailscale Serve does not need it.

## Related

- [macOS app](/platforms/macos)
- [macOS signing](/platforms/mac/signing)
