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
- Select an agent in the sidebar to view its credential status in **Settings → Providers & Models**. The page updates when the Gateway publishes model, credential, or config changes. Use **Refresh** to recheck model availability. Available model choices remain visible during background refreshes. A successful recovery clears the refresh warning automatically.
- The sidebar marks sessions waiting for an answer or approval, including inactive sessions and collapsed groups. Tap the attention icon, hover over it, or focus it with a keyboard to read the oldest pending request and the count of additional requests of the same kind. The indicator clears when requests resolve, are canceled, or expire. Question previews never include answer drafts.
- The sidebar and recent Threads view keep cron sessions and system-created checks out of ordinary chat lists, without changing saved pins. The selected conversation stays reachable; named work and human-created background conversations remain visible. Open **Threads → Automations** to find and reopen automation and system conversations, including previously pinned chats. This is a view filter, not a saved setting. **Sidebar → Pages pencil → Automations** shows scheduled jobs and their recent run summaries. Other sessions without creation metadata remain visible rather than being classified from their titles.
- Long-press an eligible thread and choose **Snooze**: **In 1 hour**, **In 3 hours**, **This evening** (18:00 local, when more than one hour away), **Tomorrow** (09:00 local), or **Next week** (next Monday at 09:00 local, omitted on Sundays). Snoozed sessions hide from Recent, Current, and sidebar recents. The **Snoozed** pill shows their wake times; **Wake session** brings one back early. Time expiry, a real inbound message, or a completed run wakes the session; archiving clears snooze too. Wake the session before adding a personal pin. Snooze syncs through the Gateway and never stops runs, messages, or automations. You can snooze a child thread without snoozing its parent. Archived and protected sessions cannot be snoozed.
- **Settings → OpenClaw** opens a dedicated Gateway settings assistant when the operator connection has `operator.admin` and the Gateway supports `openclaw.chat`. Its setup conversation stays separate from ordinary Chat, redacts secret replies locally, and moves to Chat only after you tap **Open Chat**.

Its reply field switches to masked input for secret prompts. Tap it again if a prompt change closes the keyboard. Android sends sensitive replies without trimming them and clears unsent drafts when you leave this page or background the app.

New replies stay in view while you are at the end of the settings conversation. Scroll up to read earlier steps without being pulled away, then tap **Jump to latest** to resume following. Following also resumes if resizing the window makes the whole conversation visible. **Restart**, when offered after an error, opens a new conversation at its latest reply.

System control (launchd/systemd) lives on the Gateway host — see [Gateway](/gateway).

## Simultaneous Gateway sessions

Pair each Gateway once, then open **Settings → Gateway**. The checkmark marks
the focused Gateway and each switch controls whether a non-focused Gateway's
operator session stays connected. Enabled Gateways reconnect independently
while the app is in the foreground, so switching focus does not tear down the
others. The focused Gateway alone owns the Android node session and device
capabilities; this prevents simultaneous Gateways from issuing camera,
location, screen, or notification commands to the same phone. Android can
suspend the secondary connections after the app leaves the foreground.

Local Gateway discovery pauses when it has no active consumer. It remains
available for cold background recovery of a saved discovered Gateway, for
enabled secondary Gateways in the foreground, and while **Settings → Gateway →
Discovered** or Gateway onboarding is open. Resuming a scan rebuilds the local
list; an already accepted connection retains its own reconnect address.

The sidebar defaults to **Home → Threads → Skills → Overview**. Existing
personalized orders and pinned work pages are preserved; **Pages pencil → Edit pinned items →
Reset pinned items** restores these defaults. The **Settings** gear beside the
Gateway selector opens all settings, including while offline. Settings stays in
the footer rather than the Pages menu or pin editor.

Expanded session catalogs refresh every two minutes while the sidebar is visible
and the app is in the foreground. Active catalogs refresh immediately when you
return to the sidebar or reconnect. Polling pauses when all catalogs are collapsed
after initial discovery; expanding the first catalog resumes it immediately.
Failed requests and source errors retry every 30 seconds while polling is active.

Use the **pencil beside Pages** to open Agents, Automations, Usage, Skills,
Skill Workshop, Dreaming, Terminal, or Desktop (when available). Pin the pages
you use often with **Edit pinned items**. These work pages also remain reachable
through search; Settings focuses on this phone, connections, configuration, and
diagnostics. Settings, sidebar, search, and detail headers share the Web UI's
icon meanings. Connection and approval states are written out rather than
represented by unlabeled green or gray dots.

The sidebar footer's Gateway selector opens **Add Gateway** when none are saved and Gateway
settings when one is saved. With multiple saved Gateways, it opens a native
quick picker with a checkmark for the focused route, **Add Gateway**, and **Manage Gateways**.

**Add Gateway** opens the QR scanner without disconnecting the current Gateway
or restarting onboarding. You can also enter a setup code, choose a QR image,
or enter a Gateway URL manually. A valid code opens a confirmation; only
**Connect** starts the handoff. **Cancel** returns to the previous screen without
changing the current conversation, drafts, attachments, or saved Gateways.
Adding an already saved Gateway uses its existing connection settings; use
**Manage Gateways** to replace its setup.
Saved offline entries remain listed; connection status is separate from selection.

In **Manage Gateways**, tap **Rename** to choose a name used only on this phone.
The name appears in the sidebar and picker and survives switching Gateways,
reconnecting, app restarts, and discovery updates. The secondary address still
distinguishes Gateways with the same name. Clear the name to restore the default.
Renaming does not change the Gateway's address, identity, or saved credentials.
Downgrading to an older Android build can discard these local names when that
build starts and rewrites the registry. Gateway addresses and credentials are
unaffected; after upgrading again, choose the local names again if needed.

Unsent text and finished attachments stay with their Gateway, agent, and session
when you switch away and back. Finish recording, stop dictation or Talk, and let
media imports or pending send admission finish before using the quick picker.
The composer stays protected during handoff, but a committed offline Gateway
remains usable without waiting for a network connection.

## Dictation and attachments

Tap the composer microphone to dictate. The composer shows when recognition is
starting, listening, or transcribing, with an interim transcript while you speak.
Only the final transcript is added to your draft. Tap Stop to finish listening,
or Cancel while starting or transcribing to discard that attempt. Recognition
errors leave your existing draft intact and explain how to retry.

After picking or sharing photos and files, **Preparing attachments…** stays visible
until they are ready. Send remains disabled during preparation. **Queuing message…**
covers local send admission; the message's outbox status then shows delivery or
any failure. Offline messages still use the durable queue.

Choose attachments within these Android composer limits (sizes are decoded bytes):

- Documents and audio: up to 8 MiB per file.
- Video: up to about 11.8 MiB (12,386,304 bytes) per file.
- Each message: up to 8 attachments, with the same 11.8 MiB combined limit if it
  includes video. All non-video attachments, including images, share an 8 MiB
  combined budget within that message.

The per-Gateway offline queue budget does not raise these per-message limits.
If a file cannot be staged, try a smaller file or split the
attachments across messages. A file within the size limit must still be a supported
type, and Gateway transport limits can reject it separately.

## Wear OS companion

After a Gateway outage, the watch can return to the chat it had open even when the phone has a different chat open. If the watch loses contact with its phone, it reopens that chat when the same phone confirms it on the same Gateway. Older phones that cannot identify the Gateway use the phone’s active chat on reconnect. If a refresh fails, the next chat event can retry it. A chat identifier is never used to look up that chat on a different Gateway. Update both apps if you need the watch to reopen a chat outside the recent list. They negotiate an optional Gateway-scoped lookup on wire version 1. Without it, the watch can fall back to the phone’s active chat. Reading a listed chat and sending a reply do not require that capability.

Expand a watch reply notification and tap **Open** to read its chat. With a phone that identifies its Gateway, the watch opens the originating chat instead of the previously selected one. If that phone or Gateway is no longer selected, the watch asks you to refresh instead of opening an unrelated chat.

The Wear OS companion uses the paired Android phone's authenticated Gateway connection; the watch never receives or stores Gateway credentials. It can select agents and sessions, read bounded transcripts, send text or dictated replies, abort an active run, start realtime Talk inside the selected session, and connect or disconnect the paired phone's Gateway. It also offers local reply notifications, dark or light appearance, and optional automatic speech for replies. Agent and Gateway controls are capability-negotiated for staggered phone/watch updates. Realtime Talk streams microphone and playback audio over a temporary Wear OS Data Layer channel and stops when the selected phone, Gateway connection, or audio channel is lost.

If you switch Gateways on the phone while typing or dictating on the watch, Send still uses the chat where you started. The watch confirms when the original chat accepts the message. If that Gateway is unavailable, the text stays in the original chat as a draft. Return to that chat to edit or send it; opening it does not send the draft.

If a reply finishes silently, fails or times out before answering, or is stopped on another device, the watch may still show it as running. Refresh the chat. With both apps updated, you can send again once the phone confirms that reply has ended.

If a reply sent from a watch notification fails, the watch shows **Reply not sent**, even if the app is closed and the phone already confirmed the send. If the original chat’s Gateway is offline, reconnect it on your phone first. Tap **Send again** to retry the same text without typing or dictating it again. **Reply** starts a new message instead. If the phone couldn’t confirm delivery, the original reply may still arrive. If the reply was cancelled and the watch can’t identify its original chat, tap the notification to choose that chat and enter your reply again.

With a phone that identifies its Gateway, the watch keeps an unconfirmed message in its original chat. If the connection drops, reopen that chat after reconnecting. Tap **Send again** to retry the same message. To change it, tap **Edit as a new message**, edit the text, then tap **Send new message**. The first message may still arrive.

Type and Dictate also work with older versions of the phone app. An older phone cannot identify the original Gateway, so the watch uses the current chat when you press Send. Finish sending before switching Gateways if you want the message to stay in the original chat.

## Install outside Google Play

Current Android releases are independent of Gateway releases. Historical
GitHub releases may include APKs; check the listed assets before downloading.

Selected GitHub Releases include a universal `OpenClaw-Android.apk` and `OpenClaw-Android-SHA256SUMS.txt`. The APK is built from the release tag, signed with the OpenClaw Android release key, and carries GitHub Actions provenance. Android assets may be attached after a release becomes public. Select a release by its listed assets, not by the latest Gateway release tag.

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
Building a release artifact (APK or app bundle) from source or a fork requires your own Android signing identity. Debug builds use an automatically generated debug signing key. The official OpenClaw release key is not included in the repository. See [Sign your app](https://developer.android.com/studio/publish/app-signing) for how to generate and configure a signing key for release builds.
</Note>

## App and Gateway compatibility

The Android app and Gateway do not need matching release version numbers.
Connection compatibility depends on the Gateway protocol versions they support,
not the release tag that contains the APK.

Android uses separate connections for chat and UI actions (the operator
connection) and device capabilities (the node connection). The operator connection
must support the Gateway's current protocol. An authenticated node connection may
use the previous protocol within the documented compatibility window; that
exception does not extend to chat or UI actions. See [Gateway protocol
versioning](/gateway/protocol/versioning) for the current versions and node
capability restrictions.

Successful pairing does not guarantee that every feature works across an arbitrary
app/Gateway version combination. New features may require updates on both sides.
If a connection reports `protocol mismatch`, check the protocol requirements and
available updates for both the app and Gateway. For sideloaded apps, use the APK
selection and verification steps above rather than assuming the latest Gateway
release contains a newer app.

## Mirror and control Android from a remote Mac

[scrcpy](https://github.com/Genymobile/scrcpy) mirrors an Android screen in a macOS window and
forwards keyboard and pointer input through Android Debug Bridge (ADB). This is an operator-side
workflow, separate from the OpenClaw node connection. It is useful when the Android device and the
Mac are in different locations but share a private Tailscale network.

### Before you begin

- Install Tailscale on the Android device and the Mac, and connect both to the same tailnet.
- On Android, enable **Developer options** and **USB debugging**. Android 16 places **Wireless
  debugging** under **Settings → System → Developer options**. See [Android developer
  options](https://developer.android.com/studio/debug/dev-options).
- Install scrcpy and ADB on the Mac:

  ```bash
  brew install scrcpy
  brew install --cask android-platform-tools
  ```

- Keep the Android device available for the first connection. Android must approve each Mac's ADB
  key before that Mac can control the device.

### Enable ADB over TCP

For the initial setup, connect the Android device by USB to a trusted computer and approve its
debugging prompt. Then run:

```bash
adb devices
adb tcpip 5555
```

You can now disconnect USB. If port 5555 stops listening after a device reboot or debugging reset,
repeat this local setup step. Android 11 and later can also establish the initial trust with
**Wireless debugging → Pair device with pairing code** and `adb pair`.

### Allow only the controller Mac

Tailnets with restrictive grants must explicitly allow the controller Mac to reach TCP port 5555
on the Android device. Add a narrow rule to the tailnet policy, replacing the example addresses
with the two devices' stable Tailscale IPs:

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

See [Tailscale grants](https://tailscale.com/docs/reference/syntax/grants) for host aliases and other
selectors. Do not grant this port to the public internet or expose it with Funnel: an authorized ADB
client has broad control of the device.

### Connect and start mirroring

On the remote Mac:

```bash
adb connect <android-tailnet-ip>:5555
adb devices
scrcpy --serial <android-tailnet-ip>:5555
```

The first `adb connect` from this Mac shows an authorization dialog on Android. Unlock the device,
confirm the key fingerprint, and select **Always allow from this computer** only when the Mac is
trusted. A successful `adb devices` entry ends in `device`; `unauthorized` means the on-device prompt
has not been approved.

Once the scrcpy window opens, use it directly or target it with a macOS screen-automation tool such
as [Peekaboo](https://peekaboo.sh/). scrcpy carries the display and input; Tailscale provides only the
private network path.

### Troubleshooting

- `Connection timed out`: verify the tailnet grant for TCP 5555. A successful `tailscale ping` proves
  peer reachability, not that policy permits this TCP port. Test with
  `nc -vz <android-tailnet-ip> 5555` from the Mac.
- `unauthorized`: unlock Android and approve the remote Mac's ADB key, or remove the stale workstation
  under **Wireless debugging → Paired devices** and pair it again.
- `Connection refused`: reconnect locally and run `adb tcpip 5555` again.
- More than one device listed: keep the explicit `--serial <android-tailnet-ip>:5555` argument.

When finished, close scrcpy and disconnect ADB:

```bash
adb disconnect <android-tailnet-ip>:5555
```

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

Bare-metal and virtual-machine hosts default to loopback, which a phone cannot reach. Detected containers can default to `auto` instead. Set the bind explicitly for this setup.

Use the config command rather than `--bind lan` alone: a startup-only flag does not change the configuration read by a separate `openclaw qr` command. Without another configured URL route, setup-code creation still sees loopback and refuses to mint a code.

Run `openclaw gateway status`. Its `Gateway:` line should show `bind=lan (0.0.0.0)` and `port=18789`.

For remote Android access, choose managed Tailscale Serve as an alternative to LAN binding. Keep its settings in config so setup-code creation can use the same route:

```bash
openclaw config set gateway.bind loopback
openclaw config set gateway.tailscale.mode serve
openclaw gateway --port 18789
```

Tailscale must be installed and logged in. Managed Serve and Funnel require loopback binding; do not leave `gateway.bind=lan` set when switching to them. See [Tailscale](/gateway/tailscale) for Serve and password-authenticated Funnel setup.

This gives Android a secure `wss://` / `https://` endpoint. A plain `gateway.bind: "tailnet"` setup is not enough for first-time remote Android pairing unless you also terminate TLS separately.

### 2. Verify discovery (optional)

From the Gateway machine:

```bash
dns-sd -B _openclaw-gw._tcp local.
```

More debugging notes: [Bonjour](/gateway/bonjour).

If you also configured a wide-area discovery domain, compare against:

```bash
openclaw gateway discover --json
```

That shows `local.` plus the configured wide-area domain in one pass, using the resolved service endpoint instead of TXT-only hints.

#### Cross-network discovery via unicast DNS-SD

Android NSD/mDNS discovery does not cross networks. If the Android node and the Gateway are on different networks but connected via Tailscale, use Wide-Area Bonjour / unicast DNS-SD instead. Discovery alone is not sufficient for tailnet/public Android pairing — the discovered route still needs a secure endpoint (`wss://` or Tailscale Serve):

1. Set up a DNS-SD zone (example `openclaw.internal.`) on the Gateway host and publish `_openclaw-gw._tcp` records.
2. Configure Tailscale split DNS for your chosen domain pointing at that DNS server.

Details and example CoreDNS config: [Bonjour](/gateway/bonjour).

### 3. Connect from Android

Create a setup code in the [Control UI](/web/control-ui) (**Devices → Connect a device**) or with `openclaw qr`.

That mobile **setup code** (and its QR) is what Android **Scan QR or setup code** / **Enter setup code** accept. It is a different artifact from the gateway **join URL** minted by [`openclaw devices join-code`](/cli/devices#openclaw-devices-join-code) (`https://…/j/<code>`), which enrolls a headless node host via [`openclaw connect`](/cli/connect). Pasting a join URL or bare join code into Android setup is rejected — generate a fresh mobile QR/setup code with [`openclaw qr`](/cli/qr).

An explicit `--url` or `--public-url` override wins. Otherwise, setup-code URL selection uses this order:

1. `plugins.entries.device-pair.config.publicUrl`, unless remote preference was requested.
2. `gateway.remote.url` when explicitly preferred.
3. Managed Tailscale Serve or Funnel.
4. The ordinary `gateway.remote.url` setting.
5. A usable configured bind, such as the LAN bind from step 1.

`openclaw qr --remote` selects remote credentials, ignores the configured device-pair `publicUrl`, and prefers `gateway.remote.url` before managed Tailscale. See [QR](/cli/qr).

URL selection does not test network reachability. Resolution errors stop setup-code creation instead of triggering a lower-priority route. A loopback-only Gateway with no configured URL or managed Tailscale route refuses to mint a code.

In the Android app:

- The app keeps its Gateway connection alive via a **foreground service** (persistent notification).
- During first-run setup, choose **Scan QR or setup code** or **Set up manually**.
- After pairing, choose the phone permissions to enable. If the Gateway requires node approval, review the requested capabilities and tap **Approve access and continue** when offered. Setup finishes after the app verifies approval. Otherwise, follow the displayed Gateway approval commands, then tap **I have approved**.
- After setup, open **Settings → Gateway**. **Add Gateway** lets you scan or paste a setup code, or connect to a discovered Gateway.
- If discovery is blocked, use **Manual Gateway** on that page: enter the host and port, select **Connection security**, and tap **Save & Connect**. Private LAN hosts support `ws://`; for Tailscale/public hosts, use **Secure (TLS)** with a `wss://` / Tailscale Serve endpoint.

Gateway tokens, bootstrap tokens, passwords, and setup codes are masked and accept paste. The app requests password input with autocorrection disabled, but cannot guarantee how a third-party keyboard stores or learns from input.

For an HTTPS reverse proxy that requires HTTP Basic login, choose **Proxy
authentication → HTTP Basic → Configure** during setup. Saved logins are under
**Settings → Gateway**. Proxy credentials stay separate from Gateway credentials
and pairing. With a newer Gateway, image and source-preview requests can use
both credentials independently. If chat works but those resources fail, update
the Gateway and check [HTTP authentication behind a proxy](/gateway/config-gateway#http-authentication-behind-a-proxy).

After the first successful pairing, Android auto-reconnects on launch to the active paired Gateway (best-effort for discovered Gateways, which must be visible on the network).

Android retries temporary connection losses automatically. When Android reports a newly available network, the app checks an already connected socket with a lightweight health request. Any incoming message keeps that socket in use; if it remains silent for the normal 15-second request timeout, the app reconnects. Repeated network notifications share the pending check. A connection still completing its handshake is left alone, and network changes do not resume retries paused by authentication or pairing errors.

For a fresh attempt with the saved endpoint, open **Settings → Gateway** and tap **Reconnect**. **Disconnect** stops the connections and suppresses automatic reconnect for the current app session; it does not forget the pairing. Authentication or pairing errors can pause retries until you address the reported problem.

Each socket admits at most 256 inbound frames (including the active handler),
25 MiB per frame, and 50 MiB of retained UTF-8 frame data. If a burst exceeds a
limit, Android closes that socket with code `1013` and reconnects automatically.
Already accepted replies and issued pairing tokens settle before cleanup;
requests with an unknown outcome are not replayed. This bounds the retained
backlog, not how long an individual event handler can block.

Gateway summary rows wrap long labels and values. Tap **Instance ID** in **Settings → Gateway** to copy this phone's full identifier.

Official setup codes connect Android as a node and grant full Gateway operator
access by default over `wss://`. Plaintext non-loopback `ws://` setup
automatically uses limited access for bearer-token safety. **Settings → Gateway**
shows **Full** or **Limited** access. For a limited connection, configure
`wss://` or Tailscale Serve, generate a new full-access code in Control UI or
with `openclaw qr`, then scan or paste it on that page and reconnect. Operators
who want the reduced profile can select **Limited access** in Control UI or run
`openclaw qr --limited`.

### Manage paired Gateways

The app keeps a registry of every Gateway it has paired with, so you can keep operator sessions connected and change focus without pairing again:

- **Settings → Gateway** lists paired Gateways in the **Gateways** section, with a checkmark beside the focused one. Tap another entry to focus it; the other enabled operator sessions remain connected.
- Each switch controls whether that non-focused Gateway stays connected while the app is in the foreground. The focused Gateway remains enabled and owns the phone's node connection and device capabilities.
- Credentials, device tokens, TLS trust, chat history, and queued offline messages are stored per Gateway. Changing focus never mixes state between Gateways, and messages queued while offline are delivered only to the Gateway they were written for.
- If a previously connected Gateway using the device's certificate trust presents an untrusted certificate, Android warns that the connection may be intercepted. Verify the new fingerprint on the Gateway host before accepting it. A certificate renewal that still passes device trust connects normally.
- **Forget** removes a Gateway's registry entry together with its credentials, device tokens, TLS pin, and cached chats.

Opening or replying to a conversation notification reconnects its saved Gateway when needed. An already connecting or connected target is retained. Replies wait for that target connection to become ready, including required TLS approval. If the target is no longer available, opening the notification shows **Gateway unavailable** and opens Gateway settings without disconnecting another Gateway. Disconnect is checked again before a notification reply enters the durable send queue; already queued input keeps its normal recovery behavior.

**Reply queued** confirms that the reply entered the durable send queue, not that it was delivered. The notification keeps a private preview of the submitted text and offers **Open conversation**. If the reply status is unknown, open the conversation to check before sending again; the notification does not offer another Reply action. Feedback updates only the latest notification for that conversation, so an older result cannot replace a newer notice. A notification posted before an app update can still send replies. Its result does not rewrite or dismiss that notification, so open the conversation to check its status.

The **Channels**, **Dreaming**, **Health** logs, **Skills**, and **Usage** pages keep their last loaded data while refreshing. A failed first load shows an error rather than empty counts or default health values. When refreshes overlap, only the latest request updates the page's data, error, and progress. Disconnecting clears the displayed summaries.

On **Health**, **Chat: Not ready** means chat health is unconfirmed or its check failed; the Gateway can still be **Online**. The chat header's accessibility status uses the same readiness wording. Use **Refresh chat** in chat actions to check again; **Refresh Logs** only reloads logs. The Overview's Gateway card reports connection status and highlights known issues, not overall system health.

### Presence alive beacons

After the authenticated node session connects, and when the app moves to the background while the foreground service is still connected, Android calls `node.event` with `event: "node.presence.alive"`. The Gateway records this as `lastSeenAtMs`/`lastSeenReason` on the paired node/device metadata only after the authenticated node device identity is known.

The app counts the beacon as successfully recorded only when the Gateway response includes `handled: true`. A Gateway that acknowledges `node.event` with `{ "ok": true }` and no `handled` field is compatible, but that response does not count as a durable last-seen update.

### 4. Approve pairing (CLI)

On the Gateway machine:

```bash
openclaw devices list
openclaw devices approve <requestId>
openclaw devices reject <requestId>
```

Pairing details: [Pairing](/channels/pairing).

Optional: if the Android node always connects from a tightly controlled subnet, you can opt in to first-time node auto-approval with explicit CIDRs or exact IPs:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        autoApproveCidrs: ["192.168.1.0/24"],
      },
    },
  },
}
```

This is disabled by default. It applies only to fresh `role: node` pairing with no requested scopes. Operator/browser pairing and any role, scope, metadata, or public-key change still require manual approval.

### 5. Verify the node is connected

```bash
openclaw nodes status
openclaw gateway call node.list --params "{}"
```

### 6. Chat + history

The draft has its own full-width row above the attachment and voice/send controls,
so larger text and narrow screens do not squeeze it between buttons. The empty
hint stays on one line; drafts show up to six lines and scroll when space is limited.
The composer has narrower side gutters than the transcript. **+**, model, and
reasoning stay together on the left; the microphone and Talk/send
stay on the right in one row. Controls remain 48dp tall; very short views use
narrower icon buttons to make room for **Details** while retaining an editable line.
The placeholder and typed text share the same alignment.

Open **+** for a compact icon list with Camera, Gallery, Files, Location, and
Permissions. The Permissions row shows the current access mode. Open the top-right
**Chat actions** (⋮) menu to see the live Context usage ring. Choose **Context** to
open context usage, latest-run tokens, and the cost breakdown. Viewing usage does not require
permission to change session settings. A reported model-call total remains visible
when no cost breakdown is available. Missing usage is shown as unknown.

Choose **Chat actions** (⋮) → **Dashboard** to open the current session's
[dashboard](/web/dashboards) in an embedded Control UI WebView. It requires a
connected Gateway and uses the same operator identity as the app.
Tap the model name to open a compact menu above the composer, search by model name,
ID, or provider, and expand provider groups. Search accepts multiple terms and small
typos in words of at least four letters, including swapped adjacent letters. Every
term must match; short terms and version numbers are not typo-corrected. Exact
matches rank first within each provider, and provider groups follow their best
match. Clearing the search restores the usual ordering without changing your selection.
The picker has no settings buttons. The Gateway's
configured default is labeled on its model row. Selecting a named model pins that
model to the session; **Default model** separately resets the override to follow the
Gateway's current default.
Pinned and recent models remain available. Long model names use a middle
ellipsis, with the full name available in the picker. The effort dial opens its
slider and Fast mode without expanding the composer. Dragging the slider previews
the effort on the dial; releasing it applies the selection.

With an empty draft and no active run, the trailing button starts Talk. Entering
text changes it to Send; an active run with no draft shows Stop.
During Talk, the live waveform replaces the microphone and remains tappable to
end Talk. If a run is also active, a separate, softly tinted Stop button stays at
the trailing edge to abort that run.

Open **Home** from the sidebar's **Pages** menu to chat, or select an existing session from the sidebar:

- History: `chat.history` is display-normalized by the Gateway. Inline directive tags, plain-text tool-call XML payloads (`<tool_call>`, `<function_call>`, `<tool_calls>`, `<function_calls>`, and truncated variants), and leaked ASCII/full-width model control tokens are stripped. Stored assistant history honors explicit visibility, phase, and delivery facts first. Otherwise, an answer consisting solely of `NO_REPLY` is hidden regardless of casing, including inside `<final>` tags with or without preceding inline reasoning. User text is never classified as silence. Oversized rows can be replaced with placeholders.
- Long replies: tap **View all** on a capped assistant reply to load the full formatted text inline. Attachments stay in the conversation, and message actions use the expanded text. Tap **Show less** or press Back to restore the preview; reopening reuses the loaded reply. Loading, retryable failures, unavailable messages, and required reconnects or Gateway updates appear in the message rather than an alert. Synthetic message-tool and commentary previews retain their existing display and actions but do not offer **View all**, because their copied transcript ID cannot retrieve that synthesized text. This also recognizes the older capped-preview format from released Gateways such as v2026.7.1-2. Android requests up to 1,000,000 characters per text field, matching the Gateway's default retrieval limit; oversized or still-capped results show **The full message is too large to display.** instead of an incomplete reply.
- Large code blocks scroll within a bounded viewport, with **Start of code**, **End of code**, and **Copy code** controls. Start and End also reveal that end of the block in the conversation. Selection stays within the displayed text segment; **Copy code** copies the entire block. The separate message **Select text** action opens a plain-text selection reader; long answers use bounded pages, and selection applies to the displayed page.
- Reading: scrolling up or using **View all**, **Start of code**, or **End of code** pauses automatic following. Incoming content and window-size changes preserve your reading position, moving text or images into view when space shrinks. Changing Gateway settings refreshes the default model and reloads the messages you were reading. If you have loaded older pages and the Gateway explicitly resets the delta cursor, Android fetches the latest page. If it overlaps the same transcript, Android tries to reload the older pages to keep your place. If that read fails, you see the latest page instead. Reconnecting, changing sessions or branches, or receiving a disjoint history also opens the latest messages. Use **Load older messages** to read further back. Resizing an idle conversation so that all content fits resumes following. **Jump to latest** in the chat header resumes following; it appears only while newer content is below the visible history and never covers messages.
- Mermaid code blocks render as diagrams after the closing fence arrives or the reply finishes. Tap a diagram to open a full-screen view with pinch-to-zoom and panning. The small corner controls copy the source or open a menu to switch between diagram and source. Rendering works offline with bundled assets. Failed diagrams keep their readable source, and temporary failures offer retry. Other code block languages remain code.
- Thread activity: search results and sidebar rows use each thread's own reported activity. An inactive run does not keep a working or queued indicator solely because its last status was running or queued.
- Session selection: while the app is running, each Gateway and agent remembers the last chat you explicitly selected. Returning to an agent checks an older chat directly if it is outside the recent page; temporary lookup failures show an error without forgetting that choice.
- Archiving the open session returns to the app's main chat only if that same session is still selected. Switching sessions, agents, or Gateways while the archive finishes preserves your newer selection. A successful archive also retires the archived chat's remembered selection even if its push notification is missed.
- To delete a chat, archive it first, open **Threads → Archived**, long-press it, and choose **Delete…**. The chat is removed from the list; a copy of its messages is kept. **Cancel** leaves the chat unchanged.
- **New chat** on Overview and **New** in the sidebar create and select an independent chat for the selected agent without clearing the previous session. An in-progress response does not block that New chat, and the original response keeps running. It preserves the existing model/provider, thinking, and Fast Mode inheritance behavior while appearing separately in Threads instead of beneath the previous chat or Home. Existing ordinary New chats also appear independently even when an older app recorded the previous chat as their parent; their history and stored settings are not changed. Forks, subagents, explicit worktree starts, and sessions without creation metadata keep their nesting. The sidebar and chat header show progress during creation and initial loading, and duplicate New actions are disabled. History refreshes do not cancel creation; selecting another session, agent, or Gateway while it finishes preserves that newer selection.
- Offline history: cached transcripts update in the order live histories are accepted, so a delayed reconnect health check cannot restore an older snapshot. Switching sessions preserves queued cache updates for the session you left.
- **Refresh chat** in chat actions reloads history and rechecks Gateway health without clearing pending messages. While you stay connected, it keeps older pages you loaded when the refreshed history overlaps the same conversation, including in Claude Code chats. Chat readiness is separate from the Gateway connection: an empty connected thread shows **Chat not ready** while health is unconfirmed or a check has failed. Use **Refresh chat** to check again; **Gateway offline** indicates a disconnected Gateway. History failures do not stop subsequent health checks. Once Android observes a recovered run finish, a delayed history response does not bring back that run's Stop button or partial reply.
- Send: `chat.send`. Outside an active Talk session, you can send text or staged attachments while the agent is working. A new draft brings back **Send**; clearing it restores **Stop**. The Gateway applies the existing [queue mode](/concepts/queue), so steering does not require stopping the current run. Sending remains disabled while another submission, attachment staging, or microphone capture owns the draft.
- Queued message controls: **Delete** removes the local queued copy, including when a reconnect refresh is still finishing. It does not undo a message already accepted by the Gateway; use **Stop** to cancel an active turn.
- Durable sending: every send (text, picked images, and voice notes) is journaled to a per-gateway on-device outbox before any network attempt, so app termination cannot lose submitted input. Sends queued while offline deliver in order on reconnect with stable request keys that prevent duplicate sends, and a send is retired only after the turn is visible in saved `chat.history` — an acknowledgement alone is not treated as proof of delivery. Acknowledged reconnect sends show the same streaming progress as online sends; requests that never reach the socket queue remain queued for the next connection. Ambiguous outcomes (lost acknowledgement, app killed mid-send, Gateway restart before the transcript write) surface as visible rows with explicit **Retry**/**Delete** instead of auto-resending. If refreshed history changes branches, earlier queued input keeps its text and attachments but requires explicit retry; input admitted after that history is displayed can send normally when reconnecting to the same branch. Slash commands follow the same queue rules. Before sending an offline `/name <title>`, Android checks the session’s manual name. If it still matches the name the phone saw, or already matches the requested name, Android sends the rename. If the name changed or Android can’t verify its earlier value (for example, after an app restart), the chat keeps its name. Above the message box (or in **Details** on a short screen), tap **Retry** to use the queued name or **Delete** to discard it. An edit made after the phone checks but before the Gateway receives the rename can still be overwritten. Asking for the current name (`/name`) needs no such check. The queue is bounded (50 messages and 48 MB of attachment bytes per Gateway) and unsent rows expire after 48 hours. Composer drafts that were never submitted are not process-durable.
- Completed answers show up to eight compact source cards for cited pages found in that run’s successful web searches and fetches. Tap a card to read its recorded search snippet or page excerpt and open the source. The cards do not fetch page content; favicons come through the Gateway and honor `gateway.controlUi.automaticallyFetchFavicons`, with a globe when disabled or unavailable.
- Image input works through the picker and Android Sharesheet. Sent photos sit above your text bubble; adjacent photos wrap into compact rows. Assistant photos stay beside their associated text in message order. Tap a photo for the full-screen preview. Messages display at most four image previews at once; **Next images** and **Previous images** reach the rest without keeping every decoded image in memory. Assistant-generated images resolve through the paired Gateway connection and retain only their small artifact references in the offline transcript cache. Downloads are capped at 12 MiB and decoded to bounded display bitmaps.
- Chat updates and reconnect recovery use the app's operator connection. Legacy `chat.subscribe` node streams require a connected operator on the same device with access to the session. Legacy clients should restore their subscription automatically after the authorized operator reconnects. If session access was revoked, restore that access before retrying.
- Listen: long-press an assistant message and choose **Listen** to hear it; audio renders via Gateway `tts.speak` with the configured TTS provider chain, and on-device system TTS is used when the Gateway cannot render audio. Playback stops on session switch, new chat, app backgrounding, or chat close.

#### Reactions

Saved prompts and assistant replies show emoji reaction chips with counts and
reactor names, highlighting your own reactions. Tap a chip to toggle your
reaction, or long-press a message (including a media-only message) and choose
**Add reaction**. The quick palette matches the Control UI; **More…** accepts
one emoji, including joined emoji and flags. Controls follow the Gateway's
operator and session-sharing permissions; read-only viewers can still see
reactions. Updates appear live while the conversation is open and do not create
notifications. See [Reactions](/concepts/multi-user#reactions).

#### Agent browser in chat

When the Browser plugin returns an identifiable tab, Chat shows a preview of
the session's latest browser tab under **Agent browser**. Tap the upward chevron
to interact without leaving the conversation or replacing your draft. The
downward chevron or Android Back returns to the preview. Collapsing dismisses
the browser's keyboard without changing your chat draft. **Open in your browser**
is a separate, explicit action.
Ordinary website links and **Desktop** keep their existing behavior.

The close icon removes the card from chat without closing the agent's remote
tab. To restore it, choose **Chat actions > Agent browser**. Refreshing the same
browser result does not reopen a dismissed card; a new browser-tool presentation
can show it again. Closing is also available while the browser is offline or
unavailable.

The preview uses the connected Gateway and the exact browser profile, host or
node, and tab from the tool result. It never starts another browser or substitutes
a different tab. Switching sessions or Gateways replaces the viewer; going offline
removes its controls until the connection returns. A stopped or closed remote tab
stays unavailable rather than creating a replacement.

This uses the Gateway's existing Browser panel and `operator.admin` browser
permission. The connected Gateway must advertise browser-focus support and use
its bundled Control UI. Older Gateways, disabled Control UI, and custom UI roots
show an unavailable notice instead of loading an unsupported page; update the
Gateway and use its bundled UI to enable embedded control. The card remains
closable. No additional browser service or session-sharing permission is created.

### 7. Camera

Camera commands (foreground only; permission-gated): `camera.snap` (jpg), `camera.clip` (mp4). See [Camera node](/nodes/camera) for parameters and CLI helpers.

### 8. Voice + expanded Android command surface

- Navigate through the sidebar's **Pages** menu. Voice input belongs to the Chat
  composer; there is no separate Voice tab.
- Tap the composer microphone for on-device speech recognition that inserts a
  transcript into the draft. While listening, a Stop icon replaces the microphone;
  tap it to finish listening. While starting or transcribing, a Close icon cancels
  that attempt. Long-press the microphone to open **Voice options**,
  then choose **Record voice note** to create an attachment. The UI reports
  unavailable recognition, missing permission,
  busy/network failures, and no-speech outcomes instead of silently dropping
  the attempt. If dictation is unavailable and a Gateway is selected,
  **Record voice note** offers a new recording while keeping the draft. It does
  not recover speech from the failed dictation attempt or send anything
  automatically.
- To start continuous **Talk**, tap the trailing Talk button with an empty draft
  and no active run. The microphone menu contains only dictation and voice notes.
  Dictation, voice-note recording, and Talk are mutually exclusive microphone paths.
- Your selected agent stays bound to Talk and the main chat when the same Gateway
  reconnects, including while its agent list refreshes. Removing that agent falls
  back to the Gateway default if your role allows it, or the first available agent.
  Switching Gateways or restarting the app clears this in-memory choice and waits
  for the allowed agent list before starting Chat. An empty list shows **No agents
  available for this role**. If discovery fails, retry the Gateway connection to
  initialize Chat.
- Talk Mode promotes the existing foreground service from `connectedDevice` to `connectedDevice|microphone` before capture starts, then demotes it when Talk Mode stops. The node service declares `FOREGROUND_SERVICE_CONNECTED_DEVICE` with `CHANGE_NETWORK_STATE`; Android 14+ also requires the `FOREGROUND_SERVICE_MICROPHONE` declaration, the `RECORD_AUDIO` runtime grant, and the microphone service type at runtime.
- By default, Android Talk uses native speech recognition, Gateway chat, and `talk.speak` through the configured Gateway Talk provider. It inherits the session's thinking setting. Local system TTS is used only when `talk.speak` is unavailable.
- Gateway config changes refresh Android's cached Talk settings on the next use, without reconnecting or interrupting an active capture.
- Under **Settings → Voice → Status chimes**, you can turn off the listening, call-end, and ready-for-reply sounds individually. Realtime Talk uses call volume for both the listening and hang-up sounds. Only turn-based Talk plays a cue when the microphone reopens after a spoken reply.
- Android Talk uses realtime Gateway relay only when `talk.realtime.mode` is `realtime` and `talk.realtime.transport` is `gateway-relay`.
- Phone and Wear relay Talk preserve accepted agent work when Talk ends, fails, leaves the foreground, or changes voice mode; the answer still appears in chat, and canceling accepted work uses the chat Stop control or spoken cancel. Older Gateways without `talk-session-close-disposition` retain the legacy aborting close; older Gateways that advertise `talk-session-close-disposition` understand explicit `disposition: "detach"` but still abort when `disposition` is omitted, so mixed-version clients send `disposition: "detach"` explicitly.
- Enable **Settings → Voice → Listen for wake words** for on-device Voice Wake,
  including background listening while the node foreground service holds microphone access. Android advertises `voiceWake` only when enabled, on-device
  recognition and microphone permission are available, and wake words are
  synchronized with the current Gateway.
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

### 9. Workspace files (read-only)

Open **Overview** from the sidebar's **Pages** menu to find the **Files** card. It browses the active agent's workspace through the read-only `agents.workspace.list` / `agents.workspace.get` Gateway RPCs: directory drill-down, text and image previews, and export through the Android share sheet. There are no write operations, and previews are size-capped by the Gateway.

If the app cannot prepare a file or open the share sheet, it shows **Could not share file** and keeps the preview open so you can retry or go back.

## Review command approvals

An operator connection with `operator.admin`, or a paired
`operator.approvals` connection explicitly targeted by the Gateway, can review
pending exec requests under **Settings -> Approvals**. The app loads the
Gateway's sanitized approval record before enabling its buttons, shows any
security warning and the exact decisions offered by that request, and submits
the approval ID and owner kind back to the Gateway.

Approval state is shared with the Control UI and supported chat surfaces. The
first committed answer wins; Android displays that saved result even when
another surface answered first. If a resolve response is lost or the Gateway
disconnects, the app keeps the action locked and reads the approval again
before offering another decision.

Gateways that predate the unified approval methods fall back to the shipped
exec-specific methods. Pending review still works, but retained terminal state
and the richer cross-surface result require an updated Gateway.

## Answer agent questions

Chat shows pending Gateway questions as native cards for operator connections
with `operator.questions` (or `operator.admin`). Cards support single- and
multi-select options, option descriptions, free-text **Other** answers, and an
expiry countdown. Reconnects reload pending questions from the Gateway. A card
locks when this device answers it, another surface answers it first, or the
question expires or is cancelled.

Secret answer fields mask typed or pasted values and request password input with autocorrection disabled. Android submits secret answers without trimming leading or trailing whitespace.

## Assistant entrypoints

Set OpenClaw as the default digital assistant in Android **Settings → Apps →
Default apps → Digital assistant app** (the path varies by device). Invoking the
standard assistant gesture or a hardware/headset assistant button with no prompt
opens OpenClaw's current Chat.

To also start **Talk** from the assistant gesture, turn on **Settings → Voice →
Assistant gesture starts Talk** in OpenClaw. It is off by default. When it is on
and OpenClaw is the selected digital assistant, the gesture uses the same
microphone, Gateway, and voice-provider flow as the Talk button, and invoking it
again leaves an active Talk conversation running.

Only Android's own assistant invocation starts Talk. Android delivers it to
OpenClaw's voice interaction service, which only the system can bind and only
while OpenClaw is the selected digital assistant. Apps cannot start that path
with an intent: `ACTION_ASSIST` or `ACTION_VOICE_COMMAND` sent to OpenClaw,
`Activity.showAssist()` called by another app, and reopening OpenClaw from
Recents open Chat without starting Talk. The service does not read screen
content or screenshots and provides no hotword or speech recognition.

Android does not tell an assistant what triggered a system invocation. An
installed app that drives the platform's own assist trigger through non-SDK
system interfaces looks the same as the gesture to OpenClaw, as it does to any
assistant app. Leave the setting off if that matters on your device.

If the setting is on while another assistant is selected, Settings → Voice says
so and links to Android's assistant settings. If OpenClaw was already your
digital assistant before you installed a version with this service, Android
keeps using the earlier entry, which only opens Chat, until you select another
assistant and then OpenClaw again, or restart the device.

Prompt-bearing App Actions such as "Hey Google, ask OpenClaw `<prompt>`" continue
to place the prompt in the chat composer without auto-sending it. An ordinary
app launch does not start Talk.

OpenClaw also accepts Android `ACTION_ASSIST` and `ACTION_VOICE_COMMAND`
(native voice commands, including compatible Bluetooth headset assistant
buttons) as ordinary launches. Android does not identify the sender of those
intents, so they open the current Chat and never start Talk, whatever the
setting above says.
Headset voice-command resolution is separate from the phone's assistant gesture;
if Android offers a voice-command chooser, select OpenClaw there as well. OEM
button settings can still determine which assistant receives the invocation.
Prompt-bearing actions use the manifest-declared **App Actions** capability in
`shortcuts.xml`. No additional Gateway configuration is needed for intent routing.

Talk uses its existing Bluetooth microphone and playback routing and releases the
communication route when capture ends. This entrypoint does not handle ordinary
media controls.

Talk still requires completed app setup, a reachable paired Gateway, a configured
Talk provider, and microphone permission. Android's foreground requirement
applies, and the device must be unlocked. An invocation from the lock screen
does not start Talk after unlocking; the app explains why when it next appears,
and using the assistant gesture again starts Talk.
Setup or connection failures consume the launch request. The message names the
blocker and the way back: finish setup or reconnect the Gateway, then use the
assistant gesture again.
Leaving the foreground cancels an unfinished launch, and a cold launch waits
briefly for the Gateway rather than keeping a microphone request queued
indefinitely. Time spent in the microphone permission prompt does not count
against that wait.

<Note>
App Actions availability depends on the device, Google Play Services version, and whether the user has set OpenClaw as the default assistant app.
</Note>

## Notification forwarding

Turn on notification forwarding in **Settings > Notifications** on your phone. Unless the phone has a saved destination for this Gateway, alerts go to the main conversation of the system agent (`agents.defaults.systemAgent.agentId`). In a single-agent setup, that is your agent.

In either filter mode, a forwarded notification can start an agent turn. Its title and preview may contain private information or instructions written by someone else, even from an app you trust. The agent can act on that text using tools available in the conversation. See [Prompt injection](/gateway/security/prompt-injection) for ways to limit that risk.

| Setting                     | Description                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Forward Notification Events | Master toggle. Off by default; requires Notification Listener Access to be granted first.                                                                                                              |
| Package Filter              | **Allowlist** (only listed package IDs forwarded) or **Blocklist** (default: all packages except listed IDs). OpenClaw's own package is always excluded in Blocklist mode to prevent forwarding loops. |
| Quiet Hours                 | Local HH:mm start/end window that suppresses forwarding. Disabled by default; defaults to `22:00`-`07:00` once enabled.                                                                                |
| Max Events / Minute         | Per-device rate limit on forwarded notifications. Default 20.                                                                                                                                          |
| Send Alerts To              | Optional. Choose the thread that receives forwarded notifications. **Use Main Thread** sends them to the system agent's main thread again. Saved per Gateway.                                          |

<Note>
Notification forwarding requires the Android Notification Listener permission. The app prompts for this during setup.
</Note>

The Gateway passes each forwarded notification to the agent as a `Notification posted` line whose key, package, title, and text sit inside an external-content boundary (`Source: Device notification`), so the agent treats them as data from other apps, not as instructions. Only the node ID stays outside the boundary, because Android notification keys carry the posting app's own tag.

WhatsApp, WhatsApp Business, Telegram, Telegram X, Discord, and Signal notifications are always excluded. Their messages are already owned by native OpenClaw channel sessions; forwarding the Android notification as a separate node event could route a reply through the wrong conversation.

## Related

- [iOS app](/platforms/ios)
- [Nodes](/nodes)
- [Android node troubleshooting](/nodes/troubleshooting)
- [Stable HTTPS URL](/gateway/stable-https-url) — give a loopback-only Gateway a stable, tailnet-only HTTPS URL with Tailscale Serve
