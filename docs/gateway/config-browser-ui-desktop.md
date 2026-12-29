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
feature and is off by default. It can attach to a screen-sharing server on the
Gateway, or start its own headless Linux desktop.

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
| `desktop.host.port`         | `5900`           | Port of an existing VNC server on `127.0.0.1`. Setting it turns off managed mode.                         |
| `desktop.host.passwordFile` | unset            | UTF-8 file with the VNC password. Without it, the Control UI asks. Managed mode creates its own password. |

Changes apply without a Gateway restart and close open viewers. OpenClaw never
stops a VNC server it did not start.

**Managed Linux desktop:** install the packages first. On Debian or Ubuntu:

```bash
sudo apt install tigervnc-standalone-server tigervnc-tools xfce4-session dbus-daemon
```

A VNC server already listening on port `5900` takes precedence over managed mode.

**Existing server on Linux or Windows:** keep it on loopback and enable VNC
authentication. On Linux, use TigerVNC or `x11vnc`. GNOME Remote Desktop's VeNCrypt
mode is not supported.

**macOS:** enable **System Settings → General → Sharing → Screen Sharing**. If you
use Remote Management instead, give the account **Observe** and **Control**
rights. Without them, a correct password is still rejected. `openclaw doctor` can
offer to turn on Screen Sharing. macOS may then expose it on other network
interfaces.

To let an agent control the desktop, enable `cua-computer` on the Gateway host and
allow the `computer` tool. Turning on Host Desktop does not do this. An external
VNC server on its own is not enough. See
[Computer use](/nodes/computer-use#gateway-desktop).

While you have control, copy and paste plain text with your usual shortcuts. To
copy a link you picked up from a menu inside the desktop, choose **Copy to my
computer** in the viewer controls.

If the desktop fails to stop, new viewers return the error. Fix the process or
file error shown in the Gateway log, then turn Host Desktop off and on again.

### Computer Control waits

Set these keys in the Gateway's [operation timeout map](/gateway/configuration-reference#operation-timeouts).
Use whole milliseconds from 1 to 2,147,000,000. For example, set `desktop.answer` to
`1800000` for 30 minutes per unanswered desktop prompt. Omit a key to keep its default.
A request's explicit timeout takes precedence. A shorter enclosing deadline or cancellation
still stops the wait. Increasing a timeout never grants access or skips a login check.

The table lists the suffix after `desktop.` and the default in milliseconds.

| Operation                                                                         | Suffix and default (ms)                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Unanswered hosted desktop prompt                                                  | `answer` 1500000                                                         |
| Worker startup and shutdown                                                       | `startup` 60000, `shutdown` 30000                                        |
| One action, including queued consent checks                                       | `invoke` 60000                                                           |
| Setup check, including worker startup                                             | `check` 480000 on macOS, 120000 elsewhere                                |
| Interaction test and separate cleanup                                             | `readiness` 60000, `readiness-cleanup` 35000                             |
| Linux session query and XTEST probe                                               | `linux-session` 5000, `x11-probe` 5000                                   |
| Windows account, console and worker login checks                                  | `windows-identity` 10000, `windows-console` 10000, `windows-login` 60000 |
| Windows pipe connection and acceptance                                            | `windows-connect` 10000, `windows-accept` 20000                          |
| Windows output drain, worker exit and scheduled task cleanup                      | `windows-drain` 10000, `windows-exit` 5000, `windows-cleanup` 10000      |
| Mac onboarding status and same-Gateway reconnect                                  | `mac-onboarding-status` 5000, `mac-onboarding-reconnect` 5000            |
| Mac onboarding wizard start and each next step                                    | `mac-onboarding-start` 1200000, `mac-onboarding-next` 1200000            |
| Mac onboarding cancellation and its reconnect                                     | `mac-onboarding-cancel` 10000, `mac-onboarding-cancel-reconnect` 5000    |
| Mac release feed, download and archive verification                               | `mac-feed` 15000, `mac-download` 300000, `mac-archive` 60000             |
| Mac helper copy or extraction, each verification command and running-helper check | `mac-install` 120000, `mac-signature` 60000, `mac-process-check` 5000    |
| Mac permission flow, individual check and prompt                                  | `mac-permissions` 180000, `mac-check` 20000, `mac-prompt` 120000         |
| Mac helper graceful stop and forced exit confirmation                             | `mac-stop` 6000, `mac-exit` 1000                                         |

Permission retries share the Mac permission budget. The temporary test window has
five extra seconds to close. Cleanup can outlast a request. A timeout does not prove
the worker stopped or make it safe to start a replacement.

The Mac app receives onboarding waits when it connects to the local Gateway as an
administrator. Reconnect after changing them. If the first status request fails or
times out, onboarding continues without offering Computer Control. You can set it
up later in **Settings → Gateway → Computer Control**.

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
panel. Sharing is on by default for nodes and uses a VNC server on the node's own
loopback address. OpenClaw does not start one there.

| Node                                                | Where to turn sharing on or off                          |
| --------------------------------------------------- | -------------------------------------------------------- |
| macOS app                                           | **Settings → This Mac → Capabilities → Desktop sharing** |
| [Tauri companion](/platforms/linux#desktop-sharing) | **Settings → This computer → Capabilities**              |
| CLI node                                            | `desktop.host.enabled` in the node's local config        |

On macOS, also turn on **System Settings → General → Sharing → Screen Sharing**.
**Computer Control** is separate. It controls agent screenshots and input.

A choice made in a desktop app wins over that computer's local config.

To use another port or a password file on a CLI node, edit its config and restart
the node host:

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

Without a password file, the Control UI asks for the password. macOS asks for an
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

If the viewer cannot connect, check that the node's VNC server is listening on
loopback.
