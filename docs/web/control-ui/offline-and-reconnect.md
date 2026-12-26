---
doc-schema-version: 1
summary: "What the Control UI keeps when the Gateway connection drops, and how it recovers"
read_when:
  - The Control UI shows Reconnecting or drops messages
  - Understanding what happens to queued input while offline
title: "Offline and reconnect"
sidebarTitle: "Offline and reconnect"
---

What survives a dropped connection, and how the Control UI recovers when it returns.

<a id="connection-loss-and-reconnect" />

## Connection status

A dropped Gateway connection does not sign you out. The dashboard stays visible
and retries automatically.

- The sidebar avatar has a connection dot: green when healthy, amber during
  recovery or suspension, red when disconnected or a refresh is required.
- The sidebar footer explains the interruption and briefly shows **Connected**
  after recovery. With the sidebar collapsed, a flag beside the avatar appears
  for four seconds on status changes. On mobile, status replaces the header
  breadcrumb and badges the menu button.
- On desktop, a cached conversation shows a centered indicator below the pane
  header, for example **Reconnecting… · Saved conversation**.
- The status counts queued messages and session changes, and offers **Retry**
  when an immediate attempt is available. Hover or focus it for the redacted
  connection error and WebSocket close code. **Retry now** is also in the
  account menu.
- The first connection has a two-second grace period before status appears. A
  closed connection shows status immediately.

Sign-in failures use the sign-in flow, and a required dashboard refresh uses its
reload flow; **Retry** does not replace either. On first open without usable
cached state, the UI shows an animated OpenClaw mark while it connects. The
login gate appears only after the connection fails or the Gateway rejects
authentication (bad token or password, missing trusted identity, revoked
pairing).

### Retry timing

| Behavior                     | Timing                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| First automatic retry        | 800–960 ms                                                         |
| Sustained retry interval     | 12.5–15 s; a longer Gateway retry hint wins                        |
| Gateway startup retry hints  | 100–2000 ms                                                        |
| Requests refused at startup  | Wait doubles up to 8 s (or a longer server hint), then load        |
| Dead-link check, idle        | After two heartbeat intervals of silence (60 s by default)         |
| Dead-link check, pending ask | About 5 s after a request if nothing has arrived since             |
| Probe window                 | 10 s or three times the last probe round trip, whichever is longer |
| First reply                  | 60 s from the earliest unanswered request on this connection       |

A missing reply to a presence or viewer update does not disconnect an otherwise
responsive tab. The browser still checks for a silent connection.

Any event or reply on this connection ends the silence check. The browser sends
one confirmation halfway through the probe window and reconnects after another
full window of silence. The window cannot exceed the longer of 10 seconds and
two heartbeat intervals.

Incoming data does not confirm delivery. Only a matching reply, error, or
acceptance clears a request's first-reply deadline. Other traffic, later sends,
and local timeouts do not restart it. The browser still waits for a final result
after acceptance. For long operations such as downloads or workspace restores,
older Gateways use only the silence check. Ordinary chat sends still use the
60-second limit.

If the Gateway takes at least five seconds to acknowledge a send and the visible
chat stays quiet, the chat checks the run status sooner than usual. If the run
has finished, the chat loads the saved reply without resending your message.

The browser does not automatically replay a one-time approval command sent
during another turn. Its reply deadline is 60 seconds, or five minutes on an
older Gateway, including when you attach audio. If the command times out, check
the conversation before trying again.

Hidden tabs do not probe. Returning to a suspended tab or regaining network
connectivity can recover a stale connection, but does not retry one that needs a
page reload, corrected credentials, or a new pairing request. A visible tab that is
reconnecting also checks same-origin reachability, so it recovers even when the
OS never reports an offline or online change.

When the open conversation has a message ready to send or a reply in progress,
the browser gives it priority on reconnect. Automatic catalog and background
list refreshes can wait for that turn to finish, for up to two minutes across
reconnects. You can still open a picker, refresh a list, approve a request, or
stop the run without waiting for those refreshes.

Apart from the queues described below, reconnecting never replays requests.
Reads retry; plugin installs, setup answers, and Usage exports must be repeated
by hand.

### Incompatible protocol after an update

If an update or rollback leaves a tab on an incompatible protocol, the tab
reloads the document served by the same Gateway. It reloads once per server
build and at most once every 60 seconds. If the reloaded page still cannot
connect, it shows the compatibility error and **Refresh**. Reopen the Gateway's
dashboard, or update and restart the Gateway so its UI matches its protocol. A
separately hosted UI must be updated at its own host.

## Busy initial connection

If the WebSocket upgrade fails but the same-origin Gateway still answers
`/healthz`, the sign-in screen shows **Gateway busy, retrying…** with a
countdown. No action is needed. This can happen when many visitors share one IP
and exhaust the
[preauth connection budget](/gateway/security/rate-limiting#unauthenticated-websocket-connections).
Unreachable Gateways show **Gateway unreachable** guidance; cross-origin
Gateways are not checked.

## Warm reload

After a successful sign-in, the browser can reopen its cached shell, sidebar,
conversation, and drafts while the Gateway is unreachable. This works for token
and device-token sign-ins, and for trusted-proxy, Tailscale, and password
sign-ins when the Gateway supplies a stable recovery identity. One-time bootstrap
credentials are never kept for offline use, and no password or new bearer
credential is saved.

- You can read, draft, and queue input offline. Sending and synchronization wait
  until the Gateway revalidates the account.
- Cached data never authorizes Gateway actions. Agent pickers, sharing menus,
  **Stop**, and child-session navigation wait for live data.
- Cached transcripts, roster data, drafts, and queued input are separated by
  Gateway and account. Switching accounts cannot send the previous account's
  input.
- Authentication or pairing rejection, **Forget this browser**, and credential
  replacement retire cached access. A proxy sign-out outside OpenClaw takes
  effect when the Gateway is reachable again.
- Anyone with access to the browser profile can read its cached data. Clearing
  site data removes it, including drafts and sign-in state.

| Cached item          | Limit                                                                     |
| -------------------- | ------------------------------------------------------------------------- |
| Boot and roster      | 30-day expiry                                                             |
| Transcript           | 80 most recent rows per conversation; older history loads as you scroll   |
| Inline thumbnails    | 32 thumbnails, 8 MiB total, 256 KiB each; no animated or full-size images |
| Link and image facts | 8 links and 8 images per row                                              |

Sessions that are deleted are removed from the cache. If browser storage is
unavailable, the connection screen appears as usual.

## Queued session changes

While the same connection recovers, these session changes apply immediately and
queue for the Gateway:

- rename, icon, color, or existing category
- archive, unarchive, and delete (confirmation dialogs still appear)
- message reactions

The status count includes them. Later changes to the same field replace earlier
queued ones. They send in order after reconnect with the same credentials. The
Gateway still checks permissions; rejected changes roll back and show an error.

The queue is memory-only. Closing or reloading the tab loses it, so the browser
asks before leaving. Switching Gateway or account, or signing out, discards it
and shows how many changes were lost.

These actions need a live connection: creating categories, moving sessions
between projects or workspaces, shared pins, sharing or visibility, approvals,
settings, model changes, terminal actions, and archiving a nested subtree.
Personal sidebar pins work offline.

## Chat messages while offline

Sending waits during the first connection and account recovery; the draft stays
in the composer. After that, ordinary text and attachment messages queue in a
per-tab browser outbox and send automatically after reconnect.

A message queued offline in an open chat can send before history loads when the
browser saved its conversation and position. A Gateway that supports this check
accepts the message only while the conversation is idle. Otherwise the browser
checks the conversation first. Messages without a saved position wait for
history.

| State                     | Meaning                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| **Waiting for reconnect** | Not yet acknowledged; resends with its original `runId` and `idempotencyKey`               |
| **Needs review**          | Its conversation is unknown, or an earlier send could not be verified; **Retry** to decide |
| **Not sent**              | The Gateway rejected it; use **Retry** or **Discard**                                      |

- If the chat resets while **Retry** is waiting, or the browser can't confirm
  it's still the same conversation, the message stays **Not sent**. Your draft
  stays in the composer. Check the current chat before choosing **Retry** again.
- **Retry** on a message with an unknown conversation binds it to the
  conversation you are viewing. If an older Gateway could not verify an earlier
  send, **Retry** keeps the original ID.
- If the Gateway confirms a stop before it accepted a message, only an explicit
  **Retry** sends it again, with its original ID, conversation, and branch.

- The Gateway recognizes a recorded submission in the same session, so a resend
  does not start a second turn. Reusing a key with different content is rejected.
- **Discard** removes only this browser's copy. It does not cancel work the
  Gateway already accepted.
- Queued messages keep their original conversation and agent. Edit, reorder, or
  remove them in the queue above the composer. Messages the Gateway already
  holds can be removed but not edited.
- **Stop** can queue a stop for a specific run. A session-wide stop is not
  queued.
- If `/steer` or `/redirect` fails to start, the draft is restored when the
  composer is empty.
- **Notifications → System** lists local submissions that failed or need
  recovery. **Review** opens the conversation.

Attachments are stored in IndexedDB. The outbox holds up to 25 MiB of
attachments per message and 250 MiB per browser origin. Gateway limits still
apply. A message is sent only when all of its attachments are readable.
Incognito chats use a smaller in-tab outbox.

After a graceful Gateway restart, running conversations resume and accepted
queued messages follow in order. After a crash, queued input becomes a cancelled
send with its text intact so you can resend it.

### Saved input from older versions

Older saved drafts and queued messages appear as **Unsent** or **Draft** rows
above the composer. Open the intended conversation with an empty composer,
choose **Restore**, and confirm. **Delete** removes the saved copy. Recovered
messages stay paused; check for earlier delivery before **Retry**. Do not clear
site data while saved input still needs recovery. If a storage error persists,
reload without clearing site data.

## Settings and panels during a disconnect

Model Providers, Plugins, Devices, Skills, Profile, Channels, Cloud Workers,
GitHub connection editors, Session Storage, and plugin Settings panels keep
their loaded data and unsaved edits through a temporary disconnect. Reconnect
refreshes the data without discarding edits. These edits are not persisted;
reloading or closing the tab can lose them, including entered credentials.

Configuration form edits resume autosave after reconnect only if the
configuration revision is unchanged. Otherwise autosave pauses for you to
review. Raw configuration edits stay manual-save-only.

Inline visualizations keep their frame and local state through a reconnect to
the same Gateway and account. Slow widgets show a notice after 10 seconds and
fail after 30 seconds.

If a conversation no longer exists after reconnect, for example an incognito
conversation after a Gateway restart, the page shows **Session not found**.

## Gateway updates and suspended tabs

An open tab checks the UI build when it returns to the foreground, comes back
online, or is restored from history. After an update, tabs reload automatically
and keep the current route and saved drafts.

Unsaved work blocks automatic reloads:

- **Unsaved file edits**: save or discard each file. If the editor is
  unavailable after an update, choose **Review file drafts** to copy or download
  them, or **Keep drafts** to stay protected.
- **Open queued-message edit**: choose **Review edit**, save or cancel, then
  **Refresh for full capabilities**.
- **Side chat comments**: wait while the composer shows **Saving…**.

During startup, slow downloads show **Control UI is still loading**. If the app
cannot start, it retries up to three times, then offers **Try again**. If a view
fails to download during an outage, the page retries when the Gateway is
reachable. Text typed on a failed loading screen stays editable so you can copy
it before **Reload**.

## Offline page reload

Production builds install a service worker that caches the app shell, the Chat
and New Session views, and the signed-out fallback. After that, reloading a
built-in route can open from cache when the Gateway is unreachable. Navigation
tries the network first and falls back after 10 seconds; HTTP authentication
responses are not replaced.

When the browser is online and idle, the service worker also downloads the rest
of the built-in interface so offline menus work. It skips this download on
Save-Data and slow-2g or 2g connections. Non-English language catalogs, the
Mermaid renderer, and plugin assets are not included. API, download,
authentication, and `/plugins/` paths always need the network. Keeping a tab open
is the most reliable way to work through outages.

## Fresh visits during Gateway downtime

A stopped Gateway cannot serve a page. A browser that already has the
[cached shell](#offline-page-reload) still works; a first visit, cleared cache,
or unavailable storage needs a server that is still running.

If you already run a reverse proxy, it can serve a holding page while the Gateway
is down. A proxy on the same host covers Gateway restarts but not a host reboot.

### Example: an existing Caddy proxy

Merge this into your existing Caddy site. Keep your authentication before `vars`
in the same `route`, and keep your upstream address, identity headers, and
`reverse_proxy` options. See [trusted proxy auth](/gateway/trusted-proxy-auth).

```caddy
route {
    # Keep your existing authentication directives here.
    vars openclaw_gateway_proxy true
    reverse_proxy 127.0.0.1:18789 {
        # Keep your existing proxy options and identity headers here.
    }
}

handle_errors 502 503 504 {
    @gatewayProxy vars openclaw_gateway_proxy true
    handle @gatewayProxy {
        header {
            Cache-Control "no-store"
            Retry-After "5"
        }
        @uiNavigation {
            method GET HEAD
            path / /dashboard /dashboard/* /chat /chat/*
            header Sec-Fetch-Mode navigate
            header Sec-Fetch-Dest document
        }
        handle @uiNavigation {
            header Content-Type "text/html; charset=utf-8"
            respond `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenClaw temporarily unavailable</title>
<h1>OpenClaw is temporarily unavailable</h1>
<p>The Gateway is not responding. It may be restarting or offline.</p>
<p><a href="">Try again</a> in a few seconds.</p>
</html>` 503
        }
        handle {
            header Content-Type "application/json"
            respond `{"error":{"type":"service_unavailable","message":"Gateway temporarily unavailable"}}` 503
        }
    }
    respond "{err.status_text}" {err.status_code}
}
```

The marker limits this response to failures after authentication. Caddy's
[`handle_errors`](https://caddyserver.com/docs/caddyfile/directives/handle_errors)
handles proxy transport failures only, so Gateway `401`, `403`, and `503`
responses pass through unchanged. Other requests get JSON `503` with
`Retry-After: 5` and `Cache-Control: no-store`.

If you use `gateway.controlUi.basePath`, prefix each UI path with it. For
`/openclaw`, include both `/openclaw` and `/openclaw/` for the root page. Do not
match API, health, download, or plugin endpoints.

Validate, then test against a disposable Gateway that is stopped:

```bash
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
curl -i https://openclaw.example.com/ \
  -H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document'
curl -i https://openclaw.example.com/healthz
curl -I https://openclaw.example.com/ \
  -H 'Sec-Fetch-Mode: navigate' -H 'Sec-Fetch-Dest: document'
```

Expect HTML `503`, JSON `503`, and a bodyless `503`. Unauthenticated requests
must still follow your proxy's sign-in policy. A retry hint does not make it safe
to replay writes whose outcome is unknown.

## Reloading a session link

Authenticated app documents include the presentation config from
`control-ui-config.json`, so the first render shows the configured assistant
identity before the WebSocket connects. These documents are private and
`no-store`. Reconnects refresh the Gateway's config.

<a id="temporary-disconnections" />

During a disconnect, loaded data and page-local drafts stay in memory but may be stale. Reconnecting never replays Gateway actions.
