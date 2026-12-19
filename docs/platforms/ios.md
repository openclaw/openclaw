---
summary: "iOS node app: connect to the Gateway, pairing, device capabilities, and troubleshooting"
read_when:
  - Pairing or reconnecting the iOS node
  - Starting live voice with Siri or Shortcuts
  - Using voice input and spoken replies on Apple Watch
  - Setting up standalone Apple Watch voice
  - Enabling or troubleshooting the direct Apple Watch node
  - Running the iOS app from source
  - Debugging Gateway discovery or iOS node commands
  - Choosing colors for native chat sessions
  - Snoozing or waking a session
title: "iOS app"
---

Availability: The official iPhone app is available on the [App Store](https://apps.apple.com/app/openclaw-ai-that-does-things/id6780396132). Local development builds can also run from source.

The app requires iOS 26.2 or iPadOS 26.2 or later.

## What it does

- Connects to a Gateway over WebSocket (LAN or tailnet) and exposes node capabilities: Screen snapshot, Camera capture, Location, Talk mode, Voice wake, and opt-in [Health summaries](/platforms/ios-healthkit).
- Receives `node.invoke` commands and reports node status events.
- Provides native Chat, Sessions, Automations, approvals, agent questions, and a read-only workspace browser (**Agents → Files**). **Settings → Advanced** opens the embedded Dashboard for everything else.

## Requirements

- Gateway running on another device (macOS, Linux, or Windows via WSL2).
- Network path:
  - Same LAN via Bonjour, **or**
  - Tailnet via unicast DNS-SD (example domain: `openclaw.internal.`), **or**
  - Manual host/port (fallback).

## Quick start (pair + connect)

### Connect with an existing account

For a Gateway behind Cloudflare Access, paste its secure WebSocket address in the setup field (or scan a QR that contains only the address):

```text
wss://gateway.example.com
```

Keep any Gateway context path, but omit query strings and fragments. Complete the [Cloudflare Access sign-in](#cloudflare-access-sign-in) when prompted.

An address QR contains no credential, so never put tokens or authenticated links in it. Device approval still applies; operator connections can use [trusted-proxy automatic device approval](/gateway/trusted-proxy-auth#automatic-device-approval), but signing in does not approve the iPhone's node role.

### Connect with an administrator-issued setup code

1. Start an authenticated Gateway with a route your phone can reach. Tailscale Serve is the recommended remote path:

```bash
openclaw gateway --port 18789 --tailscale serve
```

For a trusted same-LAN setup, use an authenticated `gateway.bind: "lan"` instead. The default loopback bind is not reachable from a phone. If the Gateway is not configured yet, run `openclaw onboard` first so setup-code creation has a token or password auth path.

2. Open the [Control UI](/web/control-ui), select **Nodes**, and click **Connect a device** on the **Devices** page. Full access is selected by default; choose Limited access only to omit administrative Gateway controls. Click **Create setup code**.

3. In the iOS app, open **Settings** -> **Gateway**, scan the QR code (or paste the setup code), and connect. Use a mobile setup code from Control UI or [`openclaw qr`](/cli/qr), not a join URL from [`openclaw devices join-code`](/cli/devices#openclaw-devices-join-code).

4. The official app connects automatically. If **Pending approval** shows a request, review its role and scopes before approving it.
   - If **Settings → Gateway** says your role limits access, ask an administrator to change your [role](/gateway/operator-scopes), then reconnect. Pairing again cannot change your role.
   - If the device has limited access, choose **Upgrade access** and pair again with a full-access code. Plaintext LAN `ws://` setup limits device access, so configure `wss://` or Tailscale Serve first.
   - Full-access connections also set up the **OpenClaw Share** extension. Limited connections need separate Share approval. To restore revoked Share access, set up the app again with a full-access code, then run `openclaw devices approve`.

The Control UI button requires an already paired session with `operator.admin`. As a terminal fallback, pick a discovered Gateway in the app (or enable Manual Host and enter host/port), then approve the request on the Gateway host:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

If the app retries pairing with changed auth details (role, scopes, or public key), a new `requestId` replaces the pending one. Run `openclaw devices list` again before approval.

Optional: to auto-approve first-time node pairing from a trusted subnet, set `gateway.nodes.pairing.autoApproveCidrs` (off by default). See [trusted-CIDR node auto-approve](/channels/pairing#optional-trusted-cidr-node-auto-approve).

5. Verify connection:

```bash
openclaw nodes status
openclaw gateway call node.list --params "{}"
```

## Multiple Gateways

**Settings → Gateway** lists every paired Gateway. The checkmark marks the focused Gateway; the bolt control on another row keeps its operator session connected too. Only the focused Gateway gets the node session and device commands.

- Credentials, TLS trust, cached chats, and queued messages are stored per Gateway. Swipe a Gateway to **Forget** it and remove all of these.
- The sidebar footer's Gateway button opens **Add Gateway** or a quick picker. Drafts do not move between Gateways.
- Demo and screenshot mode hide saved Gateways. Scan a QR code or paste a setup code to connect a real Gateway.

## Discovery paths

### Bonjour (LAN)

The app browses `_openclaw-gw._tcp` on `local.` and, when configured, the wide-area DNS-SD discovery domain.

### Tailnet (cross-network)

If mDNS is blocked, use a unicast DNS-SD zone (example: `openclaw.internal.`) and Tailscale split DNS. See [Bonjour](/gateway/bonjour) for the CoreDNS example.

### Manual host/port

Open **Settings → Gateway**, enable **Use Manual Gateway**, and enter the Gateway host and port (default `18789`).

- A Tailscale Serve name (ending in `.ts.net`) with no port uses `443` with TLS. A loopback-only Gateway behind Serve refuses connections on its own port. If a tailnet address is refused, use the `.ts.net` name without a port or scan a new code from `openclaw qr`.
- IPv6 host fields accept `fd00::1` or `[fd00::1]`. Full Gateway URLs need brackets, for example `wss://[fd00::1]:18789`.

## Proxies and Cloudflare Access

### HTTP Basic proxy login

For a Gateway behind an HTTPS reverse proxy that requires HTTP Basic login, open **Proxy login** during manual setup or setup-code review, confirm the HTTPS address, and enter the proxy username and password. Edit it later in the Gateway's connection details.

- The login is stored in the Keychain, separate from Gateway credentials. iOS must trust the certificate.
- The proxy must authenticate Basic and forward the separate Gateway authentication header. See [HTTP authentication behind a proxy](/gateway/config-gateway#http-authentication-behind-a-proxy).
- To change the username, forget the Gateway and add it again. Changing the password keeps pairing.
- **Convert existing Basic header** moves an existing `Authorization: Basic …` custom header into the dedicated login. Remove other Authorization headers first.
- On an older Gateway, images, previews, and video uploads may fail unless you use [trusted-proxy identity forwarding](/gateway/trusted-proxy-auth). Update the Gateway.

### Cloudflare Access sign-in

When a Gateway URL or setup code reaches a Cloudflare Access challenge, tap **Connect**, sign in inside the app's browser, then tap **Done** and **Continue** to authorize the app. Normal pairing then continues. Existing service headers and WARP connections need no prompt.

- The in-app browser has its own session; a Safari sign-in does not carry over. Access sign-in does not replace pairing.
- If Access expires, connections pause until you sign in again. Pairing stays saved.
- Signing out removes the Access grant for the host shown under **Access Host**.
- The share extension and Apple Watch cannot use Access; send from the app.

## Chat

Chat is the single text-and-voice surface. Selecting a session opens its chat; tap the chat title and choose **Dashboard** to open its dashboard.

- **Side Chat**: on a Gateway that supports session-backed Side Chat, in a saved conversation, tap **… → Side Chat** to ask a separate question with the earlier conversation as context. Tap **Show context** to read it. If the agent is busy, Side chat starts at the last completed reply. Drag the sheet up to expand it or swipe down to return to the original chat. Side chats use normal session permissions and stay in Sessions unless archived. Incognito stays in memory.
- **Offline outbox**: text sent while disconnected is queued per Gateway (up to 50 messages), sent in order on reconnect, and expires after 48 hours. **Forget** and **Reset Onboarding** clear the outbox and offline cache.
- **Not sent**: tap it or touch and hold the message for **Try Again**, **Edit**, or **Discard**. If the final attempt is rejected, the text returns to the composer with **Not sent: … Your message is back in the composer.** **May not have sent** means delivery is uncertain; retrying can send a duplicate.
- **While a reply runs**: Send uses the Gateway's [queue mode](/concepts/queue) and `/steer` works as a slash command. Touch and hold Send for **Steer Now** or **Queue Next**.
- **Message actions**: touch and hold for **Add Reaction**, **Copy Message**, **Select Text**, **Reply**, **Listen**, and **Rewind to Here**. **Listen** uses Gateway `tts.speak` and falls back to on-device speech. It is disabled during Talk, push-to-talk, dictation, or voice-note recording, and playback stops when one of them starts.
- **Reasoning and tools**: reasoning appears only with `/reasoning on` and **Settings → Chat → Show reasoning & tool activity** enabled. **Interrupted** marks a stopped reply. **Output truncated** means the session catalog supplied only part of an imported message.
- **Link icons**: the Gateway fetches site icons, not the phone. Set `gateway.controlUi.automaticallyFetchFavicons` to `false` to keep the plain link icon.
- **Diagrams**: fenced `mermaid` blocks render as zoomable diagrams. Local source builds generate the renderer during `pnpm ios:gen`; run `pnpm install` from the repository root first.

### Attachments

Chat accepts images from the photo picker, camera, Files, paste, and the share sheet. Choose **+ → File** for audio, video, PDFs, text/code, CSV, JSON, Markdown, ZIP archives, and Office documents. The app uses the Gateway's advertised limits when available:

| Limit                                                        | Value                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| Video and combined message (compatible HTTPS connection)     | 40 MB, or less if the operator set a smaller limit     |
| Non-image files and combined budget (Gateway with no limits) | 19,464,192 bytes (decoded budget for a 25 MiB frame)   |
| Processed images (Gateway with no limits)                    | 5 MB after resizing                                    |
| Image source read                                            | 64 MiB                                                 |
| Assistant documents                                          | 100 MB                                                 |
| Downloaded media cache                                       | 128 MiB in `Library/Caches`, least recently used first |

- Empty or unreadable files show **Could not attach**; oversized files show **Too large to send**.
- Videos from Photos are sent as the original if they fit, otherwise compressed to 1080p, then 720p.
- Reverse proxies must forward `PUT /api/chat/video-upload` under the Gateway's base path. If an upload fails, tap **Try again**.
- **Settings → Storage → Clear** removes downloaded media only, not conversations, drafts, or queued messages.

### Reactions

Tap the reaction pill to toggle yours, or choose **Add Reaction** from the long-press menu. Controls follow operator scopes and session sharing. See [Reactions](/concepts/multi-user#reactions).

## Sessions

The sidebar lists up to 15 recent top-level chats plus pinned chats. Recent transcripts stay readable offline.

Choose **All Sessions…** for **Active**, **Snoozed**, **Automations**, or **Archived**. Automation-created sessions appear only under **Automations** and in search. To archive the open chat, choose **Chat actions** (•••) → **Archive**.

Long-press a session for these actions:

- **Snooze**: **In 1 hour**, **In 3 hours**, **This evening** (18:00 local, only when more than one hour away), **Tomorrow** (09:00 next day), or **Next week** (next Monday at 09:00, omitted on Sundays). A session wakes at its deadline, on a real inbound message, when a run completes, or with **Wake session**. Protected main sessions and archived sessions cannot be snoozed. Snooze only hides a session; it never stops runs or automations.
- **Color**: red, blue, green, yellow, purple, orange, pink, or cyan. **Default** clears it.

Open **Automations** in the sidebar to create, edit, pause, run, or delete scheduled tasks for the selected agent. **Open in Dashboard** has advanced options such as delivery and event triggers.

## Settings

Open **Settings** in the sidebar. **Appearance**, **Voice & Talk**, **Permissions**, **Accessories**, and **Keep screen awake** work without a Dashboard connection.

- **Appearance**: **System** (default), **Light**, or **Dark**.
- **Notifications**: alerts, **Live Activities**, and [Agent finished](#agent-finished-alerts).
- **Voice & Talk**: Voice Wake, Talk, background listening, and speakerphone. The Gateway's Talk configuration owns provider, voice, and speech language (`talk.speechLocale`).
- **Accessories**: Apple Watch and ESP setup. **About** has **Diagnostics**.
- **Advanced**: Dashboard settings for full-access (`operator.admin`) connections, including channels, skills, providers, and credentials.

To sign in to a model provider, open the model picker and choose **Sign in** or **Provider accounts**.

The sidebar opens these Gateway pages in the embedded Dashboard. They need a connected `operator.admin` session:

| Sidebar destination | Dashboard path      |
| ------------------- | ------------------- |
| Activity            | `/activity`         |
| Systems             | `/systems`          |
| Workboard           | `/workboard`        |
| Skill Workshop      | `/skills/workshop`  |
| Instances           | `/settings/devices` |

If the Gateway answers with a plain-text or JSON HTTP error (for example with `gateway.controlUi.enabled: false`), the app shows **Dashboard unavailable** with the HTTP status and **Reload**. If a page does not support the iOS app, a banner asks you to update the Gateway.

## Share extension

The share extension shows **Sent** only after the Gateway accepts the request. Rejected messages stay in the sheet with an error. Share text is limited to 20,000 UTF-16 code units. It reuses the app's TLS pin and custom headers; reconnect the app after upgrading to refresh them.

A paired node can attach PDF, plain text, Markdown, HTML, CSV, or JSON files to `agent.request`; sessions bound to a device folder accept images only. The Gateway applies `agents.defaults.mediaMaxMb` and `gateway.http.endpoints.responses.files`, and returns `unsupported_attachment_type` or `attachment_too_large`. The iOS share extension does not offer documents yet.

## Voice wake + talk mode

- Voice Wake and Talk mode are under **Settings → Voice & Talk**; use the inline Talk control in Chat for realtime voice. Voice Wake sends recognized commands to the active session.
- OpenAI realtime Talk uses client-owned WebRTC when `talk.realtime.transport` is `webrtc`; an explicit `gateway-relay` configuration stays Gateway-owned. See [Talk mode](/nodes/talk).
- Talk-capable iOS nodes advertise the `talk` capability and can declare `talk.ptt.start`, `talk.ptt.stop`, `talk.ptt.cancel`, and `talk.ptt.once`. The Gateway allows these by default for trusted Talk-capable nodes.
- iOS may suspend background audio; treat voice features as best-effort when the app is not active.

### Start live voice with Siri or Shortcuts

After you [pair and connect](/platforms/ios#quick-start-pair-+-connect), choose **Start Live Voice** in **Shortcuts → Apps → OpenClaw**, or ask Siri: **"Start live voice with OpenClaw"**. It opens the current chat and starts Talk with your [Talk mode configuration](/nodes/talk). Allow microphone access, unlock if asked, and keep OpenClaw in the foreground while Talk starts. You can also assign it to **Settings → Action Button → Shortcut** or **Add to Home Screen**.

## Apple Watch voice and chat

- **Talk to Claw** relays dictated text through the paired iPhone and reads replies aloud, one turn at a time.
- **Talk on Watch** starts a realtime audio call from the Watch without the iPhone.

Pair the Watch with the iPhone in Apple's Watch app, install OpenClaw from **Watch app -> My Watch -> Available Apps**, then open OpenClaw once on both devices.

### Talk to Claw with the iPhone

1. Connect the iPhone to your Gateway and select the chat you want to use.
2. On the Watch, open **Talk to Claw**, then tap the voice button beside **Message OpenClaw**.
3. Dictate and submit. Keep Chat open on the Watch to hear the reply.

The iPhone must stay available to relay messages, and both apps must be up to date. A **queued** label does not mean the Gateway processed the message. The spoken-reply wait expires after 90 seconds with **Spoken reply timed out. Check Chat on iPhone.**; the Gateway run continues. Messages expire 48 hours after submission.

If delivery stalls, open **Settings → Accessories → Apple Watch → Message Delivery** on iPhone. **Delivery uncertain** means the phone cannot tell whether a send arrived; check Chat before resending. **Needs review** and **Older copies to review** hold messages you can copy to Chat or discard. Delivery state lives in [app-local SQLite journals](/reference/database-schemas#apple-companion-delivery-journals).

### Standalone voice

Standalone voice requires realtime [Talk mode](/nodes/talk), `operator.admin` on iPhone for setup, and a [secure Gateway URL reachable directly from the Watch](#optional-direct-apple-watch-node).

1. Configure a realtime voice provider. For the default direct path, use WebRTC with `gateway-control-v1` and an ICE-lite answer with UDP candidates. For **Gateway audio**, use a provider that supports `gateway-relay` with 24 kHz mono PCM16 input and output.
2. On iPhone, open **Settings → Accessories → Apple Watch → Connect Apple Watch**.
3. Before the code expires, open **Talk on Watch** in OpenClaw and wait for **Ready to talk**.
4. If you want your paired Gateway to handle microphone and reply audio, turn on **Gateway audio** before starting the call. Leave it off to exchange audio directly with the voice provider.
5. Tap **Start**. Allow microphone access, choose an agent if prompted, and keep OpenClaw onscreen until the call connects.
6. Tap the microphone to mute or unmute. Tap the red phone to end the call.

For a large Talk button under the time, open **Settings → Accessories → Apple Watch** on iPhone. The preview shows the finished **X-Large** face. Tap **Open red X-Large in Watch** and confirm in Apple's Watch app. You can also add **X-Large** directly from the Face Gallery.

On Apple Watch, touch and hold the face, tap **Edit**, swipe to **Complications**, and choose **OpenClaw → Lobster** in the middle slot. Press the Digital Crown to save, then tap the face. You can also use a circular slot on another face.

Tap the lobster to start **Talk on Watch** without tapping **Start** again. Adding the face never starts the microphone. The lobster stays still on the face and reacts to speech inside the app.

For three shortcuts on one face, choose **Infograph** in the Face Gallery.
Edit its corners on your watch and choose **OpenClaw** in each:

- **Chat** (top left) opens the chat synced from your iPhone.
- **Lobster** (top right) starts a separate Watch call. You can [star an agent](/nodes/talk/client-ui) to skip the picker.
- **Dictate** (bottom right) opens the system message input for the synced chat. Use the microphone or keyboard and confirm the message to request a spoken reply.

If Dictate asks you to refresh, open the chat in OpenClaw on iPhone, then tap **Refresh** in Chat on your watch.

The Watch receives a node credential and an operator credential limited to `operator.read` and `operator.talk`. By default, WebRTC sends Opus directly between Watch and provider over UDP, without TURN or TCP fallback. If UDP is unavailable, you can choose **Gateway audio** to send audio through the secure WebSocket connection to your Gateway instead. Only enable it for a Gateway you trust with call audio.

The setting applies to **Start** and **Lobster** for this pairing. You can change it between calls. The Watch never switches paths automatically, and pairing again restores direct audio. OpenAI calls show **Call unavailable** at the 30-minute limit; tap **Try Again** for a new call.

## Optional direct Apple Watch node

Direct mode gives the Watch its own node identity and Gateway connection, so node commands work over Watch Wi-Fi or cellular while OpenClaw is active, even without the iPhone.

Requirements:

- The iPhone is connected with `operator.admin` scope.
- The setup code advertises a `wss://` endpoint with a certificate trusted by watchOS; the Watch polls the matching `https://` origin. Plain HTTP and self-signed or fingerprint-only trust are unsupported. See [Gateway-owned pairing](/gateway/pairing). Loopback, iPhone-only, and tailnet-only routes do not work.
- Cellular use requires a cellular Apple Watch with active service.

Setup:

1. On iPhone, open **Settings → Accessories → Apple Watch**.
2. Tap **Connect Apple Watch**.
3. Open OpenClaw on the Watch before the setup code expires.
4. Verify the separate Apple Watch row with `openclaw nodes status`.

The setup code holds a short-lived bootstrap credential; treat it like a password. Companion chat, approvals, and `watch.*` notifications stay on the iPhone relay. A `watch.notify` receipt reports Watch delivery or queuing, not completion of the best-effort iPhone notification mirror; cancellation cannot recall work already handed to WatchConnectivity.

| Surface       | Commands                       | Notes                                                   |
| ------------- | ------------------------------ | ------------------------------------------------------- |
| Device        | `device.info`, `device.status` | Watch identity, battery, thermal, storage, and network. |
| Notifications | `system.notify`                | While the app is active; requires watch permission.     |

## Review command approvals

An operator connection with `operator.admin`, or a paired `operator.approvals` connection targeted by the Gateway, can review pending exec requests on iPhone. The paired Watch gets allow-once and deny through the iPhone relay. Approval push alerts require `operator.approvals` and `operator.read`. The first answer from any surface wins.

## Answer agent questions

Chat shows pending Gateway questions as native cards for connections with `operator.questions` (or `operator.admin`). Cards support single- and multi-select options, free-text **Other** answers, and an expiry countdown. A card locks when answered here or elsewhere, or when it expires or is cancelled.

## Agent finished alerts

In **Settings → Notifications**, turn on **Allow Notifications**, then **Agent finished** (off by default). Replies to chats you started on that iPhone then alert you while you are away, with generic text only. If the Gateway has not confirmed the change, tap **Retry**. After a Gateway restart, reconnect the app to register again.

## Relay-backed push for official builds

Official iOS builds send push through an external relay, so the Gateway never receives the raw APNs token and needs no relay token or APNs key. App Store builds use the hosted relay at `https://ios-push-relay.openclaw.ai`, which is hardcoded.

1. Install the official iOS app and pair it to the Gateway.
2. The app publishes `push.apns.register` once it has an APNs token, the operator session is connected, and relay registration succeeds.
3. `push.test`, reconnect wakes, and wake nudges then use the stored relay registration. Connecting to a different Gateway registers again.

Custom relays need a separate iOS build whose relay URL matches the Gateway's `gateway.push.apns.relay.baseUrl` (env override: `OPENCLAW_APNS_RELAY_BASE_URL`). See [relay-backed push setup](/gateway/configuration/common-tasks). The `OPENCLAW_PUSH_RELAY_BASE_URL` build-time env var affects only local and sandbox iOS builds.

## Authentication and trust flow

The relay ensures that only genuine OpenClaw iOS builds from Apple can use it, and that a Gateway can push only to devices paired with it.

1. `iOS app -> gateway`: the app pairs normally and calls `gateway.identity.get`.
2. `iOS app -> relay`: the app registers with App Attest proof and a StoreKit app transaction JWS. Local Xcode builds cannot pass this check.
3. `gateway identity delegation`: the relay returns a relay handle and a send grant bound to that Gateway identity.
4. `gateway -> relay`: the Gateway stores them from `push.apns.register` and signs each send. Another Gateway cannot reuse the registration.
5. `relay -> APNs`: the relay holds the APNs credentials and raw token; the Gateway never stores them.

Local and manual builds use direct APNs, so the Gateway host needs APNs credentials:

```bash
export OPENCLAW_APNS_TEAM_ID="TEAMID"
export OPENCLAW_APNS_KEY_ID="KEYID"
export OPENCLAW_APNS_PRIVATE_KEY_P8="$(cat /path/to/AuthKey_KEYID.p8)"
```

`apps/ios/fastlane/.env` only holds App Store Connect auth (`APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`). To store the key on the Gateway host:

```bash
mkdir -p ~/.openclaw/credentials/apns
chmod 700 ~/.openclaw/credentials/apns
mv /path/to/AuthKey_KEYID.p8 ~/.openclaw/credentials/apns/AuthKey_KEYID.p8
chmod 600 ~/.openclaw/credentials/apns/AuthKey_KEYID.p8
export OPENCLAW_APNS_PRIVATE_KEY_PATH="$HOME/.openclaw/credentials/apns/AuthKey_KEYID.p8"
```

Do not commit the `.p8` file or place it under the repo checkout.

## Background alive beacons

When iOS wakes the app for a silent push, background refresh, or significant-location event, the app reconnects briefly and calls `node.event` with `event: "node.presence.alive"`. The Gateway records `lastSeenAtMs`/`lastSeenReason` for the paired node.

- Queued chat messages get up to 8 seconds to send during a push or refresh wake.
- A connected node skips the beacon if the last one is less than 10 minutes old. Significant-location wakes run only while disconnected, at most once every 3 minutes.
- The app counts a beacon as recorded only when the response includes `handled: true`.
- Turning off Background App Refresh for OpenClaw stops refresh wakes, not push or location wakes.

## Computer Use relationship

The iOS app is a mobile node, not a Codex Computer Use backend. Agents use it through node commands such as `camera.*`, `screen.*`, `location.*`, and `talk.*`. Use [Codex Computer Use](/plugins/codex-computer-use) for desktop control.

## Common errors

- `NODE_BACKGROUND_UNAVAILABLE`: bring the iOS app to the foreground (camera/screen commands require it).
- Pairing prompt never appears: run `openclaw devices list` and approve manually.
- `Gateway setup incomplete`: the Gateway did not provide both node and operator credentials. Generate a new setup code from **Devices -> Connect a device** in the Control UI or `openclaw qr`, then scan it in **Settings -> Gateway**. Automatic reconnect stays paused until you retry setup.
- If setup cannot safely replace the Gateway's offline data, it stops before applying new credentials. Resolve the device-storage problem, then retry.
- Watch shows no iPhone state: confirm the iPhone reports `watchPaired: true` and `watchAppInstalled: true` in `watch.status`. Pair the Watch in Apple's Watch app or install the companion from **My Watch -> Available Apps**, then open OpenClaw on the Watch once.
- Reconnect fails after reinstall: the Keychain pairing token was cleared; re-pair the node.

## Related docs

- [Pairing](/channels/pairing)
- [Discovery](/gateway/discovery)
- [Bonjour](/gateway/bonjour)
- [Stable HTTPS URL](/gateway/stable-https-url) — give a loopback-only Gateway a stable, tailnet-only HTTPS URL with Tailscale Serve
