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

- Connects to a Gateway over WebSocket (LAN or tailnet).
- Connection notices (reconnecting or not connected) appear after three seconds, including when returning to the app. Connection attempts are not delayed. Sign-in, pairing, and certificate problems appear immediately.
- Exposes node capabilities: Screen snapshot, Camera capture, Location, Talk mode, Voice wake, and opt-in Health summaries.
- Receives `node.invoke` commands and reports node status events.
- Browses the selected agent's workspace read-only from the Agents surface (Files): directory drill-down, syntax-highlighted text previews, image previews, and share-sheet export. No write operations; previews are size-capped by the Gateway.
- Keeps a read-only offline cache of recent chat sessions and transcripts per paired Gateway. On cold launch, the last known transcript opens immediately, and the sidebar shows the last confirmed list for the same Gateway, agent, and account: up to 50 recent sessions plus any older pinned sessions. Pins keep the Gateway's saved order. The app refreshes when the Gateway responds, and recent chats stay browsable while disconnected. **Forget** and **Reset Onboarding** remove the corresponding cached sessions, transcripts, and pin order. Clearing downloaded media does not.
- Once the Gateway supplies the starting point for older history, the app can show previously loaded pages from its local cache while it checks them against the Gateway. Edits and deletions from the Gateway update the visible history and the cache.
- Queues text messages sent while disconnected in a durable per-gateway outbox (up to 50): queued bubbles show in the transcript, flush in order on reconnect without duplicating sends on retries, remain durable until the Gateway confirms delivery or cancellation, retry with backoff before showing **Not sent**, and expire instead of sending after 48 hours offline; reset/forget clears the queue with the cache.
- Tap **Not sent** or touch and hold the message to choose **Try Again**, **Edit**, or **Discard**. **Edit** moves the text back to the composer. **Discard** removes the local copy without saving its text.
- If the connection drops while a message in the outbox is sending, the app can try once more after reconnecting. It uses the same message ID and attachments so the Gateway can recognize a message it already received. This automatic retry requires a Gateway that saves chat input before acknowledging it, and a message less than five minutes old. If delivery is still uncertain, tap **May not have sent** to choose **Try Again** or **Discard**. Retrying can send a duplicate. Discarding won’t remove a message that already reached the conversation.
- Long-press a queued or **Not sent** message and choose **Edit** to move its text and attachments back into the composer, below anything you already typed. Edit is unavailable while the message is sending or confirming, or when delivery is unknown, because the Gateway may already have it. If the Gateway rejects a message on its final attempt, or it expires before it was ever sent, and chat history loaded afterward on the same connection does not contain it, the message returns to an empty, visible composer automatically with a **Not sent: … Your message is back in the composer.** note; otherwise it stays **Not sent** with Edit.
- Send text while a reply is running: tapping Send uses the Gateway's configured queue mode, and `/steer` works as a normal slash command. Touch and hold Send to use the opposite action for that message: **Steer Now** when the default is Queue, or **Queue Next** when it is Steer. Both choices appear if the Gateway uses another mode or does not report its default. The follow-up appears immediately with its delivery status while the current reply keeps streaming. Consecutive queued messages share one **Queued** label below the last message. A menu choice survives reconnect and does not change the session default. Attachments and local session reset/compact commands still wait for the current reply to finish.
- Selecting a session in the sidebar or search opens its chat. To open its dashboard, tap the chat title and choose **Dashboard**. Closing the dashboard returns to that chat.
- Chat is the single text-and-voice surface. Chat actions can open the full Sessions screen without leaving Chat. In **Settings → Chat**, choose whether to show assistant reasoning and tool activity. Tap the microphone for draft dictation, open its menu to record a voice note, or use the inline Talk control for realtime voice; the Talk control animates from live microphone or playback level while listening or speaking.
- Tap the Goal pill above the composer to view the goal. Touch and hold it to pause, resume, or clear the goal. Clearing requires confirmation.
- After you add a template, chat lists each plugin the installer reports as installed or failed. A failed installation includes the reason when the installer provides one. These receipts do not install or retry plugins.
- Background task results stay collapsed in chat. Tap **Background task** to read the result in place. Gateway restart notices tell you when the agent was asked to finish an interrupted reply.
- **Output truncated** below an imported message means the session catalog supplied only part of the output. There is no additional text to load from that record.
- When you or the Gateway stop a reply, the chat shows **Interrupted** after the text or activity already received. You can continue from the composer.
- Assistant reasoning is visible only with `/reasoning on` and the local **Show reasoning & tool activity** setting enabled. `/reasoning off` hides it after history reload and relaunch. Tool activity follows the local setting independently.
- Tap the task progress pill above the composer to open the plan. Press and hold it to **Hide** the current update, **Refresh** the plan when supported, or choose **Don’t Show Again** to turn off task progress on this device. Neither hiding option stops the work or deletes the plan. Turn it back on in **Settings → Chat → Task progress**.
- In a saved chat, choose **Chat actions** (•••) → **Side Chat** to ask about the chat and its project files without interrupting the agent or adding a message to the main conversation. The option appears when the connected Gateway supports Side Chat.
- Sessions has **Active**, **Snoozed**, **Automations**, and **Archived** scopes. **All Sessions** includes the current agent’s existing main conversation alongside other chats; **Home** remains its permanent sidebar shortcut. Snoozed sessions stay out of the active sidebar and Overview until they wake. To archive the open chat, choose **Chat actions** (•••) → **Archive**. The app returns to the main chat. Find the archived chat in **Sessions → Archived**.
- When a reply ends while subagents are still working, tap the waiting line below the reply. A named subagent opens directly in its own chat. **Waiting on subagents** opens the list instead.
- When the Gateway reports a fallback, Chat shows whether the provider changed for the same model or a different model took over. It shows the reason when known and notes when the selected model returns.
- Agent narration appears inline as each segment finishes, including after reconnect. Narration, tool activity, and the reply stay grouped in one response. Compact-width layouts hide the assistant avatar to leave more room for text; regular-width layouts keep a single top-aligned avatar. Completed standalone bubbles use sender-side tails where the avatar is hidden, and accessible reply containers retain the assistant’s name. In a completed turn, **Worked** opens in place and shows the elapsed time when recorded. Activity summaries count the operations in each stretch between paragraphs. Open a command group inside **Worked** to see its individual calls; tap a call to inspect its output. Exit codes and other outcomes appear next to the individual operation, not in the group heading. Loading older history keeps expanded sections open. Active or unanswered work stays expanded.
- Forwarded messages show their source above the message. A clock identifies a scheduled run. Tap a source with a chevron to open its chat; if you cannot open it, the name stays plain text.
- The keyboard closes when Chat accepts a message to send or queue, without waiting for a reply. It stays open if Chat rejects the message, if you have already started another draft, or if sending a message from history brings back an unfinished draft. To dismiss it while writing, drag down through the conversation. The keyboard starts following your finger at the top of the composer. Drag back up before lifting your finger to keep typing.
- Drag the conversation to the left and hold to see each message’s local time. For earlier days, the date appears above the time of the first visible message from each day. Release to hide the times.
- When an MCP server asks you to sign in, check the server name and destination domain below the reply. Tap **Sign in** to open the page in Safari, then return to chat and send another message. The card shows the plugin’s icon when the Gateway identifies the plugin and provides its artwork.
- Chat marks browser-only plugin views as **Unavailable** next to the view ID, even when tool activity is hidden. The iPhone doesn't run the plugin's browser code.
- Chat shows site icons next to ordinary web links. Your iPhone requests icons from the Gateway, not from the linked sites. The Gateway shares the hostname, not the full link, when it requests an icon from the site. Set `gateway.controlUi.automaticallyFetchFavicons` to `false` to keep the chain-link icon. It also stays in place when a site icon is unavailable.
- Tap a ClawHub plugin recommendation in chat to see its publisher and description. The tile shows the plugin icon or publisher avatar when available. Gateway admins can tap **Install** on an eligible official plugin and confirm the installation. Other users can view details without installing anything.
- Chat accepts images from the photo picker, camera, Files, paste, and the iOS share sheet. Chat images open inline or full screen. Swipe horizontally through consecutive images in an agent reply. Images separated by text stay beside their captions. The app reserves space before images load and shares a bounded local cache of thumbnails, intermediate images, and originals across the transcript, albums, and viewer. Reopening a cached photo shows its last downloaded version, including after an app restart. While connected, the app checks for changes in the background: changed photos update in place and removed photos disappear. Short-lived media URLs are not saved. On iPhone, attachments you send sit above your message bubble, aligned to the right, as in the Control UI: one image at its own size, several as square tiles, other files as cards. For five or more photos, the fourth tile shows how many more there are. Tap a tile to open that photo and swipe through the full set. Photos you sent show from the phone's copy while sending and from the Gateway's thumbnail afterward, including after a relaunch; opened full screen, each one sharpens to the original you sent. The full-screen bar shows a sent photo's file name only when it has one you chose, not a name the app made up when you picked it. A message with only attachments has no bubble. While a message is on its way it is dimmed and shows no time, and an attachment that is uploading shows a ring; when the Gateway confirms it, the time appears in the space kept for it. A message waiting behind a reply or for the connection says **Queued**; one that could not be sent says **Not sent** (tap to try again; touch and hold for Edit or Delete). The composer shows no sending line.
- App references shared with a message appear as read-only labels above the sender’s bubble. Each label shows the saved title and, when available, an embedded icon. The iPhone does not fetch external icon URLs or add app references to a draft.
- The full-screen image viewer shows an available preview while the original loads, or a loading indicator when there is no preview yet. In an album, the wider thumbnail marks the current photo. If a photo fails to load, tap **Try again** on that page or choose another thumbnail. Tap **Comment** beside the thumbnails to send a message with the image you are viewing. Sending returns you to chat and leaves any existing chat draft alone.
- Choose **+ → File** to attach audio, video, PDFs, text/code, CSV, JSON, Markdown, ZIP archives, and Office documents from Files. Removable chips show filenames and sizes. Files use the Gateway’s advertised attachment size limits and preserve their original bytes through the durable outbox. On a compatible HTTPS connection, videos upload before the message is posted. The default video and combined message limit is 40 MB, or less if the operator set a smaller media limit. Other attachments must still fit in the message, counting images after resizing. On older Gateways the file limit caps the combined attachments; attachments already in an oversized draft stay in the composer when Send rejects their combined size. For older Gateways that do not advertise limits, native chat caps non-image files and the combined attachment budget at 19,464,192 bytes (the decoded budget for a 25 MiB frame), and processed images at 5 MB after resizing. Image source reads have a separate 64 MiB cap to bound resize-input memory; a larger source photo within that cap can be sent when its resized JPEG fits the image and batch budgets. Empty or unreadable files show **Could not attach**; oversized files show **Too large to send**. Sent uploads remain visible after history refresh; sent photos load as thumbnails, and other sent files open from their card (see [Files in chat](#files-in-chat)). Recorded voice notes keep their separate recording flow.
- When you pick a video from Photos, the app sends the original if it fits. Otherwise it tries a compressed copy of the whole video, first at up to 1080p and then at up to 720p. If neither fits, the app shows the original size and the space left for attachments in the message. Files from **+ → File** keep their original bytes. A rejected selection has not been attached. Check for its filename chip or thumbnail before sending any accompanying text; a later Send can send the text without the rejected selection. Remove other attachments and select the video again, or choose a smaller one. Draft preservation on Send applies to attachments that were successfully added to the composer.
- If a video upload fails after you tap Send, the message stays on your iPhone. Tap **Try again** to resend the video and caption together. Reverse proxies must forward `PUT /api/chat/video-upload` under the Gateway’s configured base path.
- Assistant file attachments show as file cards that open in the system preview, where you can share or save the file (see [Files in chat](#files-in-chat)). Downloads use the current Gateway connection and its scoped artifact access; an expired or removed file must be sent again. Documents are limited to 100 MB.
- Dictation shows when it is starting and listening, a live microphone waveform, and the words recognized so far. Tap **Done** to add the transcript to your draft or **Cancel** to discard it. Attachments show **Preparing attachments…** while loading and **Sending attachments…** during delivery; failed photo loads show an error so you can select them again.
- Widgets in assistant replies show only their own content, at the height the widget asks for, including while it loads. A widget that cannot load is replaced by one line that says it is unavailable. Tap **Expand widget** in its corner to use the same widget full screen. To copy or save an image of it, touch and hold the inline widget or open **More options** in the full-screen view.
- As a reply streams, **Working** appears beside the claw below the text. The line disappears when the run ends. Markdown paragraph breaks are preserved, including before lists.
- Renders completed Mermaid code fences as inline diagrams, with source/copy controls and a full-screen zoomable preview. Diagram rendering uses bundled assets and works offline.
- Press and hold any message for its actions: **Add Reaction**, **Copy Message**, **Select Text**, **Reply**, **Listen** (assistant replies), and **Open Full Message** for a shortened reply. A held reply shows its opening lines above the menu, not a shrunken copy of the whole reply. **Select Text** opens the message in a native text view to select any span. In the edit menu, choose **Add to Chat** to quote the selection in the current draft, or **Ask in New Chat** to quote it in a new draft. Neither action sends a message. On iPhone, short messages open at half height. Drag up to expand the sheet. Long messages open at full height. Under a reply there is only its time, and its reactions when it has some. Code fences show a copy button that copies the raw code.
- Press and hold an earlier message you sent and choose **Rewind to Here**. Tap **Rewind** to return its text and images to the composer and remove later messages from this chat. Dismiss the confirmation to keep the chat and draft unchanged. If you edit the text while waiting, the conversation still rewinds, but your draft stays in the composer. Adding an image without editing the text does not cancel the restore.
- On iPhone, swipe right across the Usage report to open the sidebar, just as in Chat. In a right-to-left layout, swipe left. With Reduce Motion on, use the sidebar button.
- **Settings** in the sidebar opens native app settings. **Advanced** opens the Dashboard settings with full Gateway access.
- Speaks assistant messages on demand: press and hold a reply and choose **Listen**. The app plays supported Gateway `tts.speak` clips with the configured TTS provider and falls back to on-device speech when Gateway audio is unavailable or unplayable. Below the reply, tap **Cancel** while audio is preparing or **Stop** while it is speaking. **Listen** is disabled while Talk, push-to-talk or dictation is on or a voice note is being recorded. Playback also stops when one of them starts, on session switch, or on backgrounding.

Open **Automations** in the sidebar to schedule a task for the selected agent. When the agent has none yet, the list offers a few examples, such as a morning briefing or a weekly review; tapping one opens **New automation** already filled in, and examples that need a tool the agent lacks are hidden. Describe what the agent should do, choose when it runs and the chat to run in, then tap **Create**; the Gateway names the automation from its prompt. Open an existing automation from this list, the agent profile, chat details, or an automation link in a chat to edit it, pause it, run it now, see its run history, or delete it. **Open in Dashboard** opens advanced settings for options such as delivery and event triggers.

## Start a chat in a project

Open **New Chat**, then tap **Choose project** to search the projects available
on your Gateway. Choose **Current checkout** to work in the existing project
folder or **New worktree** for a separate workspace, when offered. **Agent
workspace** starts a chat without choosing a project.

OpenClaw uses the selection when you send the first message. Chat groups in
the sidebar organize conversations without changing where the agent works.

If you reopen a project draft before the Gateway has confirmed its destination,
choose the project and checkout again or select **Agent workspace**. This applies
even if you had not typed anything yet. If the Gateway is unavailable, retry
when connected to check the original chat, or explicitly start a new chat in
**Agent workspace**. Ordinary drafts and confirmed chats need no new selection.

## Appearance

Open **Settings → Device → Appearance** and choose **System**, **Light**, or
**Dark**. System is the default. This preference stays on this device and works
offline without Gateway admin access.

Embedded Dashboard pages, including Automations and connected Settings, use
native-aligned colors and sans-serif typography and follow the device appearance.
Web Dashboard theme, accent, and font selections remain saved separately; opening
a page in the iOS app does not change those selections. The web Appearance page
still edits web preferences, not the app’s device appearance.

## Chat text size

Chat text follows the system text styles, like Messages: message text is 17
points at the default text size and follows your system or per-app Dynamic Type
setting in both directions, including accessibility text sizes. Chat keeps its
Inter typeface, which iOS scales on its curve for custom fonts, so message text
is 15 points at the smallest setting and 37 points at the third accessibility
size, where the system font would be 14 and 40. Timestamps, captions and other
secondary chat text never render under 11 points.

At accessibility text sizes, the composer shows a model icon instead of a cramped
model name. Its accessibility label and value still identify the selected model.
Icon glyphs stay within their controls while chat text continues to scale.

## Model sign-in

Open the model picker in the chat composer. Choose a provider's **Sign in** or
**Sign in again** action, or choose **Provider accounts** to manage connections.
The picker remains available during a response, while session settings are saving,
and when no models are listed. Model choices still respect their existing permission
and busy-state restrictions; opening sign-in does not grant permission to change them.

When the selected model's credentials block an online send, the warning remains visible
and Send stays disabled. Tapping the model chip then opens **Provider accounts**
directly; **Back** returns to the model list. While Talk or a voice-note recording
hides the model chip, a **Sign in** or **Sign in again** link under the composer opens
the same page. Drafts routed through the durable queue are not blocked by this
model-availability check. Provider authentication and Gateway permissions are unchanged.

## Settings

Open **Settings** in the sidebar to adjust this iPhone or iPad. **Appearance**,
**Voice & Talk**, **Permissions**, **Accessories**, and **Keep screen awake**
are available without a Dashboard connection. To choose which pages to pin,
open **Sidebar** in Settings or tap the edit button next to **Pages** in the
sidebar.

**Storage** shows the size of downloaded chat media. **Clear** removes
those local copies, not conversations, sessions, drafts, or queued messages and
their attachments. Downloaded photos and files share a 128 MiB budget in
`Library/Caches`. The least recently used copies are removed first; iOS can also
reclaim them. Open the attachment while connected to download it again.

**Advanced** opens the Dashboard settings when the current connection has
full access (`operator.admin`). In the **OpenClaw** section, tap the Gateway
name or **Connection** to manage saved Gateways. **Connection details** has
manual and advanced connection options.
The sidebar footer also provides Gateway access: **Add Gateway** when none are
saved, a direct connection-settings button when one is saved, and a quick picker
when multiple Gateways are saved. The picker keeps saved Gateways available even
when they are offline and includes a management action for setup and pairing.
Selection identifies the focused Gateway, not whether it is connected.
Finish recording or delivering attachments and send or clear the current draft
before using the quick picker. It does not move drafts to another Gateway.
**Approvals** opens the native approval inbox and shows the pending count.

**Needs approval** marks sessions with an approval waiting. A dot on the
sidebar button signals that another session needs approval. Open that session
to review the card above the composer. Requests without a known session are
available in **Settings → Approvals**. For a change proposed by the system agent,
tap **Review approval** to read the proposal on iPhone. You can allow it once,
deny it, or tap **Done** to leave it pending.

A question icon opens a preview without switching chats. The agent and section
headings summarize questions from their sessions, including those outside the
recent list. Completed, cancelled, and expired requests disappear from these
indicators. Answer and credential drafts never appear in previews.

The Gateway must serve Dashboard pages that support the companion iOS app.
If a loaded Settings page does not report that support, a native banner asks you
to update the Gateway. **Open Gateway settings** opens the native connection
screen. Gateway setup and native Settings remain available without Dashboard
support.

Embedded Dashboard pages request native signatures instead of receiving the
app's private device key or a stored device grant in their startup script. The
connection response can carry a device token in memory, as required by the
Gateway protocol; the native authentication path does not persist it in page storage.

QR scanning requests camera permission on first use. If access was denied, the
scanner offers **Open Settings**; allow **Camera** for OpenClaw, then return to
the scanner. Screen Time or device-management restrictions must be changed by
the person who manages those restrictions.

**Notifications** turns OpenClaw alerts on or off for this iPhone. Turning it on
asks for iOS permission when needed; if iOS has denied it, the switch opens iOS
Settings. Turning it off stops alerts on this iPhone and keeps the iOS
permission. The same page holds **Live Activities** and **Open iOS Settings**
for sounds, badges, and banners. **Open Notifications** in **Approvals** opens
this page.

The **Permissions** page shows camera, microphone, speech, location,
contacts, calendars, reminders, and photo access. Permission requests use native
iOS prompts; Precise Location shows the system's current state and links to iOS
Settings. **Voice & Talk** contains this device's Voice Wake, Talk,
Talk control, background listening, and speakerphone settings. Enabling Voice
Wake, camera access, Health summaries, or Always location first asks for native
confirmation.

The Gateway's Talk configuration owns provider, voice, and speech language.
Saved iOS overrides no longer apply; the retired app speech-language preference
is cleared at startup. The default share instruction is also retired and cleared
at startup. Share messages include only an instruction explicitly supplied for
that share. These changes do not remove the Gateway's `talk.speechLocale` option.

**Accessories** opens Apple Watch and ESP setup. **About** includes build
information, **Diagnostics**, and third-party licenses. **Diagnostics** is
also available on the Gateway connection screen. Channels (`/settings/channels`), Skills
(`/skills`), providers, Talk configuration, and credential management remain
in the Dashboard. **Advanced** opens the Dashboard settings.

The sidebar opens these Gateway pages in the embedded Dashboard without web
navigation chrome:

| Sidebar destination | Dashboard path            |
| ------------------- | ------------------------- |
| Activity            | `/activity`               |
| Systems             | `/systems`                |
| Workboard           | `/workboard`              |
| Skill Workshop      | `/skills/workshop`        |
| Instances           | `/settings/devices`       |
| Dreaming            | `/settings/memory/dreams` |

These pages require the same connected `operator.admin` session as Settings.
Without that access, they show the native Gateway connection guidance. Instances
opens **Devices**, the Dashboard owner of paired nodes and connected clients.

If the Gateway answers Settings or one of these pages with a plain-text or JSON
HTTP error (for example `gateway.controlUi.enabled: false`, or while Control UI
assets are being prepared), the app shows **Dashboard unavailable** with the
HTTP status and **Reload** instead of the raw response. HTML error pages, such
as a proxy's sign-in page, still load in the Dashboard.

The native **New Thread** agent picker shows configured names or agent IDs as
soon as the roster arrives. Resolved identities update each choice without
delaying selection; configured names keep precedence and the Gateway's default
identity is **Assistant**. The catalog refreshes when the picker opens and stays
bound to the selected Gateway.

## HTTP Basic proxy login

For a Gateway behind an HTTPS reverse proxy that requires HTTP Basic login,
open **Proxy login** during manual setup or setup-code review. Confirm the
displayed HTTPS address, enter the proxy username and password, and save. For
a saved Gateway, open its connection details to edit the proxy login.

The login is stored in the Keychain separately from Gateway credentials and
is limited to the confirmed HTTPS authority and mount. iOS must trust the
certificate and hostname; an existing certificate pin must also match.
The reverse proxy must authenticate Basic and forward the separate Gateway
authentication header. See [HTTP authentication behind a proxy](/gateway/config-gateway#http-authentication-behind-a-proxy).
Changing the password preserves device pairing. To change the proxy username,
forget the Gateway and add it again. Turning off proxy login removes its password
but keeps that username binding.

Image and source-preview requests retain the proxy login while newer Gateways
verify their own credential separately. Ticketed video uploads use that transport
after the app verifies it works. With an older Gateway, existing
[trusted-proxy identity forwarding](/gateway/trusted-proxy-auth) keeps working;
independent Gateway authentication may leave HTTP resources unavailable, and
videos retain the regular WebSocket attachment size limit. Update the Gateway
to enable the separate transport.

Existing custom headers keep working. If you already use an
`Authorization: Basic …` header, **Convert existing Basic header** moves it
into the dedicated login after you confirm the destination. The old header is
removed only when the save succeeds. Other Authorization headers must be
removed before configuring a dedicated login.

## Cloudflare Access sign-in

When a Gateway URL or setup code reaches a Cloudflare Access sign-in challenge,
tap **Connect** to sign in to the Gateway website in the system browser inside
OpenClaw. Complete the Access sign-in, then tap **Done**. Choose **Continue** to
authorize the app connection and finish any Access approval. The app starts its
encrypted session transfer only after you choose Continue. The browser closes
after the app verifies the returned session, then normal Gateway pairing
continues. Existing Gateway credentials,
service headers, and WARP connections continue to work without an extra prompt
when the connection check already succeeds.

This browser has its own app session. Signing in with Safari does not guarantee
that you are already signed in here. Website sign-in alone does not authorize
the native connection. Tap **Cancel** to stop; use **Sign in** in the
native Gateway settings to try again. Returning from the background never starts
a browser automatically.

If Access expires or is revoked, connections pause and Gateway settings asks you
to sign in again. Your Gateway pairing and device keys remain saved. Signing out
of Access removes the shared grant for that host and closes connections using
that Access session. The sign-out control follows the focused saved Gateway,
not the manual credential editor. **Access Host** above the button shows the full,
selectable origin for the shared session it will remove. Access status and sign-in
guidance also follow the focused profile, so another profile’s sign-out message
does not appear beside its valid session. Gateways using their own service headers stay connected.
The browser may retain your identity-provider session; this does not sign you
out of that provider. **Forget Gateway** removes
one profile and its active work. Other profiles on the same host keep their
Access session; forgetting the last profile also removes that grant. If a setup code
expires while you are signing in, scan a fresh code. An
invalid or used setup code is a Gateway pairing error and does not require a new
Access login.

Native pairing, chat, and authenticated media use the Access session. When the
native Gateway is connected with operator admin access, embedded Dashboard pages
reuse the current Access session and native Gateway authorization. The Gateway's
Control UI must support native app sign-in; update the Gateway if the Dashboard
cannot connect, or open native Gateway settings to recover the connection. Access
sign-in alone does not grant operator admin access or replace Gateway pairing.
The share extension asks you to send from OpenClaw for an Access-protected
Gateway. Access credentials are not exported to Apple Watch or cloud workers.

The share extension reuses the connected Gateway's approved TLS certificate pin
and saved custom service headers. Header values stay in the shared Keychain,
not App Group preferences. Reconnect the app after upgrading to refresh the
extension's saved connection. The extension cannot approve a new certificate or
complete browser sign-in; open OpenClaw to review changed trust or use Access.

## Share request admission

The share extension shows **Sent** only after the Gateway explicitly accepts the
request for agent dispatch, not after the agent finishes. Rejected messages and
attachments leave the draft in the sheet with an error so you can correct it.
The Gateway limits share message text to 20,000 UTF-16 code units.

A paired node can attach PDF, plain text, Markdown, HTML, CSV, or JSON files to
`agent.request` by default. Sessions bound to a device folder still accept images
only. The Gateway applies both the chat upload limit (`agents.defaults.mediaMaxMb`)
and the document limits (`gateway.http.endpoints.responses.files`). It returns
`unsupported_attachment_type` for an unsupported document and `attachment_too_large`
for one over the size limit. The OpenClaw iOS share extension does not offer
documents yet.

Older Gateways return an acknowledgement without confirming admission. The
extension keeps the draft and asks you to check OpenClaw before retrying and
update the Gateway. That request might already have been accepted: retries are
not deduplicated, so do not resend it without checking the destination session.

## Sessions

The **Sessions** section of the sidebar lists up to 15 recent top-level chats. Pinned chats appear in their own section. Child sessions start collapsed. Tap the arrow beside a parent to show or hide its children. Opening a family adds rows beneath the parent and keeps the other chats in the sidebar. The app remembers that choice when you reopen it.

Choose **All Sessions…** in the sidebar to browse **Active**, **Snoozed**,
**Automations**, or **Archived** sessions. Automation-created sessions stay out of
ordinary browsing, including pinned rows, unless selected. Open **Automations**
to find their transcripts; sidebar search also includes matching automation sessions.
Archived and snoozed chats stay out of the sidebar even when pinned or selected;
their open conversations stay open. Saved pins are preserved.

Long-press an eligible session and choose **Snooze**:
**In 1 hour**, **In 3 hours**, **This evening** (18:00 local, only when more than
one hour away), **Tomorrow** (09:00 on the next calendar day), or **Next week**
(next Monday at 09:00). On Sundays, Next week is omitted because it matches
Tomorrow. Each preset shows its local wake time.

The **Snoozed** scope shows **Wakes** and the scheduled time. Long-press a
snoozed row and choose **Wake session** to bring it back early. A session also
wakes when its deadline arrives, a real inbound message arrives, or an agent
run completes. Pinning or archiving clears its snooze. Child sessions can be snoozed independently of their parent.
Protected main sessions and archived sessions cannot be snoozed.

Cached snoozed sessions remain browsable offline under the **Snoozed** scope.

Snooze only hides a session from active lists. It never stops a run, prevents
messages, or disables automations. The Gateway stores the wake time, so it is
shared across connected clients; an open conversation stays open.

## Session colors

Long-press a session in the sidebar or Sessions screen to open its session actions, then choose **Color**. Select red, blue, green, yellow, purple, orange, pink, or cyan. **Default** clears the color.

A colored session has a narrow leading stripe in session lists and a small dot beside its title in Chat. Unset colors show neither marker. The Gateway stores color names, not hex values; the app adjusts their hues for light and dark appearances.

## Reactions

Saved prompts and assistant replies show their reactions in one pill: up to three
emoji, most used first, and the total once there is more than one reaction. On
your own message the pill sits on the bubble's lower-left corner; under an
assistant reply it sits before the time. VoiceOver reads who reacted with what. Tap the pill to see
each reaction with its count and toggle yours, or choose **Add Reaction** in the
message's long-press menu for the quick palette. **More…** accepts one typed or pasted emoji. Reactions update live while the session is open and do
not create notifications. If a change fails, a brief notice appears and the saved
reactions stay unchanged. Reaction controls follow the Gateway's advertised
methods, operator scopes, session cap, and current sharing role; sessions you
can only view show the chips without reaction controls. Archived and catalog
sessions do not offer reaction controls.

## Message times and models

Completed message groups show relative time for the past week and a compact
local date for older messages, alongside usage when available. VoiceOver reads
the exact date, time, and time zone. Assistant replies show their recorded
originating model when known; selecting another model does not change older
replies. Streaming text, commentary, and tool activity do not gain these footers.

## Files in chat

Tap a file card to open the system preview. The card shows the file type and, when
known, its size below the filename. You can share the file from the preview.
If a download fails, tap **Try again** on the card. Removed or expired files show
**Unavailable** instead. While the app is offline, cards keep their type and size
but can't be opened.

## Sources in chat

Tap the source count below a completed answer to see up to eight cited pages
returned by web search or web fetch during that answer's run. Select a page to
read its recorded **Search snippet** or **Page excerpt**, if available. Choose
**Open source** to visit the page. Opening the preview does not retrieve it again.

Source icons follow the Gateway's automatic favicon preference and use the
Gateway's authenticated favicon service. A globe appears when icons are disabled
or unavailable. Session links and GitHub issue or pull request links keep their
existing link cards.

## Diagrams in chat

Use a fenced `mermaid` block to display a diagram. A diagram renders when its
closing fence arrives or the response finishes; an incomplete streaming fence
stays readable as code. Ordinary code fences keep their usual presentation.

Tap the diagram to open a full-screen preview with pinch-to-zoom. The corner menu
lets you switch between the diagram and its source, and the copy button copies
the complete source. If rendering fails, the source remains available; temporary
failures offer **Retry diagram**.

Local source builds generate the bundled renderer during `pnpm ios:gen`. Run
`pnpm install` from the repository root before generating the Xcode project so
the pinned renderer dependencies are available.

## Requirements

- Gateway running on another device (macOS, Linux, or Windows via WSL2).
- Network path:
  - Same LAN via Bonjour, **or**
  - Tailnet via unicast DNS-SD (example domain: `openclaw.internal.`), **or**
  - Manual host/port (fallback).

## Quick start (pair + connect)

On first launch the app walks through a short pairing explainer, then Gateway
setup. It does not present an aggregate permissions page. Optional access is
requested when you use the related feature, or from **Settings → Permissions**.
A permission request presents the native iOS authorization prompt. You can
change granted access later in the iOS Settings app.

### Connect with an existing account

For a Gateway behind Cloudflare Access, you can connect with its secure
WebSocket address instead of asking an administrator to create a setup code.
In the app's setup field, paste the address, for example:

```text
wss://gateway.example.com
```

The app's QR scanner also accepts a QR containing only that address. Preserve
any Gateway context path, but omit query strings and fragments. Complete the
app's Cloudflare Access sign-in with your normal account when prompted.

A server-address QR contains no credential and grants no access. It is different
from an administrator-issued setup code, which carries a short-lived bootstrap
credential. Do not include tokens, passwords, or authenticated links in an
address QR.

Normal Gateway authentication and device-approval rules still apply. Native
operator connections can use configured [trusted-proxy automatic device
approval](/gateway/trusted-proxy-auth#automatic-device-approval); signing in
does not automatically approve the iPhone's separate node role or its camera,
screen, and other device commands. A denied setup-code request does not by
itself mean that account sign-in is unavailable.

### Connect with an administrator-issued setup code

1. Start an authenticated Gateway with a route your phone can reach. Tailscale
   Serve is the recommended remote path:

```bash
openclaw gateway --port 18789 --tailscale serve
```

For a trusted same-LAN setup, use an authenticated `gateway.bind: "lan"`
instead. The default loopback bind is not reachable from a phone. If the
Gateway has not been configured yet, run `openclaw onboard` first so setup-code
creation has a token or password auth path.

2. Open the [Control UI](/web/control-ui), select **Nodes**, and click
   **Connect a device** on the **Devices** page. Full access is recommended
   and selected by default; choose Limited access only when you want to omit
   administrative Gateway controls, then click **Create setup code**.

3. In the iOS app, open **Settings** -> **Gateway**, scan the QR code (or paste
   the setup code), and connect. Use a mobile setup code from Control UI or
   [`openclaw qr`](/cli/qr) — not a gateway join URL from
   [`openclaw devices join-code`](/cli/devices#openclaw-devices-join-code).

   Paired Gateways remain in the **Gateways** list. The checkmark identifies
   the focused Gateway; use the bolt control on another row to keep its
   operator session connected at the same time. Switching focus does not
   disconnect other enabled Gateways. Only the focused Gateway receives the
   iPhone's capability-bearing node session, so camera, screen, location, and
   other device commands always have one unambiguous owner. iOS may suspend
   these foreground connections after the app enters the background.

4. The official app connects automatically. If **Pending approval** shows a
   request, review its role and scopes before approving it.

   If **Settings → Gateway** says your role limits access, ask an administrator
   to change your [role](/gateway/operator-scopes), then reconnect. Pairing
   again cannot change your role.

   If the device has limited access, choose **Upgrade access** and pair again
   with a full-access code from Control UI or `openclaw qr`. Plaintext LAN
   `ws://` setup limits device access, so configure `wss://` or Tailscale Serve
   first. If the app lists both options and you already used a full-access
   code, ask an administrator to check your role.

   Full-access connections also prepare the **OpenClaw Share** extension
   automatically, so sharing a photo or link does not require a second device
   approval. The extension keeps its own Gateway-scoped, node-only credential;
   it does not receive the app's administrative credential. Existing Share
   credentials are not automatically replaced, including after revocation.
   After upgrading, reconnecting an already full-access app also prepares Share
   if it has no credential yet. Existing identities and credentials are reused;
   reconnecting does not restore revoked or removed Share access. To restore it,
   set up the app again with a new full-access code; a revoked Share identity
   then needs `openclaw devices approve`.
   Limited connections still require separate Share approval. Cloudflare Access
   Gateways continue to require sending from the foreground app.

The Control UI button requires an already paired session with `operator.admin`.
As a terminal fallback, pick a discovered Gateway in the iOS app (or enable
Manual Host and enter host/port), then approve the request on the Gateway host:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

If the app retries pairing with changed auth details (role/scopes/public key), the previous pending request is superseded and a new `requestId` is created. Run `openclaw devices list` again before approval.

Optional: if the iOS node always connects from a tightly controlled subnet, you can opt in to first-time node auto-approval with explicit CIDRs or exact IPs:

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

5. Verify connection:

```bash
openclaw nodes status
openclaw gateway call node.list --params "{}"
```

## Health summaries

The iOS node can return an opt-in, read-only HealthKit aggregate for the current
calendar day. iOS device consent and explicit Gateway command authorization are
independent gates. See [HealthKit summaries](/platforms/ios-healthkit) for
setup, invocation, payload fields, privacy behavior, and troubleshooting.

## Apple Watch voice and chat

OpenClaw has two separate Watch voice paths:

- **Talk to Claw** uses watchOS dictation, text relayed through the paired
  iPhone, and system-voice readback on the Watch, one turn at a time.
- **Talk on Watch** starts a realtime audio call from the Watch after
  connecting it in iPhone Settings. The iPhone is not its audio or chat relay.

Neither path runs a full agent or the stock Codex runtime on the Watch. The
Gateway owns agent execution and tool policy; the Watch provides input,
playback, and call controls.

Pair the Watch with the iPhone in Apple's Watch app, install OpenClaw from
**Watch app -> My Watch -> Available Apps**, then open OpenClaw once on both
devices.

### Talk to Claw with the iPhone

This companion path does not need separate Watch Gateway pairing. Its Talk
controls operate Talk on the paired iPhone; they do not enable a standalone
Watch call.

1. Connect the iPhone to your Gateway and select the chat you want to use.
2. On the Watch, open **Talk to Claw**, then tap the voice button beside
   **Message OpenClaw**.
3. Use the native input sheet to dictate and submit your message. Keep Chat
   open on the Watch to hear the reply. The message pill also opens native
   input, but does not request a spoken reply.

The iPhone must remain available to relay messages. If its Gateway connection
is asleep, Watch messages use the same bounded background reconnect as Watch
quick replies, respecting the iPhone's auto-connect setting. Update OpenClaw on
both devices. A companion chat payload without ownership information cannot
prove safe delivery, so the phone rejects it with an update-required error.
A Watch app that predates that ownership check can still label a background
transfer as queued. That label does not mean the phone accepted it. Check the
phone's delivery warning and update both apps before sending again.

Both apps save delivery state before acknowledging it. The Watch retains the
original command while waiting for the phone to accept it, and the phone saves
the accepted run and its reply before sending the result back. Reopening an
app or losing a result acknowledgment can therefore redeliver a saved reply
without submitting the same chat again. A queued message is still **not**
confirmation that the Gateway has processed it.

A permanent rejection, such as an expired message or retired Gateway route,
does not mean the phone accepted the message. The Watch records that outcome
without retrying the command. Reconnecting the Watch or requesting Refresh
also retries saved result delivery without submitting another chat.

If delivery stalls, open **Settings → Accessories → Apple Watch → Message Delivery** on
iPhone. **Delivery uncertain** means the phone cannot prove whether a send
reached the Gateway; check the original conversation before resending. It does
not automatically repeat that send. Saved messages that lack delivery context
appear as **Needs review**. Copy their text to Chat if you still want to send
it, or use **Discard** to delete that text. Completed
cards offer **Dismiss**, which hides the card while preserving its original
receipt for the Watch. Active deliveries offer neither action. Dismiss does
not cancel a Gateway run or extend the reply's expiry.

If the Gateway accepts a message but the phone cannot save that acceptance,
a later refresh or reconnect retries the local save without sending again.
If the app exits before saving it, the send is treated as uncertain on reopening.

New commands and their saved app-local copies expire after 48 hours, measured
from their original submission, not the most recent retry. Expiration stops
automatic delivery and reply replay; it does not cancel remote work or delete
the Gateway conversation. Expired app-local copies are removed on the next
delivery operation or when the delivery list opens, not by a background timer.
When an older Watch message conflicts with a saved message, the iPhone keeps
both. Find the disputed text in **Settings → Accessories → Apple Watch →
Message Delivery → Older copies to review**. The older app may already have sent
it. Check Chat before sending a copy. You can also recover a note from a
forgotten connection here. Later Watch messages can send while you review it.

**Recover Watch messages** appears beside a connection that needs attention
before Forget. Pairing again keeps the disputed notes. Import clears old Watch
reply links and keeps recent message IDs, so a direct downgrade to v2026.8.2
can recognize duplicates. Opening Message Delivery in v2026.12.7 clears those
IDs. If you then install v2026.8.2, a repeated message can send again.
**Reset Onboarding** clears the local journal and the old Watch preferences.

Only the reply belonging to the submitted turn is read aloud. Switching the
Gateway or chat on iPhone retires the pending spoken reply and clears the old
Watch preview. Leaving Watch Chat or backgrounding the app stops playback;
a reply received while away can be read on return if its wait has not expired.

The spoken-reply wait expires after 90 seconds and shows **Spoken reply timed
out. Check Chat on iPhone.**, including after reopening the Watch app. Cancelling
that wait or stopping speech does **not** cancel the Gateway chat run or remove a queued message.
If no reply is spoken, refresh Chat or check the conversation on iPhone before
resending. Long runs and interrupted return delivery can still require this
manual readback. Keep the Gateway updated for reliable reply attribution when
messages are collected into a later run.

The phone captures the Gateway, agent and exact session when it offers a chat
or quick-reply action. Later changes to the selected chat cannot retarget a
queued message, including shared `main` or `global` sessions. If that delivery
context is unavailable, reconnect and refresh from iPhone rather than guessing
the destination.

Forgetting a Gateway removes its phone delivery records and invalidates old
commands, even if you pair the same Gateway again. A disconnected Watch cannot
be remotely erased immediately; it clears a stale command when it receives the
phone's rejection. The Watch's **Forget direct setup** action affects only
its separate direct connection, not the iPhone relay.

These are [app-local SQLite journals](/reference/database-schemas#apple-companion-delivery-journals).
They migrate when the apps open and do not require a Gateway database upgrade
or `openclaw doctor` run.

### Standalone voice

Standalone voice needs a current Gateway with Gateway-controlled WebRTC Talk,
an iPhone connection with `operator.admin` for setup, and a secure Gateway URL
the Watch can reach independently. Use the same secure endpoint and initial
pairing requirements as [direct Watch node setup](/platforms/ios#optional-direct-apple-watch-node):
watchOS must trust the HTTPS certificate, and an iPhone-only or
tailnet-only route is not enough when the Watch is away from the phone.

1. Configure realtime [Talk mode](/nodes/talk) on the Gateway with `webrtc`
   transport and a provider/authentication combination that supports
   `gateway-control-v1` and returns an ICE-lite answer with UDP candidates.
   Provider credentials stay on the Gateway.
2. On iPhone, open **Settings → Accessories → Apple Watch → Connect Apple Watch**.
   Voice access is included in normal Watch setup; there is no separate
   voice enable setting.
3. Open OpenClaw on the Watch before the setup code expires. Open **Talk on
   Watch** and wait for **Ready to talk**.
4. Tap **Start**, allow microphone access, and choose an agent if prompted.
   Keep OpenClaw on screen until it shows **Connected**. Opening the voice
   screen alone does not start the microphone.
5. Speak, use **Mute** or **Unmute** as needed, and tap **End** to finish.
   The screen shows the latest user and assistant transcripts; the Gateway
   retains the conversation history.

The one-time setup gives the Watch its own node credential and an operator
credential with exactly `operator.read` and `operator.talk`. It does not grant
admin access or copy the iPhone's saved Gateway token or password. Setup
configuration is stored in the Watch Keychain; issued device credentials are
stored in its protected native-state SQLite database, scoped to that Gateway.
If setup is incomplete or expired, send it again from iPhone Settings.
Watches paired with the older node-only setup need **Connect Apple Watch**
once more to authorize voice. Existing grants are not silently expanded, and
revoked access is not automatically restored. Pairing does not start a call
or turn on the microphone.

Audio uses native WebRTC with Opus over UDP between the Watch and provider.
The secure Gateway WebSocket carries call control and transcript events, not
microphone audio. The Gateway controls provider tools and agent consultations;
the Watch does not open a provider data channel or receive a permanent provider
API key. Unsupported provider/authentication or transport choices fail visibly
instead of switching to a different voice path. The native Watch transport
requires ICE-lite; support for Gateway-controlled WebRTC alone is not sufficient.

Provider error notifications appear on the Watch without ending an otherwise
active call. You can try another turn; an explicit session closure or an
unrecoverable connection failure still ends the call.

Each new call uses a separate session for its selected agent. Network recovery
is bounded and keeps that agent and chat session; **Try Again** after a terminal
error starts a new call. This does not resume the iPhone's currently selected
chat, and the companion chat and approval features still use the iPhone relay.

For OpenAI Gateway-controlled WebRTC calls, the Gateway schedules a 30-minute
active-session lease during setup; audio activity does not renew it. When the
Watch receives the session-ended event from lease expiry, it shows **Call unavailable**
and does not retry automatically. Bring OpenClaw to the foreground and tap
**Try Again** to start a new call. The lease is not a guarantee of 30 minutes of
usable audio, and calls may end earlier.

An established call uses background audio and is not intentionally ended merely
because the display dims or the app backgrounds. Startup that backgrounds before
connecting stops with a message asking you to keep OpenClaw on screen. Navigating
back, tapping **End**, disabling, changing or forgetting the Watch's Gateway connection,
an audio interruption, or an unrecoverable failure ends the call.

Physical-Watch microphone/speaker routing, wrist-down operation, Wi-Fi/cellular
handoff, battery use, and multi-hour reliability still need device validation.
Simulator tests and native macOS provider-audio checks do not establish those
behaviors. This is not an arbitrary always-on Gateway connection: watchOS
low-level networking depends on an active audio session. UDP must be reachable;
the Watch transport does not configure a TURN relay or TCP/WebSocket media fallback.

## Review command approvals

An operator connection with `operator.admin`, or a paired
`operator.approvals` connection explicitly targeted by the Gateway, can review
pending exec requests on iPhone. The approval card shows the Gateway's
sanitized command preview, warning, host context, expiry, and only the
decisions offered by that request. The paired Apple Watch receives the same
reviewer-safe prompt through the existing iPhone relay and offers the compact
allow-once/deny decision subset. Direct Watch Gateway mode does not carry
approval prompts.

Approval push alerts require current `operator.approvals` and `operator.read`
access, plus visibility of the request. Devices paired through OpenClaw ID use
current ID membership and role permissions, even when their linked local profile
has a broader role. Removing that membership or narrowing its permissions stops
new approval alerts. Cleanup notifications may still clear an earlier prompt.
Separately paired local devices retain their local permissions.

Approval state is shared with the Control UI and supported chat surfaces. The
first committed answer wins. iPhone and Watch fetch the Gateway's saved
terminal record after another surface resolves the request, after a remote
resolved notification, and whenever a resolve acknowledgement may have been
lost. Actions stay unavailable until that readback confirms whether the
request remains pending.

Approval ownership is bound to the selected Gateway. Switching Gateways cannot
apply an old prompt to the replacement connection. Gateways that predate the
unified approval methods fall back to the shipped exec-specific methods;
retained terminal state and richer cross-surface results require an updated
Gateway.

## Answer agent questions

Chat shows pending Gateway questions as native cards for operator connections
with `operator.questions` (or `operator.admin`). Cards support single- and
multi-select options, option descriptions, free-text **Other** answers, and an
expiry countdown. Reconnects reload pending questions from the Gateway. A card
locks when this device answers it, another surface answers it first, or the
question expires or is cancelled.

## Optional direct Apple Watch node

Direct mode gives the watch its own signed node identity and Gateway connection.
Supported node commands continue to work over watch Wi-Fi or cellular while
OpenClaw is active, even when the paired iPhone is unavailable.

Requirements:

- The iPhone is connected to the Gateway with `operator.admin` scope.
- The setup code advertises a `wss://` Gateway endpoint with a certificate trusted
  by watchOS; the watch polls the corresponding `https://` origin. Plain HTTP and
  self-signed or fingerprint-only trust are unsupported. See [Gateway-owned
  pairing](/gateway/pairing) for endpoint configuration. Loopback, iPhone-only,
  and tailnet-only routes are not independently reachable by the watch.
- Cellular use requires a cellular-capable Apple Watch with active service.
- OpenClaw is active on the watch. The non-voice direct node uses short HTTPS
  polls and reconnects when the app returns to the foreground; it does not
  maintain a generic background connection. Standalone voice uses the separate
  active-audio networking path. See Apple's
  [watchOS low-level networking guidance](https://developer.apple.com/documentation/technotes/tn3135-low-level-networking-on-watchos).

Setup:

1. On iPhone, open **Settings → Accessories → Apple Watch**.
2. Tap **Connect Apple Watch**.
3. Open OpenClaw on the watch before the short-lived setup code expires.
4. Verify the separate Apple Watch row with `openclaw nodes status`.

The setup code contains a short-lived bootstrap credential for the Watch's
node and limited read/Talk roles; treat it like a password until it expires.
It never contains the iPhone's saved Gateway password or token. After pairing,
the watch stores its own device credentials and deletes the bootstrap
credential. The same setup covers the commands below and
[standalone voice](/platforms/ios#standalone-voice); calls still require **Start**
and microphone permission. Companion chat, iPhone Talk controls, approvals,
and the existing `watch.*` notification flow remain iPhone-relay features.

A `watch.notify` receipt reports Watch transport delivery or queuing, not
completion of the best-effort iPhone notification mirror. Cancellation is
checked before starting a new Watch transfer or phone mirror; it cannot recall
work already handed to WatchConnectivity. Once the phone mirror is handed off,
it proceeds independently of the invoke.

Direct watchOS node commands:

| Surface       | Commands                       | Notes                                                   |
| ------------- | ------------------------------ | ------------------------------------------------------- |
| Device        | `device.info`, `device.status` | Watch identity, battery, thermal, storage, and network. |
| Notifications | `system.notify`                | While the app is active; requires watch permission.     |

## Agent finished alerts

In **Settings → Notifications**, turn on **Allow Notifications**, then **Agent finished**. It is off by default. If your Gateway does not support completion alerts, Settings shows an update notice and keeps your previous choice.
After the iPhone registers with the Gateway, a reply to a chat you start on that iPhone can alert you while you are away. The Gateway skips the alert if that device is already showing the chat or no longer has access. Approval alerts are separate.

The alert contains generic text and the identifiers needed to find the conversation, not the prompt, response, or chat name. Tap it to open the chat if it is still available on the connected Gateway. The app does not switch Gateways. If the Gateway has not confirmed a change, tap **Retry** next to **Agent finished**. Turning off **Allow Notifications** also revokes completion alerts without registering the iPhone again. If disconnected, reconnect to finish that change. The app keeps your choice for when you turn Notifications back on. After a Gateway restart, reconnect the app to register again.

## Relay-backed push for official builds

Official distributed iOS builds use an external push relay instead of publishing the raw APNs token to the Gateway. Official App Store builds from the public release lane use the hosted relay at `https://ios-push-relay.openclaw.ai`; this base URL is hardcoded for App Store distribution and does not read any override.

Custom relay deployments require a deliberately separate iOS build/deployment path whose relay URL matches the Gateway relay URL. The App Store release lane never accepts a custom relay URL. If you're using a custom relay build, set the matching Gateway relay URL:

```json5
{
  gateway: {
    push: {
      apns: {
        relay: {
          baseUrl: "https://relay.example.com",
        },
      },
    },
  },
}
```

How the flow works:

- The iOS app registers with the relay using App Attest and a StoreKit app transaction JWS.
- The relay returns an opaque relay handle plus a registration-scoped send grant.
- The iOS app fetches the paired Gateway identity (`gateway.identity.get`) and includes it in relay registration, so the relay-backed registration is delegated to that specific Gateway.
- The app forwards that relay-backed registration to the paired Gateway with `push.apns.register`.
- The Gateway uses that stored relay handle for `push.test`, background wakes, and wake nudges.
- If the app later connects to a different Gateway or a build with a different relay base URL, it refreshes the relay registration instead of reusing the old binding.

What the Gateway does **not** need for this path: no deployment-wide relay token, no direct APNs key for official App Store relay-backed sends.

Expected operator flow:

1. Install the official iOS app.
2. Optional: set `gateway.push.apns.relay.baseUrl` on the Gateway only when using a deliberately separate custom relay build.
3. Pair the app to the Gateway and let it finish connecting.
4. The app publishes `push.apns.register` once it has an APNs token, the operator session is connected, and relay registration succeeds.
5. After that, `push.test`, reconnect wakes, and wake nudges can use the stored relay-backed registration.

## Background alive beacons

When iOS wakes the app for a silent push, background refresh, or significant-location event, the app attempts a short node reconnect and then calls `node.event` with `event: "node.presence.alive"`. The Gateway records this as `lastSeenAtMs`/`lastSeenReason` on the paired node/device metadata only after the authenticated node device identity is known.

When chat messages are waiting in the offline outbox, a silent push or background refresh wake then stays open for up to 8 seconds while they send, in order and with the usual retry backoff; a slow reconnect leaves less of that time, and a wake that does not reach the Gateway does not wait.

A wake that finds the node still connected skips the beacon while the last recorded beacon is less than 10 minutes old, so `lastSeenAtMs`/`lastSeenReason` keep their earlier values. A wake that finds the node disconnected reconnects and sends regardless of that window. Significant-location wakes run only while the node is disconnected, at most once every 3 minutes.

The app treats a background wake as successfully recorded only when the Gateway response includes `handled: true`. Older Gateways may acknowledge `node.event` with `{ "ok": true }`; that response is compatible but does not count as a durable last-seen update.

The app requests a background refresh when it moves to the background or cannot apply a silent push. A delivered refresh normally requests the next one. If you explicitly disconnect from the Gateway, a refresh delivered in that app session still finishes but does not request another until a new connection attempt begins. iOS decides when requests run. Turning off Background App Refresh for OpenClaw in iOS Settings stops these refreshes, but not push or significant-location wakes.

Compatibility note:

- `OPENCLAW_APNS_RELAY_BASE_URL` still works as a temporary env override for the Gateway (`gateway.push.apns.relay.baseUrl` is the config-first path).
- The App Store release build's push mode hardcodes the hosted relay host and never reads a relay-URL override — the `OPENCLAW_PUSH_RELAY_BASE_URL` build-time env var only affects local/sandbox iOS build modes.

## Authentication and trust flow

The relay exists to enforce two constraints direct APNs-on-gateway cannot provide for official iOS builds:

- Only genuine OpenClaw iOS builds distributed through Apple can use the hosted relay.
- A Gateway can send relay-backed pushes only for iOS devices that paired with that specific Gateway.

Hop by hop:

1. `iOS app -> gateway`: the app pairs with the Gateway through the normal Gateway auth flow, giving it an authenticated node session plus an authenticated operator session. The operator session calls `gateway.identity.get`.
2. `iOS app -> relay`: the app calls the relay registration endpoints over HTTPS with App Attest proof plus a StoreKit app transaction JWS. The relay validates the bundle ID, App Attest proof, and Apple distribution proof, and requires the official/production distribution path — this is what blocks local Xcode/dev builds from using the hosted relay, since a local build cannot satisfy the official Apple distribution proof.
3. `gateway identity delegation`: before relay registration, the app fetches the paired Gateway identity from `gateway.identity.get` and includes it in the relay registration payload. The relay returns a relay handle and a registration-scoped send grant delegated to that Gateway identity.
4. `gateway -> relay`: the Gateway stores the relay handle and send grant from `push.apns.register`. On `push.test`, reconnect wakes, and wake nudges, the Gateway signs the send request with its own device identity; the relay verifies both the stored send grant and the Gateway signature against the delegated Gateway identity from registration. Another Gateway cannot reuse that stored registration, even if it somehow obtains the handle.
5. `relay -> APNs`: the relay owns the production APNs credentials and the raw APNs token for the official build. The Gateway never stores the raw APNs token for relay-backed official builds; the relay sends the final push to APNs on behalf of the paired Gateway.

Why this design was created: to keep production APNs credentials out of user Gateways, avoid storing raw official-build APNs tokens on the Gateway, allow hosted relay usage only for official OpenClaw iOS builds, and prevent one Gateway from sending wake pushes to iOS devices owned by a different Gateway.

Local/manual builds remain on direct APNs. If you are testing those builds without the relay, the Gateway still needs direct APNs credentials:

```bash
export OPENCLAW_APNS_TEAM_ID="TEAMID"
export OPENCLAW_APNS_KEY_ID="KEYID"
export OPENCLAW_APNS_PRIVATE_KEY_P8="$(cat /path/to/AuthKey_KEYID.p8)"
```

These are gateway-host runtime env vars, not Fastlane settings. `apps/ios/fastlane/.env` only stores App Store Connect auth such as `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID`; it does not configure direct APNs delivery for local iOS builds.

Recommended gateway-host storage, consistent with other provider credentials under `~/.openclaw/credentials/`:

```bash
mkdir -p ~/.openclaw/credentials/apns
chmod 700 ~/.openclaw/credentials/apns
mv /path/to/AuthKey_KEYID.p8 ~/.openclaw/credentials/apns/AuthKey_KEYID.p8
chmod 600 ~/.openclaw/credentials/apns/AuthKey_KEYID.p8
export OPENCLAW_APNS_PRIVATE_KEY_PATH="$HOME/.openclaw/credentials/apns/AuthKey_KEYID.p8"
```

Do not commit the `.p8` file or place it under the repo checkout.

## Discovery paths

### Bonjour (LAN)

The iOS app browses `_openclaw-gw._tcp` on `local.` and, when configured, the same wide-area DNS-SD discovery domain. Same-LAN Gateways appear automatically from `local.`; cross-network discovery can use the configured wide-area domain without changing the beacon type.

### Tailnet (cross-network)

If mDNS is blocked, use a unicast DNS-SD zone (choose a domain; example: `openclaw.internal.`) and Tailscale split DNS. See [Bonjour](/gateway/bonjour) for the CoreDNS example.

### Manual host/port

Open **Settings → Gateway**, enable **Use Manual Gateway**, and enter the Gateway host + port (default `18789`).

A Tailscale Serve name (ending in `.ts.net`) with no port uses `443` with TLS. A
loopback-only Gateway behind Serve refuses connections on its own port, even
over Tailscale. When a connection is refused or times out, the error names the
address the app tried; for a refused tailnet address, connect to the `.ts.net`
name without a port or scan a new code from `openclaw qr`.

IPv6 host fields accept raw addresses such as `fd00::1` and bracketed addresses
such as `[fd00::1]`. Full Gateway URLs require brackets around the address,
for example `wss://[fd00::1]:18789`.

## Multiple Gateways

The app keeps a registry of every Gateway it has paired with, so you can switch between them without pairing again:

- **Settings → Gateway** shows a **Paired Gateways** list with the active Gateway marked. Tap an entry to switch; the app tears down the current sessions and reconnects to the selected Gateway.
- Credentials, TLS trust decisions, per-gateway preferences, and cached chat history are stored per Gateway. Switching never mixes state between Gateways, and push registration follows the active Gateway.
- Swipe a paired Gateway (or use its context menu) to **Forget** it, which removes its credentials, device tokens, TLS pin, and cached chats.
- Discovered Gateways must be visible on the network to switch to them; manual Gateways reconnect by saved host and port.
- Demo and screenshot mode hide saved Gateways: the sidebar picker and **Settings → Gateway** show only the fixture connection, without the **Paired Gateways** list or the manual Gateway, credential, and custom header settings. Scan a QR code or paste a setup code to connect a real Gateway.

## Computer Use relationship

The iOS app is a mobile node surface, not a Codex Computer Use backend. Codex Computer Use and `cua-driver mcp` control a local macOS desktop through MCP tools; the iOS app exposes iPhone capabilities through OpenClaw node commands such as `camera.*`, `screen.*`, `location.*`, and `talk.*`.

Agents can still operate the iOS app through OpenClaw by invoking node commands, but those calls go through the Gateway node protocol and follow iOS foreground/background limits. Use [Codex Computer Use](/plugins/codex-computer-use) for local desktop control and this page for iOS node capabilities.

## Voice wake + talk mode

- Voice Wake and Talk mode are available under **Settings → Voice & Talk**.
- Voice wake sends recognized commands to the active session; use Talk mode for spoken assistant replies.
- Switching chats or Gateways cancels pending Voice Wake commands and discards buffered recognition from the previous capture.
- OpenAI realtime Talk uses client-owned WebRTC when `talk.realtime.transport` is `webrtc`; an explicit `gateway-relay` configuration remains Gateway-owned. See [Talk mode](/nodes/talk).
- Talk-capable iOS nodes advertise the `talk` capability and can declare `talk.ptt.start`, `talk.ptt.stop`, `talk.ptt.cancel`, and `talk.ptt.once`; the Gateway allows those push-to-talk commands by default for trusted Talk-capable nodes.
- iOS may suspend background audio; treat voice features as best-effort when the app is not active.

### Start live voice with Siri or Shortcuts

The **Start Live Voice** App Shortcut opens OpenClaw to the current
chat and starts the same Talk path as the inline Talk control.

1. Open OpenClaw and [pair and connect to your Gateway](/platforms/ios#quick-start-pair-+-connect)
   first. Live voice uses your existing [Talk mode voice provider configuration](/nodes/talk);
   the shortcut does not configure a provider or bypass pairing.
2. In **Shortcuts → Apps → OpenClaw**, choose **Start Live Voice**. You can also
   ask Siri: **"Start live voice with OpenClaw"**.
3. Allow microphone access when iOS prompts. Unlock your iPhone if asked, and
   keep OpenClaw in the foreground while Talk starts. The shortcut does not
   bypass iOS unlock or foreground restrictions.

For quick access, save a shortcut containing **Start Live Voice**, then assign
it under **Settings → Action Button → Shortcut** on a supported iPhone, or use
**Add to Home Screen** in Shortcuts. Background voice remains subject to the
same iOS limits as Talk started inside the app.

## Common errors

- `NODE_BACKGROUND_UNAVAILABLE`: bring the iOS app to the foreground (camera/screen commands require it).
- Pairing prompt never appears: run `openclaw devices list` and approve manually.
- `Gateway setup incomplete`: the Gateway did not provide both node and operator credentials. Generate a new iPhone setup code from **Devices -> Connect a device** in the Control UI or `openclaw qr`, then scan it in **Settings -> Gateway**. Automatic reconnect stays paused until you retry setup; this is not a device-storage error.
- If setup cannot safely replace the Gateway's offline data, it stops before applying the replacement credentials. The setup code and manual endpoint stay available. Resolve the device-storage problem, then retry.
- Watch shows no iPhone state: confirm the iPhone reports `watchPaired: true`
  and `watchAppInstalled: true` in `watch.status`. If pairing is false, pair the
  Watch in Apple's Watch app. If installation is false, install the companion
  from **My Watch -> Available Apps**. After either change, open OpenClaw on the
  Watch once; immediate reachability still requires both apps to be running,
  while queued updates can arrive later in the background.
- Reconnect fails after reinstall: the Keychain pairing token was cleared; re-pair the node.

## Related docs

- [Pairing](/channels/pairing)
- [Discovery](/gateway/discovery)
- [Bonjour](/gateway/bonjour)
- [Stable HTTPS URL](/gateway/stable-https-url) — give a loopback-only Gateway a stable, tailnet-only HTTPS URL with Tailscale Serve
