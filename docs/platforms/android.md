---
summary: "Android app (node): pairing, connection recovery, chat, voice, and device commands"
read_when:
  - Pairing or reconnecting the Android node
  - Debugging Android Gateway discovery or auth
  - Mirroring or controlling an Android device from a remote Mac
  - Verifying chat history parity across clients
title: "Android app"
---

<Note>
The official Android app is available on [Google Play](https://play.google.com/store/apps/details?id=ai.openclaw.app&hl=en_IN) and, for sideloading, as a signed standalone APK on selected [GitHub Releases](https://github.com/openclaw/openclaw/releases). Not every release includes the APK and checksum. See [Install outside Google Play](/platforms/android#install-outside-google-play) to find and verify both files. It is a companion node and requires a running OpenClaw Gateway. Source: [apps/android](https://github.com/openclaw/openclaw/tree/main/apps/android) ([build instructions](https://github.com/openclaw/openclaw/blob/main/apps/android/README.md)).
</Note>

## Support snapshot

- Role: companion node app (Android does not host the Gateway).
- Gateway required: yes (run it on macOS, Linux, or Windows via WSL2).
- Install: [Google Play](https://play.google.com/store/apps/details?id=ai.openclaw.app&hl=en_IN) or `OpenClaw-Android.apk` from a [GitHub Release](https://github.com/openclaw/openclaw/releases) that lists both required assets (see [Install outside Google Play](/platforms/android#install-outside-google-play)), [Getting Started](/start/getting-started) for the Gateway, then [Pairing](/channels/pairing).
- Gateway: [Runbook](/gateway) + [Configuration](/gateway/configuration).
  - Protocols: [Gateway protocol](/gateway/protocol) (nodes + control plane).
- System control (launchd/systemd) lives on the Gateway host — see [Gateway](/gateway).

## Install outside Google Play

Android releases are independent of Gateway releases. Selected GitHub Releases include a universal `OpenClaw-Android.apk` and `OpenClaw-Android-SHA256SUMS.txt`. The APK is built from the release tag, signed with the OpenClaw Android release key, and carries GitHub Actions provenance. Select a release by its listed assets, not by the latest Gateway release tag.

List published releases that contain both required assets:

```bash
gh api --paginate "repos/openclaw/openclaw/releases?per_page=50" \
  --jq '.[] | select(.draft | not) | {
    tag: .tag_name,
    apk: ([.assets[].name] | any(. == "OpenClaw-Android.apk")),
    checksum: ([.assets[].name] | any(. == "OpenClaw-Android-SHA256SUMS.txt"))
  } | select(.apk and .checksum)'
```

Pick a release that lists both assets, then download and verify that exact tag before sideloading:

```bash
release_tag=vYYYY.M.PATCH
gh release download "$release_tag" \
  --repo openclaw/openclaw \
  --pattern OpenClaw-Android.apk \
  --pattern OpenClaw-Android-SHA256SUMS.txt
sha256sum --check OpenClaw-Android-SHA256SUMS.txt
gh attestation verify OpenClaw-Android.apk \
  --repo openclaw/openclaw \
  --signer-workflow openclaw/openclaw/.github/workflows/android-release.yml \
  --source-ref "refs/tags/${release_tag}" \
  --deny-self-hosted-runners
```

If no release lists both files, use Google Play or build from source with your own signing identity.

<Warning>
Google Play and standalone APK installs use different update channels and may have different signing identities. Android may require uninstalling the existing app before switching channels, which removes its local app data. Stay on one channel for normal updates.
</Warning>

<Note>
Building a release artifact (APK or app bundle) from source or a fork requires your own Android signing identity. Debug builds use an automatically generated debug signing key. The official OpenClaw release key is not included in the repository. See [Sign your app](https://developer.android.com/studio/publish/app-signing).
</Note>

## App and Gateway compatibility

The app and Gateway do not need matching release versions; compatibility depends on the Gateway protocol versions they support. Android uses an operator connection for chat and UI and a node connection for device capabilities. The operator connection must support the Gateway's current protocol. The node connection may use the previous protocol within the [compatibility window](/gateway/protocol/versioning).

New features may require updates on both sides. If a connection reports `protocol mismatch`, check available updates for both the app and Gateway.

## Connection runbook

Android node app ⇄ (mDNS/NSD + WebSocket) ⇄ **Gateway**

Android connects directly to the Gateway WebSocket and uses device pairing (`role: node`).

For Tailscale or public hosts, Android requires a secure endpoint:

- Preferred: Tailscale Serve / Funnel with `https://<magicdns>` / `wss://<magicdns>`
- Also supported: any other `wss://` Gateway URL with a real TLS endpoint
- Cleartext `ws://` remains supported on private LAN addresses / `.local` hosts, plus `localhost`, `127.0.0.1`, and the Android emulator bridge (`10.0.2.2`); non-loopback setup automatically uses limited operator access

### Prerequisites

- Gateway running on another machine (or reachable via SSH).
- Android device/emulator can reach the Gateway WebSocket:
  - Same LAN with mDNS/NSD, **or**
  - Same Tailscale tailnet using Wide-Area Bonjour / unicast DNS-SD (see below), **or**
  - Manual Gateway host/port (fallback)
- Tailnet/public mobile pairing does **not** use raw tailnet IP `ws://` endpoints. Use Tailscale Serve or another `wss://` URL instead.
- The `openclaw` CLI available on the Gateway machine (or via SSH), to approve pairing requests.

### 1. Start the Gateway

Use an authenticated Gateway. If it is not configured yet, run `openclaw onboard` first to configure a token or password.

For a trusted same-LAN setup, persist the LAN bind before starting:

```bash
openclaw config set gateway.bind lan
openclaw gateway --port 18789
```

Bare-metal and virtual-machine hosts default to loopback, which a phone cannot reach. Detected containers can default to `auto`. Use the config command rather than `--bind lan` alone: `openclaw qr` reads the saved configuration, and with only a loopback bind it refuses to create a code.

Run `openclaw gateway status`. Its `Gateway:` line should show `bind=lan (0.0.0.0)` and `port=18789`.

For remote access, use managed Tailscale Serve instead:

```bash
openclaw config set gateway.bind loopback
openclaw config set gateway.tailscale.mode serve
openclaw gateway --port 18789
```

Tailscale must be installed and logged in. Managed Serve and Funnel require loopback binding. See [Tailscale](/gateway/tailscale). A plain `gateway.bind: "tailnet"` setup is not enough for first-time remote Android pairing unless you also terminate TLS separately.

### 2. Verify discovery (optional)

From the Gateway machine:

```bash
dns-sd -B _openclaw-gw._tcp local.
openclaw gateway discover --json
```

`openclaw gateway discover` shows `local.` plus any configured wide-area domain. See [Bonjour](/gateway/bonjour).

Android NSD/mDNS discovery does not cross networks. For a Tailscale setup across networks, publish `_openclaw-gw._tcp` records in a unicast DNS-SD zone (example `openclaw.internal.`) and configure Tailscale split DNS for it. The discovered route still needs a secure endpoint. Example CoreDNS config: [Bonjour](/gateway/bonjour).

### 3. Connect from Android

Create a setup code in the [Control UI](/web/control-ui) (**Devices → Connect a device**) or with `openclaw qr`. Android **Scan QR or setup code** / **Enter setup code** rejects a join URL from [`openclaw devices join-code`](/cli/devices#openclaw-devices-join-code); that is for headless node hosts via [`openclaw connect`](/cli/connect).

An explicit `--url` or `--public-url` override wins. Otherwise, setup-code URL selection uses this order:

1. `plugins.entries.device-pair.config.publicUrl`, unless remote preference was requested.
2. `gateway.remote.url` when explicitly preferred.
3. Managed Tailscale Serve or Funnel.
4. The ordinary `gateway.remote.url` setting.
5. A usable configured bind, such as the LAN bind from step 1.

`openclaw qr --remote` selects remote credentials, ignores the configured device-pair `publicUrl`, and prefers `gateway.remote.url` before managed Tailscale. See [QR](/cli/qr). URL selection does not test reachability, and resolution errors stop code creation.

In the Android app:

- During first-run setup, choose **Scan QR or setup code** or **Set up manually**.
- After pairing, choose the phone permissions to enable. If node approval is required, tap **Approve access and continue** when offered, or run the displayed Gateway approval commands and tap **I have approved**.
- If discovery is blocked, open **Settings → Gateway → Manual Gateway**, enter the host and port, select **Connection security**, and tap **Save & Connect**. Use **Secure (TLS)** for Tailscale and public hosts.
- The app keeps its connection alive with a **foreground service** (persistent notification) and reconnects to the active Gateway on launch.

Setup codes grant full operator access by default over `wss://`. Plaintext non-loopback `ws://` setup uses limited access. **Settings → Gateway** shows **Full** or **Limited**; to upgrade, configure `wss://` or Tailscale Serve and scan a new full-access code. For the reduced profile, select **Limited access** in Control UI or run `openclaw qr --limited`.

For an HTTPS reverse proxy that requires HTTP Basic login, choose **Proxy authentication → HTTP Basic → Configure** during setup. Proxy credentials stay separate from Gateway credentials. See [HTTP authentication behind a proxy](/gateway/config-gateway#http-authentication-behind-a-proxy).

**Settings → Gateway → Reconnect** retries the saved endpoint. **Disconnect** stops connections for the current app session without forgetting the pairing. Authentication or pairing errors pause retries until you fix the reported problem. If a burst of inbound data exceeds the per-socket limits (256 queued frames, 25 MiB per frame, 50 MiB of retained frame data), Android closes that socket with code `1013` and reconnects.

### 4. Approve pairing (CLI)

On the Gateway machine:

```bash
openclaw devices list
openclaw devices approve <requestId>
openclaw devices reject <requestId>
```

Pairing details: [Pairing](/channels/pairing). To auto-approve first-time node pairing from a trusted subnet, set `gateway.nodes.pairing.autoApproveCidrs` (off by default); see [trusted-CIDR node auto-approve](/channels/pairing#optional-trusted-cidr-node-auto-approve).

### 5. Verify the node is connected

```bash
openclaw nodes status
openclaw gateway call node.list --params "{}"
```

## Manage paired Gateways

**Settings → Gateway** lists paired Gateways with a checkmark beside the focused one. Each switch keeps a non-focused Gateway's operator session connected while the app is in the foreground. The focused Gateway alone owns the node session and device capabilities.

- Credentials, device tokens, TLS trust, chat history, and queued messages are stored per Gateway. Queued messages go only to the Gateway they were written for.
- **Forget** removes a Gateway with its credentials, device tokens, TLS pin, and cached chats.
- **Add Gateway** opens the QR scanner, setup-code entry, or manual URL without disconnecting the current Gateway. **Manage Gateways** lets you **Rename** a Gateway on this phone or replace its setup.
- If a previously trusted Gateway presents an untrusted certificate, Android warns that the connection may be intercepted. Verify the fingerprint on the Gateway host before accepting.
- Drafts stay with their Gateway and session when you switch away and back.

## Chat

Open **Home** from the sidebar's **Pages** menu, or select a session in the sidebar. The sidebar defaults to **Home → Threads → Skills → Overview**; use the pencil beside **Pages** to open or pin Agents, Automations, Usage, Skills, Skill Workshop, Terminal, or Desktop.

- **Send**: `chat.send`. While the agent is working you can send more text; the Gateway applies the [queue mode](/concepts/queue). An active run with no draft shows Stop.
- **Offline queue**: every send is saved to a per-Gateway outbox first and delivered in order on reconnect. The queue holds 50 messages and 48 MB of attachments per Gateway; unsent rows expire after 48 hours. Uncertain outcomes show **Retry** and **Delete** instead of resending automatically. **Delete** does not undo a message the Gateway already accepted.
- **History**: `chat.history` is display-normalized by the Gateway. Tool-call markup and control tokens are stripped, and an answer consisting only of `NO_REPLY` is hidden.
- **Long replies**: tap **View all** to load the full reply (up to 1,000,000 characters per field). Larger replies show **The full message is too large to display.**
- **Model picker**: tap the model name to search and select a model for the session. **Default model** follows the Gateway default.
- **Chat actions** (⋮): **Context** usage, **Dashboard** (the session [dashboard](/web/dashboards)), **Refresh chat**, and **Agent browser**. **Chat not ready** means chat health is unconfirmed; **Refresh chat** checks again.
- **Side chat**: in a saved conversation on a supported Gateway, choose **⋮ → Side chat** or type `/side` or `/btw` followed by a question. The sheet opens a separate conversation with the earlier messages collapsed. Tap **Show context** to read them. If the agent is busy, the side chat starts at the last completed reply. Dismiss the sheet to return to your original draft.
- **New chat** creates an independent chat for the selected agent without stopping the current response.
- To delete a chat, archive it, open **Threads → Archived**, long-press it, and choose **Delete…**.
- Completed answers show up to eight source cards for cited web pages. Favicons honor `gateway.controlUi.automaticallyFetchFavicons`.
- Mermaid code blocks render as zoomable diagrams, offline.
- **Listen**: long-press an assistant message to play it through Gateway `tts.speak`, falling back to on-device TTS.
- Legacy `chat.subscribe` node streams require a connected operator on the same device with access to the session.

### Attachments and dictation

Tap the composer microphone to dictate; only the final transcript is added to the draft. Long-press it for **Record voice note**. Photos and files can come from **+** (Camera, Gallery, Files, Location) or the Android Sharesheet.

| Limit               | Value                                                                  |
| ------------------- | ---------------------------------------------------------------------- |
| Documents and audio | 8 MiB per file                                                         |
| Video               | About 11.8 MiB (12,386,304 bytes) per file                             |
| Per message         | 8 attachments; non-video attachments share 8 MiB; with video, 11.8 MiB |
| Assistant images    | 12 MiB download                                                        |
| Image previews      | 4 per message; **Next images** / **Previous images** reach the rest    |

The offline queue budget does not raise these limits. A file within the limit must still be a supported type.

### Reactions

Tap a reaction chip to toggle yours, or long-press a message and choose **Add reaction**. Controls follow operator and session-sharing permissions. See [Reactions](/concepts/multi-user#reactions).

### Agent browser in chat

When the Browser plugin returns an identifiable tab, Chat shows a preview under **Agent browser**. Tap the upward chevron to interact without leaving the conversation; the downward chevron or Back returns to the preview. The close icon hides the card without closing the remote tab; restore it with **Chat actions > Agent browser**.

This uses the Gateway's Browser panel and `operator.admin` browser permission. The Gateway must advertise browser-focus support and use its bundled Control UI; otherwise the card shows an unavailable notice.

### Sessions

- Cron and system-created sessions are hidden from ordinary lists. Open **Threads → Automations** to find them.
- Long-press a thread and choose **Snooze**: **In 1 hour**, **In 3 hours**, **This evening** (18:00 local, when more than one hour away), **Tomorrow** (09:00 local), or **Next week** (next Monday at 09:00 local, omitted on Sundays). **Wake session** brings one back early; a real inbound message or completed run also wakes it. Snooze never stops runs, messages, or automations. Archived and protected sessions cannot be snoozed.
- The sidebar marks sessions waiting for an answer or approval.

## Camera

Camera commands (foreground only; permission-gated): `camera.snap` (jpg), `camera.clip` (mp4). See [Camera node](/nodes/camera) for parameters and CLI helpers.

## Voice and device commands

- With an empty draft and no active run, the trailing composer button starts **Talk**. Dictation, voice notes, and Talk are mutually exclusive.
- By default, Android Talk uses native speech recognition, Gateway chat, and `talk.speak` through the configured Gateway Talk provider. Local system TTS is used only when `talk.speak` is unavailable.
- Android Talk uses realtime Gateway relay only when `talk.realtime.mode` is `realtime` and `talk.realtime.transport` is `gateway-relay`.
- Ending relay Talk keeps accepted agent work running; the answer still appears in chat. Use Stop in chat to cancel it.
- **Settings → Voice → Status chimes** turns individual Talk sounds on or off.
- **Settings → Voice → Listen for wake words** enables on-device Voice Wake, including background listening while the foreground service holds the microphone. Android advertises `voiceWake` only when enabled, recognition and microphone permission are available, and wake words are synced with the Gateway.
- Talk Mode promotes the foreground service from `connectedDevice` to `connectedDevice|microphone` while capturing. The node service declares `FOREGROUND_SERVICE_CONNECTED_DEVICE` with `CHANGE_NETWORK_STATE`; Android 14+ also requires the `FOREGROUND_SERVICE_MICROPHONE` declaration, the `RECORD_AUDIO` runtime grant, and the microphone service type at runtime.
- Additional Android command families (availability depends on device, permissions, and user settings):
  - `device.status`, `device.info`, `device.permissions`, `device.health`
  - `device.apps` only when **Settings → Phone Capabilities → Installed Apps** is enabled; it lists launcher-visible apps by default (pass `includeNonLaunchable` for the full list).
  - `notifications.list`, `notifications.actions` (see [Notification forwarding](#notification-forwarding) below)
  - `photos.latest`
  - `contacts.search`, `contacts.add`
  - `calendar.events`, `calendar.add`
  - `callLog.search`
  - `sms.search`
  - `motion.activity`, `motion.pedometer`

After connecting, and when the app moves to the background, Android calls `node.event` with `event: "node.presence.alive"`. The Gateway records `lastSeenAtMs`/`lastSeenReason` for the paired node; the app counts it as recorded only when the response includes `handled: true`.

## Workspace files (read-only)

Open **Overview** from the sidebar's **Pages** menu to find the **Files** card. It browses the active agent's workspace through the read-only `agents.workspace.list` / `agents.workspace.get` Gateway RPCs, with text and image previews and export through the share sheet. Previews are size-capped by the Gateway. If export fails, the app shows **Could not share file**.

## Settings

- **Settings → Providers & Models** shows the selected agent's credential status. Use **Refresh** to recheck model availability.
- **Settings → OpenClaw** opens a Gateway settings assistant when the operator connection has `operator.admin` and the Gateway supports `openclaw.chat`. Secret replies use masked input and are redacted locally.
- **Settings → Gateway** shows connection details. Tap **Instance ID** to copy this phone's identifier.
- On **Health**, **Chat: Not ready** means chat health is unconfirmed; the Gateway can still be **Online**.

## Review command approvals

An operator connection with `operator.admin`, or a paired `operator.approvals` connection targeted by the Gateway, can review pending exec requests under **Settings -> Approvals**. The app shows security warnings and the decisions offered by each request. The first answer from any surface wins; Android shows that saved result.

## Answer agent questions

Chat shows pending Gateway questions as native cards for operator connections with `operator.questions` (or `operator.admin`). Cards support single- and multi-select options, free-text **Other** answers, and an expiry countdown. Secret answers are masked and sent without trimming.

## Wear OS companion

The Wear OS companion uses the paired phone's Gateway connection; the watch never stores Gateway credentials. It can select agents and sessions, read transcripts, send text or dictated replies, abort a run, start realtime Talk, and connect or disconnect the phone's Gateway. It also offers reply notifications, light or dark appearance, and optional spoken replies. Update both apps for the full feature set.

- Messages stay with the chat where you started them, even if you switch Gateways on the phone. If that Gateway is unavailable, the text stays as a draft.
- **Reply not sent** on a notification offers **Send again**. If the phone could not confirm delivery, the first reply may still arrive.
- An unconfirmed message stays in its original chat; reconnect, reopen it, and tap **Send again**. If the chat confirms that it failed, the text stays in an editable draft; tap **Send** to try again. A retry that confirms failure or cancellation starts a fresh attempt; otherwise the original request is retried and may still arrive. Pressing Stop during the retry prevents a replacement.
- If a reply still shows as running after it ended elsewhere, refresh the chat.

## Assistant entrypoints

Android supports launching OpenClaw from the system assistant trigger (Google Assistant). Holding the home button (or another `ACTION_ASSIST` trigger) opens the app; saying "Hey Google, ask OpenClaw `<prompt>`" puts the prompt into the chat composer without sending it. This uses Android **App Actions** (`shortcuts.xml` capability) and needs no Gateway configuration.

<Note>
App Actions availability depends on the device, Google Play Services version, and whether the user has set OpenClaw as the default assistant app.
</Note>

## Notification forwarding

Turn on notification forwarding in **Settings > Notifications** on your phone. Unless the phone has a saved destination for this Gateway, alerts go to the main conversation of the system agent (`agents.defaults.systemAgent.agentId`).

A forwarded notification can start an agent turn. Its title and preview may contain private information or instructions written by someone else, and the agent can act on that text with its tools. See [Prompt injection](/gateway/security/prompt-injection).

| Setting                     | Description                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forward Notification Events | Master toggle. Off by default; requires Notification Listener Access to be granted first.                                                                                                              |
| Package Filter              | **Allowlist** (only listed package IDs forwarded) or **Blocklist** (default: all packages except listed IDs). OpenClaw's own package is always excluded in Blocklist mode to prevent forwarding loops. |
| Quiet Hours                 | Local HH:mm start/end window that suppresses forwarding. Disabled by default; defaults to `22:00`-`07:00` once enabled.                                                                                |
| Max Events / Minute         | Per-device rate limit on forwarded notifications. Default 20.                                                                                                                                          |
| Send Alerts To              | Optional. Choose the thread that receives forwarded notifications. **Use Main Thread** sends them to the system agent's main thread again. Saved per Gateway.                                          |

The Gateway passes each forwarded notification to the agent as a `Notification posted` line whose key, package, title, and text sit inside an external-content boundary (`Source: Device notification`), so the agent treats it as data, not instructions.

WhatsApp, WhatsApp Business, Telegram, Telegram X, Discord, and Signal notifications are always excluded, because native OpenClaw channels already handle them.

## Mirror and control Android from a remote Mac

[scrcpy](https://github.com/Genymobile/scrcpy) mirrors an Android screen in a macOS window and forwards input through Android Debug Bridge (ADB). This is separate from the OpenClaw node connection and works when both devices share a Tailscale tailnet.

Before you begin:

- Connect the Android device and the Mac to the same tailnet.
- On Android, enable **Developer options** and **USB debugging** ([Android developer options](https://developer.android.com/studio/debug/dev-options)).
- Install scrcpy and ADB on the Mac:

  ```bash
  brew install scrcpy
  brew install --cask android-platform-tools
  ```

Connect the device by USB to a trusted computer once, approve the debugging prompt, and run:

```bash
adb devices
adb tcpip 5555
```

Repeat this after a reboot if port 5555 stops listening. Android 11 and later can also pair with **Wireless debugging → Pair device with pairing code** and `adb pair`.

If your tailnet uses restrictive grants, allow only the controller Mac to reach TCP port 5555:

```json5
{
  grants: [
    {
      src: ["<remote-mac-tailnet-ip>"],
      dst: ["<android-tailnet-ip>"],
      ip: ["tcp:5555"],
    },
  ],
}
```

See [Tailscale grants](https://tailscale.com/docs/reference/syntax/grants). Never expose this port publicly or with Funnel: an authorized ADB client has broad control of the device.

On the remote Mac:

```bash
adb connect <android-tailnet-ip>:5555
adb devices
scrcpy --serial <android-tailnet-ip>:5555
```

Approve the authorization dialog on Android; choose **Always allow from this computer** only for a trusted Mac. A successful `adb devices` entry ends in `device`.

Troubleshooting:

- `Connection timed out`: verify the tailnet grant for TCP 5555 with `nc -vz <android-tailnet-ip> 5555`. `tailscale ping` does not test port policy.
- `unauthorized`: unlock Android and approve the Mac's ADB key, or remove it under **Wireless debugging → Paired devices** and pair again.
- `Connection refused`: reconnect locally and run `adb tcpip 5555` again.
- More than one device listed: keep the explicit `--serial <android-tailnet-ip>:5555` argument.

When finished, close scrcpy and run `adb disconnect <android-tailnet-ip>:5555`.

## Related

- [iOS app](/platforms/ios)
- [Nodes](/nodes)
- [Android node troubleshooting](/nodes/troubleshooting)
- [Stable HTTPS URL](/gateway/stable-https-url) — give a loopback-only Gateway a stable, tailnet-only HTTPS URL with Tailscale Serve
