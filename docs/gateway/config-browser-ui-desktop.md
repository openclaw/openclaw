---
summary: "Browser automation, Control UI presentation, and desktop or paired-node config"
read_when:
  - Configuring browser automation or profiles
  - Adjusting Control UI presentation
  - Setting up desktop or paired node desktops
title: "Configuration — browser, UI, and desktop"
---

Browser automation (`browser.*`), Control UI appearance (`ui.*`), and desktop viewing (`desktop.*`). For other keys, see [Configuration reference](/gateway/configuration-reference).

## Browser

```json5
{
  browser: {
    enabled: true,
    evaluateEnabled: true,
    defaultProfile: "user",
    ssrfPolicy: {
      // dangerouslyAllowPrivateNetwork: true, // opt in only for trusted private-network access
      // allowedHostnames: ["*.example.com", "example.com", "localhost"],
      // blockedHostnames: ["tracker.example.com", "*.ads.example.com"],
    },
    tabCleanup: {
      enabled: true,
    },
    extensionRelay: {
      allowLegacyAuth: true,
    },
    profiles: {
      openclaw: { cdpPort: 18800 },
      work: {
        cdpPort: 18801,
        executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      },
      chrome: { driver: "extension" },
      user: { driver: "existing-session", attachOnly: true },
      brave: {
        driver: "existing-session",
        attachOnly: true,
        userDataDir: "~/Library/Application Support/BraveSoftware/Brave-Browser",
      },
      remote: { cdpUrl: "http://10.0.0.42:9222" },
    },
    // headless: true, // default; set false for a visible managed browser
    // noSandbox: false,
    // extraArgs: [],
    // executablePath: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    // attachOnly: false,
  },
}
```

| Key                                         | Default       | Description                                                                                                                                                       |
| ------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                                   | `true`        | Enable browser automation.                                                                                                                                        |
| `evaluateEnabled`                           | `true`        | `false` disables `act:evaluate` and `wait --fn`.                                                                                                                  |
| `headless`                                  | `true`        | `false` shows the managed browser window.                                                                                                                         |
| `executablePath`                            | auto-detected | Browser to launch. Accepts `~`.                                                                                                                                   |
| `extraArgs`                                 | `[]`          | Extra Chromium launch flags.                                                                                                                                      |
| `tabCleanup.enabled`                        | `true`        | Close idle or excess tabs that the agent opened. Your own tabs are never closed. See [Tab cleanup ownership](/tools/browser/configuration#tab-cleanup-ownership). |
| `extensionRelay.allowLegacyAuth`            | `true`        | Accept older relay clients. Set `false` once every client uses auth v2.                                                                                           |
| `ssrfPolicy.dangerouslyAllowPrivateNetwork` | off           | Allow browser navigation to private networks. Use it only on a network you trust.                                                                                 |
| `ssrfPolicy.allowedHostnames`               | unset         | Hosts allowed as exceptions. Accepts wildcards.                                                                                                                   |
| `ssrfPolicy.blockedHostnames`               | unset         | Hosts to deny, checked before every allow rule.                                                                                                                   |

A wildcard such as `*.example.com` does not cover `example.com`. Add both if you
need both.

Private-network blocking also applies to `profiles.*.cdpUrl`. The retired
`ssrfPolicy.allowPrivateNetwork` key is invalid. Rename it to
`ssrfPolicy.dangerouslyAllowPrivateNetwork` yourself; Doctor only reports it.

Without `executablePath`, OpenClaw tries your default browser if it is
Chromium-based, then Chrome, Brave, Edge, Chromium, Chrome Canary, and installed
Playwright browsers.

The browser control service listens on loopback only, on a port derived from
`gateway.port` (default `18791`).

### Browser profiles

| Kind                         | Settings                                               | Use it for                                                                                              |
| ---------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Managed                      | `cdpPort`, optional `executablePath` and `headless`    | A browser that OpenClaw starts.                                                                         |
| Remote                       | `cdpUrl`                                               | A browser running elsewhere. OpenClaw attaches but cannot start, stop, or reset it.                     |
| `driver: "existing-session"` | `attachOnly: true`, optional `userDataDir` or `cdpUrl` | Your own signed-in browser, through Chrome MCP.                                                         |
| `driver: "extension"`        | none                                                   | Your own browser, through the [Chrome extension](/tools/chrome-extension). It does not accept `cdpUrl`. |

- A managed profile you write by hand must set `cdpPort` or `cdpUrl`.
- `cdpUrl` accepts HTTP(S) for endpoints that serve `/json/version`, and WS(S) for a direct DevTools WebSocket.
- If another program manages a browser on loopback, set `attachOnly: true`. Otherwise OpenClaw treats the port as its own and may report port ownership errors.
- `userDataDir` selects a specific Chromium profile, such as Brave or Edge. It has no effect when `cdpUrl` is set.
- To use headless shell on Linux or macOS, set `executablePath` on a separate profile. Switching an existing Chromium profile to headless shell can delete its localStorage. Windows does not support headless shell.

See [Existing sessions](/tools/browser/existing-session) for what those profiles support.

Browser settings apply without a Gateway restart. Changed launch settings take
effect the next time OpenClaw uses that managed browser.

## UI

```json5
{
  ui: {
    seamColor: "#FF4500",
    prefs: {
      theme: "claw", // claw | knot | dash | absolutely | tide | beacon | phosphor | crt | manuscript | rose | miami | custom
      themeMode: "system", // light | dark | system
      locale: "en", // Control UI language; omit to follow the browser language
      chatShowThinking: true,
      chatShowToolCalls: true,
      chatPersistCommentary: true, // Keep commentary after runs in Control UI; does not deliver it to channels
      chatSendShortcut: "enter", // enter | modifier-enter
      chatFollowUpMode: "steer", // steer | queue; omit to use the server queue mode
    },
  },
}
```

| Key                           | Default           | Description                                                                               |
| ----------------------------- | ----------------- | ----------------------------------------------------------------------------------------- |
| `seamColor`                   | theme default     | Accent color for native apps.                                                             |
| `prefs.accent`                | unset             | Control UI accent. Wins over `seamColor`. `"theme"` uses the theme's own color.           |
| `prefs.locale`                | browser language  | Control UI language.                                                                      |
| `prefs.chatPersistCommentary` | `true`            | `false` removes commentary when a run finishes. It does not change what channels receive. |
| `prefs.chatFollowUpMode`      | server queue mode | `steer` or `queue` for messages sent during a run.                                        |

`prefs` applies to every connected Control UI and updates live. With read-only
access, changes stay in that browser. Text scale, chat width, and similar display
options are also stored per browser.

Agent names, emoji, and avatars are set in each agent's `identity`. See [Agent configuration](/gateway/config-agents/entries-and-multi-agent#agentsentries-per-agent-overrides).

## Desktop

Host Desktop shows the Gateway machine's screen in the Control UI. It is a Labs
feature and is off by default. It can use a native computer provider, attach to a
screen-sharing server on the Gateway, or start a headless Linux desktop.

To turn it on, open **Systems**, select the **Gateway host**, and choose **Enable
desktop access in OpenClaw**. You need Gateway administrator access. You can also
use **Settings → Labs → Host Desktop**.

```json5
{
  desktop: {
    host: {
      enabled: true,
      managed: true,
      // port: 5900, // Setting a port selects attach mode instead.
      // passwordFile: "/path/to/vnc-password.txt",
    },
  },
}
```

| Key                         | Default          | Description                                                                                               |
| --------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------- |
| `desktop.host.enabled`      | off on a Gateway | Show **This machine** as a desktop source. `false` closes open viewers.                                   |
| `desktop.host.managed`      | `false`          | Linux only. Start a private TigerVNC/XFCE desktop when someone opens it, and stop it when unused.         |
| `desktop.host.native`       | `false`          | Allow the computer provider to share the desktop when the default VNC port refuses the connection.        |
| `desktop.host.port`         | `5900`           | Port of an existing VNC server on `127.0.0.1`. Setting it turns off managed mode.                         |
| `desktop.host.passwordFile` | unset            | UTF-8 file with the VNC password. Without it, the Control UI asks. Managed mode creates its own password. |

Changes apply without a Gateway restart and close open viewers. OpenClaw never
stops a VNC server it did not start.

**Native sharing:** on the computer you want to share, enable desktop sharing
and set `desktop.host.native: true`. The provider needs access to the graphical
session and permission to capture the screen and send input. See
[Computer use](/nodes/computer-use#show-the-desktop-on-a-phone).

An existing VNC server on the default loopback port `5900` keeps priority.
OpenClaw uses the native provider only if that port refuses the connection.
Setting `port`, `passwordFile`, or enabling managed mode keeps the existing
VNC route. A timeout, rejected password, or capture failure never switches
the viewer to another desktop.

**Managed Linux desktop:** install the packages first. On Debian or Ubuntu:

```bash
sudo apt install tigervnc-standalone-server tigervnc-tools xfce4-session dbus-daemon
```

A VNC server already listening on port `5900` takes precedence over managed mode.

**Existing server on Linux or Windows:** keep it on loopback and enable VNC
authentication. On Linux, use TigerVNC or `x11vnc`. GNOME Remote Desktop's VeNCrypt
mode is not supported.

**macOS Screen Sharing:** enable **System Settings → General → Sharing → Screen Sharing**. If you
use Remote Management instead, give the account **Observe** and **Control**
rights. Without them, a correct password is still rejected. `openclaw doctor` can
offer to turn on Screen Sharing. macOS may then expose it on other network
interfaces.

To let an agent control the desktop, enable `cua-computer` on the Gateway host and
allow the `computer` tool. Turning on Host Desktop does not do this. An external
VNC server on its own is not enough. See
[Computer use](/nodes/computer-use#gateway-desktop).

While you have control, you can paste plain text into the desktop with your usual shortcut.

- **VNC:** You can also copy plain text back. To copy a link from a remote menu, choose **Copy to my computer** in the viewer controls.
- **Native sharing:** Paste up to 16 KiB of plain text at a time. The viewer sends the text as keyboard input. Copy stays on the remote computer because the viewer cannot read its clipboard.

If the desktop fails to stop, new viewers return the error. Fix the process or
file error shown in the Gateway log, then turn Host Desktop off and on again.

### Desktop audio

Managed Linux desktops can play application audio in your browser. Install
`pulseaudio` and `pulseaudio-utils`, restart the managed desktop, and reconnect.

Audio starts muted on every connection. Select **Unmute audio** in the desktop
toolbar to listen. It uses about 1.5 Mbit/s and stops if the connection cannot
keep up. It is not synchronized with video.

If the toolbar shows **Audio unavailable**, check the two packages and restart the
managed desktop. A restart can close its applications. The screen works without
audio.

Other desktops do not support audio: external VNC servers, paired nodes, cloud
workers, macOS, and Windows. Microphone forwarding is not supported.

### Paired node desktops

A paired macOS, Windows, or Linux node can share its own desktop in the same
panel. Node sharing is on by default. Native capture requires a separate
opt-in on the node. Otherwise, start a VNC server on the node's loopback
address. OpenClaw only starts managed desktops on the Gateway.

Before you enable native sharing on a paired node, upgrade the Gateway to a
version that supports native desktop sharing. Older Gateways cannot open a
native stream from an upgraded node. Keep using VNC until you upgrade.

| Node                                                | Where to turn sharing on or off                          |
| --------------------------------------------------- | -------------------------------------------------------- |
| macOS app                                           | **Settings → This Mac → Capabilities → Desktop sharing** |
| [Tauri companion](/platforms/linux#desktop-sharing) | **Settings → This computer → Capabilities**              |
| CLI node                                            | `desktop.host.enabled` in the node's local config        |

For native sharing on macOS, enable **Computer Control** and grant the signed
OpenClaw app Screen Recording and Accessibility access. For VNC, turn on
**System Settings → General → Sharing → Screen Sharing**.

On the paired Mac, set `"desktop.native-operation"` in the [timeouts map](/gateway/configuration-reference#operation-timeouts) to change how long the native bridge waits for each capture, input, or close request. The default is 30,000 ms. Disconnecting can cancel a request sooner.

On Windows, native sharing of the signed-in desktop requires the [unsupported non-MSIX npm CLI workaround](/nodes/computer-use#windows-msix-desktop-exception). Windows Hub lacks `desktop.stream`, and the Store CLI runs in an isolated session.

A choice made in a desktop app wins over that computer's local config.

For native sharing on a CLI node, set `desktop.host.enabled` and
`desktop.host.native` to `true` and restart the node host. To require VNC,
set a port explicitly and restart the node host:

```json5
{
  desktop: {
    host: {
      enabled: true,
      port: 5900,
      // passwordFile: "/path/to/vnc-password.txt",
    },
  },
}
```

For VNC without a password file, the Control UI asks for the password. macOS asks for an
account name and password. The panel keeps them in memory until you close it,
select another desktop, or lose the Gateway connection.

After you update a node, it may ask for approval of `desktop.stream`. Run
`openclaw nodes pending`, then `openclaw nodes approve <requestId>`. Desktop access
that you turned off by removing `desktop.stream` from the allow list stays off
until you approve it again.

To block sharing from the Gateway, add `desktop.stream` to
`gateway.nodes.commands.deny`. It applies without a restart.

If a node is missing from the picker, check that:

- the node is connected and desktop sharing is on;
- its pairing update is approved;
- the Gateway does not deny `desktop.stream`.

If the viewer cannot connect, check the native provider and its OS permissions.
For VNC, check that the node's server is listening on loopback.
