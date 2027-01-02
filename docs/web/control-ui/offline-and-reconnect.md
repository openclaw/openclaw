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
<a id="temporary-disconnections" />

## Connection status

A dropped Gateway connection does not sign you out. The dashboard stays visible
and retries automatically.

On a slow link, the dashboard can wait up to 65 seconds each for the WebSocket
to open, for the Gateway challenge, and for sign-in to finish. The Gateway
also has its own [handshake deadline](/gateway/protocol/handshake#hello-response).

- The sidebar avatar has a connection dot: green when healthy, amber during
  recovery or suspension, red when disconnected or a refresh is required.
- The sidebar footer explains the interruption and briefly shows **Connected**
  after recovery. On mobile, the status replaces the header breadcrumb.
- A cached conversation shows a connection notice such as **Reconnecting**.
- The status counts queued messages and session changes. Hover or focus it for the
  connection error and WebSocket close code.
- Choose **Retry** in the status, or **Retry now** in the account menu, to
  reconnect at once.

The login screen appears only when the connection fails on first open, or when the
Gateway rejects your sign-in (bad token or password, missing trusted identity,
revoked pairing). **Retry** does not fix a sign-in failure or a required refresh.

### Retry timing

| Behavior                                                     | Timing                                                |
| ------------------------------------------------------------ | ----------------------------------------------------- |
| First automatic retry                                        | About 1 second                                        |
| Later retries                                                | Up to 15 seconds apart, or longer if the Gateway asks |
| Retries while the Gateway starts                             | Up to 8 seconds apart, or longer if the Gateway asks  |
| Visible browser tab, silent connection, nothing pending      | Check at about 18 seconds; retry at about 33 seconds  |
| Silent connection, request pending                           | Checked after about 5 seconds                         |
| Return to the tab, or wake from sleep of more than 3 seconds | Checked at once                                       |
| Request with no reply or acceptance                          | Usually 60 seconds, unless a reply is progressing     |

A reply in one chat does not extend the wait for another request. If data is
still arriving, the browser can time out just the unanswered request. It also
checks whether the Gateway still answers requests. If only events arrive and
the check goes unanswered, the browser reconnects after 15 seconds by default.

On a completely silent connection, a send that Chat can retry normally triggers
a reconnect in about 33 seconds. A confirmed queued `/reset` gets up to 60 seconds
on a silent connection. While heartbeats keep arriving, Chat waits for the
original acknowledgment even if a ping goes unanswered. If the Gateway refused
the reset before accepting it, Chat can retry on the same connection without
asking again if the conversation and access still match. If the outcome is
unknown, Chat does not repeat the reset automatically. Check the conversation
before choosing **Retry**.

When assistant text arrives for a send with a finite timeout, Chat keeps waiting
for the acknowledgment within that original timeout. Without a client timeout,
the 60-second check still applies. The idle-tab setting does not change it.

A missing reply to a presence or viewer update does not disconnect an otherwise
responsive tab. If a session status check times out, a later successful ping
keeps that missed reply from disconnecting the tab.

If a chat history request stalls, the browser checks the
connection before the deadline. A successful check keeps live replies flowing
while history recovers.

Hidden tabs do not check the connection. They recover when you return to them or
when the network comes back.

To change the browser waits below, set these keys in the Gateway's
[`timeouts` map](/gateway/configuration-reference#operation-timeouts) and reload
its dashboard. Use whole milliseconds. Remove a key to restore its default.

| Key                          | Type    | Default   | What it changes                                                     |
| ---------------------------- | ------- | --------- | ------------------------------------------------------------------- |
| `control-ui.idle-socket`     | Integer | 33,000 ms | How long a visible, idle tab tolerates silence before reconnecting. |
| `control-ui.opening-history` | Integer | 30,000 ms | Wait for history bundled with a subscription, not separate reads.   |
| `control-ui.reply-probe`     | Integer | 15,000 ms | Wait for a reply to the connection check after a request stalls.    |

The browser checks idle connections about once a second. A slow connection or
an actively arriving history response can extend the opening wait, up to eight
times the history budget or the browser timer limit, whichever comes first.
A per-request timeout takes precedence. These settings don't change native app
timeouts or the sign-in deadline.

If a one-time approval command sent during another turn times out, check the
conversation before you try again. The browser does not resend it.

After a reconnect, the open conversation loads first. Other lists can take up to
two minutes to refresh. Opening a picker or refreshing a list loads it at once.

Reconnecting resends only the queues described below. Repeat plugin installs,
setup answers, and Usage exports yourself.

### Incompatible protocol after an update

If an update or rollback leaves a tab on an incompatible protocol, the tab reloads
once by itself. If it still cannot connect, it shows the compatibility error and
**Refresh**. Reopen the Gateway's dashboard, or update and restart the Gateway. A
separately hosted UI must be updated at its own host.

## Busy initial connection

If the Gateway is running but refuses new connections, the sign-in screen shows
**Gateway busy, retrying…** with a countdown. No action is needed. This can happen
when many visitors share one IP address and use up the
[connection budget](/gateway/security/rate-limiting#unauthenticated-websocket-connections).
An unreachable Gateway shows **Gateway unreachable** guidance.

## Warm reload

After a successful sign-in, the browser can reopen its cached sidebar,
conversation, and drafts while the Gateway is unreachable. This works for token,
device-token, trusted-proxy, Tailscale, and password sign-ins. Passwords are never
saved.

- You can read, draft, and queue input offline. Everything else waits for the
  Gateway.
- Cached data never authorizes Gateway actions.
- Cached data is separate for each Gateway and account. Switching accounts cannot
  send the previous account's input.
- A rejected sign-in or pairing, **Forget this browser**, and a credential change
  end cached access. A proxy sign-out outside OpenClaw takes effect when the
  Gateway is reachable again.
- While a chat is open and visible, the Control UI refreshes its saved copies of the
  five other conversations you opened last in this browser. It skips archived and
  snoozed conversations and waits for running ones to finish. Incognito
  conversations are never cached.
- Anyone with access to the browser profile can read its cached data. Clearing
  site data removes it, including drafts and sign-in state.

| Cached item       | Limit                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| Session list      | 30-day expiry                                                             |
| Transcript        | 80 most recent rows per conversation; older history loads as you scroll   |
| Inline thumbnails | 32 thumbnails, 8 MiB total, 256 KiB each; no animated or full-size images |

## Queued session changes

While the same connection recovers, these session changes apply immediately and
queue for the Gateway:

- rename, icon, color, or existing category
- archive, unarchive, and delete (confirmation dialogs still appear)
- message reactions

They send in order after reconnect. If the Gateway rejects a change, it rolls back
and shows an error.

Closing or reloading the tab loses the queue, so the browser asks before leaving.
Switching Gateway or account, or signing out, also discards it.

These actions need a live connection: creating categories, moving sessions
between projects or workspaces, shared pins, sharing or visibility, approvals,
settings, model changes, terminal actions, and archiving a nested subtree.
Personal sidebar pins work offline.

## Chat messages while offline

During the first connection, your draft stays in the composer. After that, text and
attachment messages queue in the tab and send automatically after reconnect.

If you close the tab or browser first, reopen the chat in the same browser. The
queued messages return to their conversations and send once the Gateway is back.
This needs HTTPS or localhost. Closing the tab discards them over plain HTTP, in an
OpenClaw incognito chat, when the browser's storage is full, or after you switch
accounts or choose **Forget this browser**.

If the Gateway rejects your sign-in, the queued messages wait until you sign in to
the same account again.

If you close a tab while sending a microphone recording, reopen the same chat in
the same browser. **Saved on this device** lets you play or delete the recording.
Choose **Send** to send it yourself. If the conversation has moved on, the clip
stays on your device and **Send** is unavailable. If browser storage is full,
download the recording before leaving the tab.

| State                     | Meaning                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| **Waiting for reconnect** | Not yet acknowledged; resends automatically                                                |
| **Needs review**          | Its conversation is unknown, or an earlier send could not be verified; **Retry** to decide |
| **Not sent**              | Choose **Retry**, **Discard**, or **Edit** when available                                  |

- **Retry** on a message with an unknown conversation sends it to the conversation
  you are viewing.
- If the chat was reset, check the current chat before you choose **Retry**.
- An automatic resend does not start a second turn.
- **Discard** removes only this browser's copy. It does not cancel work the
  Gateway already accepted.
- If a message failed before delivery started, **Edit** opens its saved text
  above the composer. Send the correction or cancel to keep the original.
  Neither action replaces your current draft.
- Edit, reorder, or remove queued messages above the composer. Messages the
  Gateway already holds need a connection for that.
- **Stop** can queue a stop for a specific run, but not for the whole session.
- **Notifications → System** lists messages that failed or need recovery.
  **Review** opens the conversation.

The browser queues up to 25 MiB of attachments per message and 250 MiB in total.
Gateway limits still apply. Incognito chats have a smaller limit.

After a Gateway restart, running conversations resume and accepted queued messages
follow in order. Accepted queued messages also run after a crash. See
[Input durability](/concepts/queue#input-durability) for the exceptions.

### Saved input from older versions

Older saved drafts and queued messages appear as **Unsent** or **Draft** rows
above the composer. Open the intended conversation with an empty composer,
choose **Restore**, and confirm. **Delete** removes the saved copy. Recovered
messages stay paused; check for earlier delivery before **Retry**. Do not clear
site data while saved input still needs recovery. If a storage error persists,
reload without clearing site data.

## Settings and panels during a disconnect

Settings pages keep their loaded data and unsaved edits through a disconnect.
Reloading or closing the tab can lose those edits, including entered credentials.

Configuration form edits resume autosave after reconnect, unless the configuration
changed in the meantime. Then autosave pauses for you to review. Raw
configuration edits save only when you choose **Save**.

Plugin pages and panels that follow connection changes stay open too. Other
plugin views, pages a plugin shows in a frame, and **Logbook** load again once the
connection returns. All of this closes and loads again if the Gateway accepts a
different account, gives you fewer permissions, or has been replaced.

If a conversation no longer exists after reconnect, for example an Incognito
conversation after a Gateway restart, the page shows **Session not found**.

## Gateway updates and suspended tabs

After an update, open tabs reload automatically and keep the current page and saved
drafts.

Unsaved work blocks automatic reloads:

- **Unsaved file edits**: save or discard each file. If the editor is
  unavailable after an update, choose **Review file drafts** to copy or download
  them, or **Keep drafts** to stay protected.
- **Open queued-message edit**: choose **Review edit**, save or cancel, then
  **Refresh for full capabilities**.
- **Side chat comments**: wait while the composer shows **Saving…**.

If the app cannot start, it retries up to three times, then offers **Try again**.

## Offline page reload

After your first visit, reloading a built-in page can open it from the browser cache
when the Gateway is unreachable. The browser tries the network first and falls back
after 3 seconds for a visited page when the whole current version is saved, or after
10 seconds otherwise. It always allows 10 seconds when this browser is signed out
(including immediately after forgetting this browser), behind a proxy that asks you to
sign in, for a chat behind [trusted proxy sign-in](/gateway/trusted-proxy-auth), and
for older messages in a published chat.

To change the 3-second wait, set `control-ui.saved-page` in the Gateway's
[`timeouts` map](/gateway/configuration-reference#operation-timeouts), in whole
milliseconds. The browser picks it up on a later visit while the Gateway is reachable.
Values above 10,000 have no effect. Remove the key to restore the default.

While the browser is idle, it also caches the rest of the built-in interface. It
skips this on Save-Data and 2G connections. It does not cache language files other than
English, Mermaid diagrams, or plugins. Downloads and sign-in always need the network.
Keeping a tab open is the most reliable way to work through outages.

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

The `vars` marker limits this response to requests that passed authentication. The
Gateway's own `401`, `403`, and `503` responses pass through unchanged. Requests
that are not page loads get a JSON `503`.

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
must still follow your proxy's sign-in policy. A `503` does not prove that a write
failed, so check its result before you send it again.

## Related

- [Chat](/web/control-ui/chat)
- [Sessions and sidebar](/web/control-ui/sessions-and-sidebar)
- [Restart recovery](/gateway/restart-recovery)
