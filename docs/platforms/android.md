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
The official Android app is available on [Google Play](https://play.google.com/store/apps/details?id=ai.openclaw.app&hl=en_IN) and as a signed APK on selected [GitHub Releases](https://github.com/openclaw/openclaw/releases) (see [Install outside Google Play](/platforms/android#install-outside-google-play)). To build it yourself, see [apps/android](https://github.com/openclaw/openclaw/blob/main/apps/android/README.md).
</Note>

## Support snapshot

The app is a companion node. It needs a running Gateway on macOS, Linux, or Windows (WSL2). Start with [Getting Started](/start/getting-started) for the Gateway, then connect the phone below.

## Install outside Google Play

Selected GitHub Releases include `OpenClaw-Android.apk` and `OpenClaw-Android-SHA256SUMS.txt`. The latest Gateway release may not have them. List releases that contain both files:

```bash
gh api --paginate "repos/openclaw/openclaw/releases?per_page=50" \
  --jq '.[] | select(.draft | not) | {
    tag: .tag_name,
    apk: ([.assets[].name] | any(. == "OpenClaw-Android.apk")),
    checksum: ([.assets[].name] | any(. == "OpenClaw-Android-SHA256SUMS.txt"))
  } | select(.apk and .checksum)'
```

Pick a release, then download and verify that exact tag before sideloading:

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

The app and Gateway do not need matching release versions. Chat and UI must support the Gateway's current protocol; device capabilities may use the previous one within the [compatibility window](/gateway/protocol/versioning).

New features may require updates on both sides. If a connection reports `protocol mismatch`, check available updates for both the app and Gateway.

## Connection runbook

Android connects directly to the Gateway WebSocket and pairs as a device. It can use:

- `wss://` with a real TLS endpoint, which Tailscale and public hosts require. Tailscale Serve is recommended; raw tailnet IPs over `ws://` do not work.
- Cleartext `ws://` on private LAN addresses, `.local` hosts, `localhost`, `127.0.0.1`, and the emulator bridge `10.0.2.2`. Setup over the LAN gets limited operator access.

### Prerequisites

- A Gateway the phone can reach, found through local discovery, [wide-area Bonjour](/gateway/bonjour), or a manual address.
- The `openclaw` CLI available on the Gateway machine (or via SSH), to approve pairing requests.

### 1. Start the Gateway

Use an authenticated Gateway. If it is not configured yet, run `openclaw onboard` first to configure a token or password.

For a trusted same-LAN setup, persist the LAN bind before starting:

```bash
openclaw config set gateway.bind lan
openclaw gateway --port 18789
```

Use the config command rather than `--bind lan` alone. A loopback-only Gateway is not reachable from a phone, and `openclaw qr` refuses to create a code for it.

Run `openclaw gateway status`. Its `Gateway:` line should show `bind=lan (0.0.0.0)` and `port=18789`.

For remote access, use managed Tailscale Serve instead:

```bash
openclaw config set gateway.bind loopback
openclaw config set gateway.tailscale.mode serve
openclaw gateway --port 18789
```

Tailscale must be installed and logged in, and the Gateway must stay on loopback. A plain `gateway.bind: "tailnet"` setup is not enough for remote Android pairing unless you add TLS. See [Tailscale](/gateway/tailscale).

### 2. Verify discovery (optional)

From the Gateway machine:

```bash
dns-sd -B _openclaw-gw._tcp local.
openclaw gateway discover --json
```

`openclaw gateway discover` shows `local.` plus any configured wide-area domain. Local discovery does not cross networks. For Tailscale across networks, set up wide-area discovery with split DNS; see [Bonjour](/gateway/bonjour). The discovered route still needs a secure endpoint.

### 3. Connect from Android

Create a setup code in the [Control UI](/web/control-ui) (**Devices → Connect a device**) or with `openclaw qr`. Android **Scan QR code** / **Enter setup code** rejects a join URL from [`openclaw devices join-code`](/cli/devices#openclaw-devices-join-code); that is for headless node hosts via [`openclaw connect`](/cli/connect).

See [QR URL selection](/cli/qr#gateway-url-resolution) for `--url`, `--remote` and Tailscale. Creating a code does not test reachability.

- Choose **Scan QR code**, **Choose an image**, **Enter setup code** or **Set up manually**. In **Settings → Gateway → Set up manually**, enter the full URL (including custom port and path), then **Save & connect**. Use HTTPS for Tailscale and public hosts.
- Check the address. For [HTTP Basic](/gateway/config-gateway#http-authentication-behind-a-proxy), choose **Proxy authentication → HTTP Basic → Configure**. For browser-session proxies like Authelia, choose **Browser sign-in → Sign in**. Browser sign-in requires WebView profiles and a certificate Android trusts, even with a pin. The app returns after native verification or a pairing request. Proxy login does not replace Gateway authentication.
- After pairing, **Open chat** works right away. **Permissions** chooses what this phone can share. If node access is pending, tap **Allow node access**, or run the displayed commands and tap **Check again**. **Continue to chat** leaves it pending.

`wss://` setup defaults to full operator access; non-loopback `ws://` is limited. Check **Settings → Gateway**. Use **Limited access** or `openclaw qr --limited` to restrict access. To upgrade, scan a full-access `wss://` code.

The app shows a persistent notification and reconnects on launch. **Settings → Gateway → Reconnect** retries; **Disconnect** preserves pairing. Authentication and pairing failures pause retries.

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
- **Forget** removes credentials, device tokens, the TLS pin, and cached chats. Gateways on the same HTTPS host and port share browser sign-in. **Change login** switches one Gateway to **None** or HTTP Basic. Forgetting the last participant removes the profile.
- Canceling a first sign-in preserves pairing and drafts. Signing out or changing accounts clears local chats, drafts, and grants for the Gateways that share it.
- **Add Gateway** opens the QR scanner, setup-code entry, or manual URL without disconnecting the current Gateway. **Manage Gateways** lets you **Rename** a Gateway on this phone or replace its setup.
- If a previously trusted Gateway presents an untrusted certificate, Android warns that the connection may be intercepted. Verify the fingerprint on the Gateway host before accepting.
- Drafts stay with their Gateway and session when you switch away and back.

## Chat

**Home** opens the selected agent's main chat. **Overview → Chat** resumes your current chat. The sidebar shows **Home**, then **Sessions**, **Automations**, and **Usage**. Tap **More** to open any other page, or **Edit pages** to pin, unpin, and reorder them.

- **Send**: `chat.send`. While the agent is working you can send more text; the Gateway applies the [queue mode](/concepts/queue). An active run with no draft shows Stop. Hold Send for **Send now**, **Wait for reply**, or **Stop response**. Waiting messages appear above the message field; open one to edit or discard it.
- **Offline queue**: every send is saved to a per-Gateway outbox first and delivered in order on reconnect. The queue holds 50 messages and 48 MB of attachments per Gateway; unsent rows expire after 48 hours. **Not sent** means the message did not arrive; hold it to retry, edit, or discard it. **Delivery unconfirmed** means it may have arrived; hold it and check delivery before sending again. **Discard** does not undo a message the Gateway already accepted.
- **Long replies**: tap **View all** to load the full reply (up to 1,000,000 characters per field). Larger replies show **The full message is too large to display.**
- **Model picker**: tap the model name to search and select a model for the session. **Default model** follows the Gateway default.
- **Chat actions** (⋮): **New chat**, **Find in chat**, **Dashboard** (the session [dashboard](/web/dashboards)), **Browser**, **Pin**, **Rename**, **Move to folder**, and **Archive**. **More** has **Refresh chat**, **Context** usage, review, branch, and worktree actions when available. **Chat not ready** means chat health is unconfirmed; **Refresh chat** checks again.
- **Chat actions → Find in chat** searches the messages loaded in this chat. Tap a match to go to it, or **Load earlier** to search further back.
- **New chat** creates an independent chat for the selected agent without stopping the current response. You can start one offline: send a message to save it on your phone, and the Gateway creates the chat when you reconnect. Before your first message, tap the agent’s name to choose another agent; your text and attachments stay.
- To delete a chat, archive it, filter **Sessions** by **Archived**, long-press it, and choose **Delete**.
- Mermaid code blocks render as zoomable diagrams, offline.
- **Listen**: long-press an assistant message to play it through Gateway `tts.speak`, falling back to on-device TTS.

### Attachments and dictation

Tap the microphone to dictate. Switching apps stops dictation and keeps the preview in your draft. Long-press for **Record voice note**. Attach files via **+** (Camera, Gallery, Files, Location) or the Android Sharesheet.

Tap a file in chat to read or open it. Its download button saves a copy to **Downloads** without replacing files that are already there. Hold a message with a photo, video or audio for **Save to device** and **Share**. Files over 100 MiB are refused.

| Limit               | Value                                                                  |
| ------------------- | ---------------------------------------------------------------------- |
| Documents and audio | 8 MiB per file                                                         |
| Video               | About 11.8 MiB (12,386,304 bytes) per file                             |
| Per message         | 8 attachments; non-video attachments share 8 MiB; with video, 11.8 MiB |
| Assistant images    | 12 MiB download                                                        |
| Image previews      | 4 per message; **Next images** / **Previous images** reach the rest    |

The offline queue budget does not raise these limits. A file within the limit must still be supported.

### Reactions

Tap a reaction chip to toggle yours, or long-press a message and choose **Add reaction**. Controls follow operator and session-sharing permissions. See [Reactions](/concepts/multi-user#reactions).

### Agent browser in chat

When the Browser plugin returns an identifiable tab, Chat shows a preview under **Agent browser**. Tap the upward chevron to interact without leaving the conversation; the downward chevron or Back returns to the preview. The close icon hides the card without closing the remote tab; restore it with **Chat actions > Browser**.

This uses the Gateway's Browser panel and `operator.admin` browser permission. The Gateway must advertise browser-focus support and use its bundled Control UI; otherwise the card shows an unavailable notice.

### Sessions

- Filter **Sessions** by **Active**, **Unread**, **Activity** (running or waiting for you), **Snoozed**, or **Archived**. Cron, system-created, and Active Memory sessions stay out of these lists; **Search** still finds them.
- Long-press a session in the sidebar or **Sessions** to pin, rename, move, snooze, or archive it. In **Sessions**, swiping left opens the same menu.
- **Snooze** offers **In 1 hour**, **In 3 hours**, **This evening** (18:00 local, when more than one hour away), **Tomorrow** (09:00 local), or **Next week** (next Monday at 09:00 local, omitted on Sundays). **Wake** brings one back early; a real inbound message or completed run also wakes it. Snooze never stops runs, messages, or automations. Archived and protected sessions cannot be snoozed.
- The sidebar marks sessions waiting for an answer or approval.

## Camera

Camera commands (foreground only; permission-gated): `camera.snap` (jpg), `camera.clip` (mp4). See [Camera node](/nodes/camera) for parameters and CLI helpers.

## Voice and device commands

- With an empty draft and no active run, the last composer button starts **Talk**. For Talk modes, camera sharing, and audio behavior, see [Talk client UI](/nodes/talk/client-ui#android-ui).
- **Settings → Voice → Status chimes** controls individual sounds.
- **Settings → Voice → Listen for wake words** enables on-device Voice Wake, including in the background. Say a wake word and your request together. OpenClaw shows **Voice command heard** and opens the reply chat after sending. If the app is in the background, the chat opens when you return.
- Additional Android command families (availability depends on device, permissions, and user settings):
  - `device.status`, `device.info`, `device.permissions`, `device.health`
  - `device.apps` only when **Settings → Phone permissions → Installed apps** is enabled; it lists launcher-visible apps by default (pass `includeNonLaunchable` for the full list).
  - `notifications.list`, `notifications.actions` (see [Notification forwarding](#notification-forwarding) below)
  - `photos.latest`
  - `contacts.search`, `contacts.add`
  - `calendar.events`, `calendar.add`
  - `callLog.search`
  - `sms.search`
  - `motion.activity`, `motion.pedometer`

When the app connects or moves to the background, the Gateway records `lastSeenAtMs` and `lastSeenReason` for the paired node.

## Workspace files (read-only)

In the sidebar, tap **More → Files**. It browses the active agent's workspace, with text and image previews and export through the share sheet. The Gateway limits preview size.

## Settings

- **Settings → Providers & Models** shows the selected agent's credential status. Use **Refresh** to recheck model availability.
- **Settings → OpenClaw** opens a Gateway settings assistant when the operator connection has `operator.admin` and the Gateway supports `openclaw.chat`. Secret replies use masked input and are redacted locally.
- **Settings → Gateway** shows connection details. Tap **Instance ID** to copy this phone's identifier.
- On **Health**, **Chat: Not ready** means chat health is unconfirmed; the Gateway can still be **Online**.

## Review command approvals

Choose **Deny** or **Allow once** in chat. Tap the command for details and **Always allow** when available. **Settings → Approvals** lists requests. You need `operator.admin` or a paired `operator.approvals` connection targeted by the Gateway. The first decision wins.

## Answer agent questions

Chat shows pending Gateway questions as native cards for operator connections with `operator.questions` (or `operator.admin`). Cards support single- and multi-select options, free-text **Other** answers, and an expiry countdown. Secret answers are masked and sent without trimming.

## Wear OS companion

The Wear OS companion uses the paired phone's Gateway connection; the watch never stores Gateway credentials. It can select agents and sessions, read transcripts, send text or dictated replies, stop a run, start realtime Talk, and connect or disconnect the phone's Gateway. It also offers reply notifications and optional spoken replies. Update both apps for the full feature set.

- Messages stay with the chat where you started them. If your phone or that Gateway is unavailable, the text stays as a draft.
- **Reply not sent** and unconfirmed replies offer **Send again**. Check the chat first; the original may still arrive. Opening an unconfirmed reply keeps its notification. After a confirmed failure, edit the draft and tap **Send**.
- If a reply still shows as running after it ended elsewhere, refresh the chat.

## Assistant entrypoints

Hold the home button (or use another assistant trigger) to open OpenClaw, or say "Hey Google, ask OpenClaw `<prompt>`" to put the prompt into the chat composer without sending it. No Gateway configuration is needed. Availability depends on the device, the Google Play Services version, and whether OpenClaw is the default assistant app.

## Notification forwarding

Turn on forwarding in **Settings → Notifications**. Alerts default to the system agent's main conversation (`agents.defaults.systemAgent.agentId`).

Forwarded notifications can start an agent turn. Titles and previews may expose private information or contain [instructions from others](/gateway/security/prompt-injection) that the agent could act on.

Forwarded notifications require a [harness](/concepts/agent-runtimes) that can enforce the exact list of allowed tools. Gemini CLI with OAuth can't enforce this limit. Without a compatible fallback, the agent can't process the alert. In **Send Alerts To**, choose a conversation that uses OpenClaw's built-in harness.

| Setting                     | Description                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forward Notification Events | Master toggle. Off by default; requires Notification Listener Access to be granted first.                                                                                                              |
| Package Filter              | **Allowlist** (only listed package IDs forwarded) or **Blocklist** (default: all packages except listed IDs). OpenClaw's own package is always excluded in Blocklist mode to prevent forwarding loops. |
| Quiet Hours                 | Local HH:mm start/end window that suppresses forwarding. Disabled by default; defaults to `22:00`-`07:00` once enabled.                                                                                |
| Max Events / Minute         | Per-device rate limit on forwarded notifications. Default 20.                                                                                                                                          |
| Send Alerts To              | Optional. Choose the thread that receives forwarded notifications. **Use Main Thread** sends them to the system agent's main thread again. Saved per Gateway.                                          |

WhatsApp, WhatsApp Business, Telegram, Telegram X, Discord, and Signal notifications are always excluded, because native OpenClaw channels handle them.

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
