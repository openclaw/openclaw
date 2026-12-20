---
summary: "Control UI routes, focus presentations, stable session links, and connection handoff parameters"
read_when:
  - You need to bookmark or share a Control UI session
  - You need to publish or revoke a world-readable session transcript
  - You run the Control UI behind a login proxy and need social previews to unfurl
  - You are adding or changing a Control UI route
  - You need a terminal, desktop, approval, onboarding, or remote Gateway URL
title: "Control UI URLs"
---

The Control UI uses readable paths for pages and session links. A configured
`gateway.controlUi.basePath` prefixes every path below. For example, `/chat/main`
becomes `/openclaw/chat/main` when the base path is `/openclaw`.

## Session and dashboard URLs

**Copy link** in the session menu uses the connected Gateway's public Control UI address
when `gateway.publicOrigin` is configured, including its
`gateway.controlUi.basePath`. This keeps links shareable when the desktop app
connects through a local SSH tunnel. Without a public origin, copied links use
the connected Gateway's HTTP(S) address; a tunnel-only address remains local.
When you reach the claw through OpenClaw ID remote access, **Copy link** uses the
claw's own address instead, so it opens for members who reach it the same way.
Preview and public links keep the public address, because only members can use
the claw's address.
Normal navigation and **Open in** continue using the current UI. Copied links
contain no connection credentials. Recipients need Gateway access unless the
thread has [public access](/web/urls#public-session-transcripts) enabled.

If the Gateway disconnects while a session link is loading, the Control UI retries
the interrupted load after reconnecting. Navigating elsewhere cancels that recovery;
it does not reopen an old destination or add a browser-history entry. Already loaded
conversations stay mounted across reconnects.

The Dashboards gallery adds `?dashboard=expanded` to the owning task's chat
link, for example `/chat/main/deploy-monitor-6db92d48?dashboard=expanded`.
This makes Dashboard the main view and focuses it. **Restore split** brings
the side panel alongside the dashboard. Ordinary task navigation restores the browser's
saved task arrangement instead of forcing a dashboard-only view.

Chat and dashboard views are parallel route namespaces:

```text
/chat/main/deploy-monitor-6db92d48
/dashboard/main/deploy-monitor-6db92d48
/chat/main/telegram/12345
/chat/main/cron/nightly/run/8821
/chat/main
```

The path grammar is:

```text
/<namespace>/<agentId>
/<namespace>/<agentId>/<sessionRef>
/<namespace>/<agentId>/<restSegment>/<restSegment>...
```

`<namespace>` is either `/chat` or `/dashboard`. The first form opens that
agent's main session. The other forms encode one immutable session key in one of
two ways.

The short-id form applies to non-Incognito sessions when the key's rest, everything after
`agent:<agentId>:`, ends in a UUID. `<sessionRef>` is an optional display-name
slug plus a short id, such as `deploy-monitor-6db92d48`. Within the agent named
in the path, the short id is authoritative: at least eight lowercase hexadecimal
characters from the start of the key's trailing UUID, with UUID dashes omitted.
Longer prefixes up to all 32 hexadecimal characters are accepted. The row's
rotating `sessionId` is not part of the URL identity.

The Control UI generates links with all 32 UUID characters by default, so a
selected session keeps its identity even when another session shares its prefix
and display name. Existing shorter links still resolve, and the disambiguation
view can offer the shortest unique prefix. Resolving a literal or display-name
link to a UUID session also keeps the full UUID in its standard URL.

Every other key uses the literal-key form. Each colon-delimited segment after
`agent:<agentId>:` becomes one URL-encoded path segment. For example,
`agent:main:telegram:12345` becomes `/chat/main/telegram/12345`, and
`agent:main:cron:nightly:run:8821` becomes
`/chat/main/cron/nightly/run/8821`.

Incognito sessions always use the literal-key form, even when their keys end
in a UUID. For example, an Incognito link looks like
`/chat/main/dashboard/incognito-12345678-90ab-cdef-1234-567890abcdef`.
Incognito sessions are excluded from short-id and display-name discovery;
their exact links still require administrator access and can be reloaded while the
session exists in the running Gateway. Reloading the browser does not end the
session; restarting the Gateway does. Reopen an existing session from the sidebar to replace an old
short-id link that reports **Session not found**.

Literal rest segments exactly equal to `.` or `..` use `~dot` and `~dotdot` so
browsers cannot collapse them as relative path segments. A literal segment that
starts with `~` doubles that leading character to keep the encoding reversible.
When an otherwise literal one-segment rest could be mistaken for a short id,
the builder inserts `~key` before it, for example
`agent:main:release-deadbeef` becomes
`/chat/main/~key/release-deadbeef`. The marker forces literal interpretation
when a reference could otherwise be ambiguous. Builders also use it for the
ordinary key `agent:research:global`, producing `/chat/research/~key/global`
to distinguish it from the raw `global` home-session key, which uses
`/chat/research`. Existing `/chat/research/global` literal links still resolve
to `agent:research:global`.

The reserved single-segment literal rest names are `main`, `global`, `boot`,
and `sessions`. Exactly one segment after the agent id is literal when it is
reserved or does not contain a valid short id; otherwise it is a short reference.
Two or more segments after the agent id are always literal.

The main session `agent:research:main` uses the agent-only path
`/chat/research`. Custom `session.mainKey` values are ignored by config loading;
setting it to `"workspace"` does not make `/chat/research/workspace` a main-session
route. It follows ordinary session lookup; if no existing session matches, it shows
**Session not found**.

### Stability contract

The following parts are stable URL contracts:

- The `/chat` and `/dashboard` namespace words.
- The agent id and key UUID short id together in short-id URLs.
- The arity and short-versus-literal parsing rules above.

In short-id form, the agent segment scopes session lookup; it is not decorative.
Changing it can make the link stop resolving or select a different visible session
with the same UUID prefix. This applies even when the link contains all 32 UUID
characters. Changing an agent's display name does not change its id in the URL.

The slug is an optional display-name hint. A stale slug does not invalidate a
unique UUID-prefix match within the selected agent. If several visible sessions
match the prefix, matching slugs narrow the candidates. Exactly one remaining
candidate resolves; otherwise the disambiguation view is shown. A slug that
matches none of the candidates is ignored. After resolution, the Control UI
replaces the address bar with the standard session path and current display-name
slug without adding a browser-history entry.

Renaming a session or rotating its `sessionId` does not break an otherwise unique
short-id link. Moving a session to a different agent id is not covered by this
stability guarantee; use its current link. A URL does not bypass
session authorization or enable public access.

In literal-key form, the agent segment is authoritative because it is part of
the reconstructed session key. The remaining literal segments are authoritative
too. A slug, when present, is always decorative; literal-key forms do not
synthesize one.

As a best-effort convenience, an unescaped one-segment literal that does not
resolve as an exact session key is also checked against display-name slugs. One
exact slug match is replaced in the address bar with its full
`/<namespace>/<agentId>/<slug>-<shortId>` reference. If several sessions share
the slug, the UI shows the same disambiguation view used for short-id ties
instead of guessing. Exact short-id and literal-key references always win over
slug matching.

If one short id matches more than one session and the slug does not settle it,
the UI does not guess. It shows a small disambiguation view with the matching
display names, agents, and longer id prefixes. Use a longer prefix to make the
URL unique. Current Gateways return at most ten recent candidates; when that
bound is reached, the view treats the result as incomplete instead of guessing.

Opening the Control UI at `/` or `/chat` restores the browser's last selected
session. If that session no longer exists, the UI opens its agent's main session;
if the agent was removed, it uses the current agent instead. Explicit links to
missing sessions keep showing the "Session not found" recovery page.

To continue one of these links in the terminal or attach a coding harness, see
[Session synchronization and attachment](/concepts/session-attachment).

Standard links do not use `?session=` or `?face=`. Released links such as
`/chat?session=<sessionKey>` are accepted only at the application boundary as a
migration aid and immediately rewritten, without adding browser history, to the
standard path. The released `?face=dashboard` companion selects the
`/dashboard` namespace during that rewrite. Loaders and page code never read the
query-form identity, and new links must not emit it. In chat, an older link opens
the session without reloading the Control UI if it points to this Gateway and
contains a full `agent:` session key.

The Sessions list keeps its own `?session=` parameter because that parameter
expands a row; it is not a session deep link. The one-shot composer value
`?draft=` remains supported on chat and dashboard session paths.

### Native catalog links

Native catalog threads use the agent path with a source query:

```text
/chat/<agentId>?catalog=<catalogId>&host=<hostId>&thread=<threadId>
```

URL-encode each query value. The agent in the path owns the OpenClaw pane,
including catalog reads and continuation; `catalog`, `host`, and `thread`
identify the native source. Opening the same source under different agents
keeps their panes and drafts separate, including in split view. Continuing a
thread navigates to the adopted OpenClaw session link. The same catalog query
also works under `/dashboard/<agentId>`.

## Social previews

Use **Advanced → Copy details → Preview link** in a session's menu to share a link with an OpenClaw
social card. It opens a small public landing page; **Open dashboard** or
**Open session** then takes the recipient to the normal authenticated view.
**Copy link** in the root menu still copies the direct link.

For example, `/share/dashboard/main/deploy-monitor-6db92d48` previews
`/dashboard/main/deploy-monitor-6db92d48`. A configured Control UI base path
prefixes both paths. The preview serves Open Graph metadata and a 1200 × 630 PNG
at `/share/card.png`, plus a generic, silent five-second H.264 video at
`/share/preview-v1.mp4`, without requiring JavaScript or a Gateway connection.
The landing page starts with the still image. Expand **Play animation** for
native video controls. It does not autoplay, including for people who request
reduced motion. Playback is optional; the still image and destination link work
without JavaScript or video support.

The card shows generic OpenClaw branding, not the session's title, messages,
dashboard widgets, or screenshots. Preview requests never look up session state,
so the page does not reveal whether the target exists. The link itself still
contains the session route and, for catalog sessions, the catalog routing fields.
Treat those URLs as information you are choosing to share.

### Animated cards and platform support

The preview advertises the MP4 with [Open Graph video metadata](https://ogp.me/#structured)
and retains the PNG as both `og:image` and `twitter:image`. X still receives a
`summary_large_image` card. Some clients may use the video; others show only the
still. Open Graph metadata does **not** guarantee inline playback, animation,
looping, or autoplay on X. Client settings, data-saving behavior, and platform
policy remain outside OpenClaw's control.

X Player Cards are a separate integration, not a synonym for `og:video`. The
[official Player Card sample](https://github.com/twitterdev/cards) uses HTTPS
player/container and stream URLs plus `twitter:player` metadata. OpenClaw does
not add an embeddable player or change its frame restrictions for a decorative
brand animation. Test an actual posted preview on the intended X clients before
claiming animated-card support; metadata validation alone is not playback proof.

Chat platforms cache previews independently of the Gateway's HTTP cache headers.
After deployment, use a fresh preview URL when testing, and allow for platform
recrawling. Existing posts may continue showing old artwork. Published video
artwork has a versioned path; replacing it requires a new asset name and matching
Gateway route/metadata changes. The PNG remains a usable fallback.

The artwork is fixed branding, not a recording of a conversation. Public
transcripts retain their session-specific static cards; this animation applies
to the generic `/share/chat/*` and `/share/dashboard/*` preview pages. The
`openclaw.ai` marketing site is a separate deployment and is not changed by the
Gateway's Control UI build.

To revise the artwork, edit `ui/config/control-ui-social-preview.ts` and run
`node scripts/generate-social-preview.mts` with system ffmpeg/libx264 available.
The generator uses bundled fonts and the existing mascot to author the shipped
MP4; ordinary UI builds do not need ffmpeg. `pnpm ui:build` creates the matching
poster and copies the MP4 from `ui/public`.

### Behind a login proxy

Link crawlers cannot sign in to your proxy. Allow anonymous `GET` and `HEAD`
requests **only** to the Control UI's `/share/*` namespace (for example,
`/openclaw/share/*` for a `/openclaw` base path). Keep the dashboard, WebSocket,
bootstrap, API, and other routes protected. Do not grant crawlers authenticated
access based on their User-Agent.

For Cloudflare Access, use a separate application matching that public path with
a Bypass policy; keep the existing authenticated application for the rest of the
host. See [Cloudflare's application path rules](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/).
This is an operator deployment step; OpenClaw does not change proxy policies.

Set the existing `gateway.publicOrigin` to your external HTTP(S) origin when TLS
terminates at the proxy, so the image and standard URLs use the public HTTPS
address. Without it, previews use the request's Host and direct connection
protocol; forwarded headers are not trusted for public preview URLs.

Verify the preview URL, `/share/card.png`, and `/share/preview-v1.mp4` return
`200` without cookies (the MP4 must use `Content-Type: video/mp4`), then check that opening the dashboard still requires login. If a chat
app shows the login page or no image, check for proxy redirects on both preview
requests. Ordinary dashboard URLs remain protected and do not gain crawler
access from this feature.

## Public session transcripts

A thread has one normal `/chat/<agentId>/<sessionRef>` URL for signed-in people
and anonymous readers. Session creators and Gateway admins can open **Session
sharing → Public access → Enable public access** to publish its existing and
future conversation, including images and tool-call summaries. **Copy public link** copies the normal thread URL,
not a separate viewer address. The chat header shows **Public** while access is enabled.

A signed-out visitor sees the public conversation with a **Log in** button.
Signing in returns to the same thread and applies the person's existing
permissions; it does not grant editing or access to other sessions. A signed-in
person without private access can still read the public version. Private,
missing, and ambiguous anonymous targets show the same unavailable page without
revealing names or candidate sessions. While the protected login handoff checks
access, a private-thread page shows **Loading conversation**, not an unavailable
error. A failed access check offers reload or login instead of claiming access
was denied. Without JavaScript, the generic unavailable page remains readable.

Token/password operators with a saved credential for this Gateway automatically
continue into the Control UI when reopening, reloading, or following a chat link.
The browser uses its session token or paired-device credential; passwords remain
in memory only. This also works on loopback HTTP, which permits public readers. Chat links remain
reloadable during Gateway updates; the temporary recovery marker is removed when
the app starts. In-app session-key, preferred-face, and composer-focus hints also
survive reload. Links to individual messages keep their target when opened in another
tab or reloaded. The pathname still determines the conversation and its access
checks; a hint cannot select another conversation or grant access.
With Tailscale Serve identity authentication enabled, the same-origin handoff
verifies the viewer through Tailscale and checks access to the requested conversation.
No saved browser token or extra **Log in** click is needed.
In trusted-proxy deployments, browsers controlled by the installed Control UI service worker request the
protected session-entry app document directly when reopening a chat deep link,
without first loading the public reader or probing access. Registration is only
a navigation hint: the protected handoff still checks current permissions.
Denied access or a login redirect falls back to the public reader. Browsers
without the worker retain the public document and protected access probe.
The handoff rechecks that conversation's current access after preparing the app
document. Activity in other conversations does not restart navigation. If access
changes during preparation, the handoff stops with a visible error and offers
reload or login; it does not redirect back into another automatic probe.
An agent's main chat, `/chat/<agentId>`, opens the same way for a signed-in
operator before the agent's first message, as it does when the app opens from `/`.
The anonymous private-thread document initially returns `404`, then an admitted
browser opens the app through the session-entry handoff with a `200` response. No extra
**Log in** click is needed. Without a saved credential, **Log in** opens the normal
login gate. On non-secure ingress where public transcripts are unavailable,
token/password deployments serve the app shell directly.

Assigning another owner does not transfer public-sharing authority. If the
controls are unavailable, confirm that the session is saved, is not incognito,
and you are its creator or a Gateway admin. See
[Multi-user mode](/concepts/multi-user#world-readable-session-links).

Public access is separate from teammate visibility and editing permissions.
The public reader does not open a Gateway WebSocket, subscribe to the session
roster, send messages, invoke tools, or open private dashboards. It shows every user and assistant text message, including progress updates, with Markdown formatting and code-copy controls. Adjacent tool calls appear in collapsed steps with tool names and short command, path, or query summaries; tool result text stays private. User, assistant, and tool-result images open at full size through a public media route bound to the same publication and transcript entry. Only size-capped PNG, JPEG, GIF, and WebP images are served after checking their bytes. Other attachments appear as filename chips without download links. Saved inline widgets shown in the conversation render in sandboxed frames with scripts allowed, restricted network access, and no Gateway access. Each frame uses a link scoped to that widget document; the link cannot read the conversation. A widget is served only when its inline widget result is itself publicly visible in the shared conversation. Other `[embed ...]` content, including YouTube videos and external pages, appears as a plain link to its HTTPS or HTTP address; the reader does not load the page, player, or thumbnail. Embeds of other Gateway pages are omitted. Shortcodes inside code stay literal. Pinned dashboard widgets are not part of the public reader. Reasoning, internal metadata, and hidden messages stay omitted. Included text is not secret-masked. Review the conversation for credentials and other sensitive content before publishing; future messages become public too.

The latest public view checks for updates approximately every 15 seconds while
visible and catches up when the tab returns or the connection comes back online.
Updates follow the conversation when you are at its latest message, but preserve
your place and expanded tool steps when you scroll back. The circular down-arrow
button jumps to the end of the displayed conversation without reloading.
**Refresh now** appears when updates are delayed or fail and retries in place. **Older messages** opens earlier pages without
automatic refresh; **Back to latest** returns to the live view. Pages contain approximately 50 visible messages and tool-step groups, newest pages first and chronological within each page. Read and message size limits still apply, with visible omission notices. The initial conversation and social metadata
work without JavaScript.

The reader uses the saved Control UI language preference on the same origin, or
your browser language when no supported preference is saved. Navigation, status,
copy controls, and reader notices are localized, with right-to-left layout for
Arabic and Persian. Conversation titles, messages, code, tool names, and filenames
are never translated. Missing translations fall back to English; without
JavaScript the initial document remains in English. Reader translations are
packaged at build time from the same generated catalog as the Control UI, without
loading the operator app or fetching a translation service.

Public session links include a 1200 × 630 preview card with the session title and
opening public request. When recorded worktree changes are already available,
the card shows a work receipt with change counts and recorded PR/check details.
Cards preserve included text without secret masking and never fetch Git or GitHub
data; missing facts are omitted. Unavailable sessions use the generic OpenClaw card.
Preview images may remain cached by a recipient for five minutes after revocation.

An enabled [published-session card plugin](/plugins/sdk-overview/events-and-hooks#published-session-cards) can provide a video and matching poster. HTTPS public links advertise an X Player Card and Open Graph video when the plugin has a clip ready. The public reader and the embedded player start the clip muted when the browser allows it. Visitors who prefer reduced motion or use data saving can press Play. Image-only clients can use the poster. Unpublishing the session closes the player and its media URLs.

### Public session card appearance

Public session previews show the agent’s name as text on a dark background.
They never use the agent’s private avatar. To customize the background for one
agent, set `agents.entries.<agentId>.publicCard`:

- `backgroundColor` replaces the dark gradient with a solid `#RRGGBB` color.
  The text switches between black and white for contrast.
- `artwork` places a public PNG in the lower right and fits the text beside it.

Both settings are optional. For example, to change only the color:

```json5
{
  agents: {
    entries: {
      research: {
        identity: { name: "Scout" },
        publicCard: { backgroundColor: "#173452" },
      },
    },
  },
}
```

Only use artwork you want to make public. Supply a base64 PNG data URI up to
256 KiB and 2048 pixels per side, not a path or URL. The illustration fits
without cropping. If it cannot be displayed, the text uses the full width.
To create the `artwork` value:

```sh
node -e 'console.log("data:image/png;base64," + require("node:fs").readFileSync("card.png", "base64"))'
```

These settings do not publish a session or change private links, generic
preview links, or the work receipt shown for recorded code changes. Social
platforms can cache an earlier image after you change the card.

Public reads wait for current sharing facts when a session changes during the
request. If the page changes while it is being prepared, the reader can return a
temporary-unavailable response; retrying reads the current publication.

### Revocation and older links

**Disable public access** stops anonymous reads through the normal thread URL.
Re-enabling publication makes that same URL readable again. Manual context clears
(`/new`, `/reset`, and `sessions.reset`) end publication until you enable public
access again. Automatic daily and idle rollovers retain publication. Replacing,
forking, or deleting a session does not transfer its publication to a new
instance. Disabling access cannot recall copies already downloaded by readers.

Previously issued `/share/session` token links remain bound to their original
publication and exact session instance. Disabling and re-enabling public access
does not revive those older token links. Their encrypted tokens remain bound to
the installation identity, independently of the Gateway login password or token.
A full backup preserves that identity and the session databases; moving only an
agent database to another installation invalidates its old token links. The
normal thread URL is not a secret capability: current public-sharing state
determines whether anonymous access is allowed.

### Login-proxy deployment

Deploy the public thread handler before changing the proxy. Permit anonymous
thread-document requests under the Control UI's `/chat/*` namespace and the
existing `/share/*` namespace, including the configured base path. The Gateway
rejects mutation methods on public thread documents. Keep the root application,
WebSocket, bootstrap, APIs, media, dashboards, settings, and the protected
`/__openclaw__/session-entry` login handoff behind authentication. Do not bypass
authentication for the whole host or for the `__openclaw__` namespace.

The public thread route does not trust identity headers on the bypassed path.
Its small browser helper checks the protected session-entry route and enters
the authenticated app only through the existing authentication and session
permission owners. The login return target must be a same-origin chat path;
external URLs and arbitrary application/API paths are rejected.

Set `gateway.publicOrigin` to the external HTTPS origin and make the trusted
proxy overwrite `X-Forwarded-Proto` with the external scheme. Verify public
threads and the share card without cookies, private-thread non-disclosure,
login returning to the same thread, and authentication on all protected routes.
OpenClaw does not change Cloudflare Access or other proxy policies automatically.

### Reader capacity

Public pages share bounded rendered representations and in-flight work.
Committed session and transcript changes invalidate affected pages; every
response, including `304 Not Modified`, still checks live publication authority.
If a change overtakes an in-flight read, the public reader prepares the current
representation before responding, without requiring a browser retry.
Representations are retained only on the server, not in a shared browser/CDN
cache. Eight distinct builds may run at once, two for one publication, with
32 additional builds queued. Overload returns `503` and `Retry-After`.

Request budgets are 120 per minute for one attributed client and 240 per minute
for one publication, including cached responses. These accommodate 20 readers
behind one IP at the default refresh interval without removing abuse limits.
They are admission budgets, not a guarantee of throughput on every host.

## Person activity URLs

Open a person's recent sessions with a readable Activity link:

```text
/activity/ada-12345678abcd
/activity/ada-12345678abcd?time=30d&q=release
```

New links use the person's display-name slug and the first 12 lowercase
hexadecimal characters of their profile UUID, with UUID dashes omitted. The
name is decorative: renamed people and stale names still resolve by the id
prefix. A missing name produces a bare-prefix link.

Prefixes from 8 through 32 hexadecimal characters are accepted. If a prefix
matches several profiles, Activity shows an error instead of choosing a person.
Recorded profile identities in retained sessions still resolve if their profile
row is missing; they also participate in ambiguity checks before session filters.
For restricted readers, lookup uses only caller-visible session associations;
hidden draft and incognito sessions cannot affect resolution or ambiguity.
Search, time windows, and pagination do not narrow that visibility scope.
Use a longer prefix, the full 32-character compact UUID, or the full dashed
UUID to select the exact profile. Names never break a tie.

Existing `/activity?person=<profile-id>` links remain accepted and are replaced
with the person path after resolution, without adding browser history. Search
and time filters remain query parameters. Exact UUID bookmarks retain all 32
hexadecimal characters, and unresolved IDs never redirect to a shorter prefix.
Clearing the person filter returns
to `/activity` while retaining those filters. Normal Gateway authentication
and session visibility rules apply to every form.

## Terminal URLs

The main terminal page keeps the sidebar and application chrome:

```text
/terminal
/terminal/<terminalSessionId>
/terminal?catalog=<catalogId>&host=<hostId>&thread=<threadId>
```

`/terminal` opens the terminal's default restore or picker view.
`/terminal/<terminalSessionId>` attaches the Gateway terminal session returned by
`sessions.catalog.startTerminal` or `terminal.open`; encode the ID as one path
segment. The catalog query resumes the native CLI thread identified by the same
`catalog`, `host`, and `thread` values used by native catalog links. Encode query
values with `URLSearchParams`. An explicit terminal session ID takes precedence
over a catalog query.

Starting a native CLI from New session replaces the draft URL with its terminal
session URL. Catalog **Open in terminal** actions open the catalog query form.
Leaving the terminal page preserves its Gateway PTY for reattachment, subject to
the [terminal session lifecycle](/web/control-ui/panels#operator-terminal).

`/terminal` is the normal-route counterpart of `/focus/terminal`, which removes
the sidebar and application chrome. Both require the terminal capability and
operator access. All terminal paths accept the configured Control UI base path.

## Focus presentation routes

A focus route renders one supported content surface without the normal Control
UI application chrome. Focus presentation is separate from browser fullscreen:
opening a focus route does not invoke the browser Fullscreen API.

Insert `/focus` immediately after the configured Control UI base path. Removing
it returns the corresponding normal route when one exists:

```text
/dashboard/demo/daily-summary-4d5e6f70
/focus/dashboard/demo/daily-summary-4d5e6f70

/openclaw/dashboard/demo/daily-summary-4d5e6f70
/openclaw/focus/dashboard/demo/daily-summary-4d5e6f70
```

Dashboard focus routes use the complete standard `/dashboard` format above:

```text
/focus/dashboard/<agentId>
/focus/dashboard/<agentId>/<sessionRef...>
```

The Control UI removes the focus modifier before passing the dashboard route to
the shared session resolver. Address-bar updates and ambiguity
candidate links preserve `/focus`. Missing, ambiguous, and unavailable sessions
remain visible, and the dashboard is not read until the session key has been resolved.

The other focus targets are:

```text
/focus/terminal

/focus/desktop
/focus/desktop/source/<encodedSource>
/focus/desktop/session/<encodedExactSessionKey>
/focus/desktop/control
/focus/desktop/control/source/<encodedSource>
/focus/desktop/control/session/<encodedExactSessionKey>
```

Encode desktop source and exact-session-key values with `encodeURIComponent` so
each occupies one path segment. Empty source and session values are omitted. If
a native caller supplies both non-empty values, the source form wins. The
optional `control` segment requests initial control; it does not grant control
or authorize the connection.

The focus target and desktop identity or options are path-only. Credentials do
not belong in these URLs. Each target keeps the startup, authentication,
permission, and capability checks of its normal or embedded surface. In
particular, the terminal still requires `gateway.terminal.enabled` and an
`operator.admin` connection.

Stable releases previously emitted `/?view=terminal`. The Control UI accepts
that form only at the application root (or `<basePath>/?view=terminal`) and
immediately replaces it in browser history with `/focus/terminal` under the
same base path, removing the legacy `view` parameter. New links must use
`/focus/terminal`. The query form is not recognized on other application
paths, and the removed desktop and dashboard query forms are not accepted.

`/focus` and unsupported `/focus/*` targets show an error without the ordinary
application shell. They do not open a normal application route.

## Beam share URLs

Beam uploads return a dedicated share path such as:

```text
/beam/fix-the-upload-flow-0123456789ab
```

This route is an adapter into the existing read-only Beam session catalog, not
a separate transcript or storage path. It stays in the browser address bar
while the catalog transcript renders. Normal Gateway authentication still
applies; the URL identifies a Beam row but does not authorize access.

Share links open in chat under the default agent. Sidebar and dashboard navigation
keep the explicit catalog-query URL so the selected agent and view are preserved.

New URLs use the same display-name slug as regular session links, followed by
the first 12 lowercase hexadecimal characters of the 32-character Beam id.
The slug is decorative: bare-id links and stale names still resolve by id, and
the browser replaces the slug with the current title without adding history.
If the title produces no slug, the URL contains only the id prefix.
Twelve characters provide 48 bits; against Beam's 500-row retention
bound, the probability that any pair shares that prefix is about 1 in 2.26
billion. Resolution still never assumes uniqueness: exactly one retained row
must match. A missing prefix shows session recovery links, while an
ambiguous prefix shows the matching rows and asks for a longer id. Any longer
lowercase hexadecimal prefix through the full 32-character id is accepted.
Uppercase, non-hexadecimal, shorter, and longer id suffixes, or extra path segments,
are invalid.

With `gateway.controlUi.basePath: "/openclaw"`, use
`/openclaw/beam/fix-the-upload-flow-0123456789ab`.

## Route table

This table lists every Control UI application route. A dash means the route has
no route-specific URL parameters.

| Page                  | Primary path                                   | Aliases                   | Parameters or dynamic forms                                                                         |
| --------------------- | ---------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------- |
| Chat                  | `/chat`                                        | -                         | Key-backed session forms above; `?draft=<text>`                                                     |
| Dashboard             | `/dashboard`                                   | -                         | Key-backed session forms above; `?draft=<text>`                                                     |
| Beam transcript       | `/beam/<title>-<beam-id>`                      | `/beam/<beam-id>`         | Optional title slug and 12-32 lowercase hexadecimal id characters                                   |
| Dashboards            | `/dashboards`                                  | -                         | -                                                                                                   |
| Legacy assistant link | `/custodian`                                   | -                         | Opens Home, Models for an unconfigured administrator, or Agents for `?intent=new-agent`.            |
| System history        | `/settings/system-history`                     | -                         | Administrator access to setup history and pending setup decisions.                                  |
| New session           | `/new`                                         | -                         | `?agent=<agentId>`, `?catalog=<catalogId>`                                                          |
| Activity              | `/activity`                                    | -                         | `?view=run&run=<run-id>`, `?view=run&execution=<execution-id>`                                      |
| Person activity       | `/activity/<name>-<profile-id>`                | -                         | Optional name slug and 8-32 lowercase hexadecimal id characters                                     |
| Apps                  | `/apps`                                        | -                         | -                                                                                                   |
| Portals               | `/portals`                                     | -                         | -                                                                                                   |
| Agents                | `/settings/agents`                             | -                         | `/settings/agents/<agentId>[/<panel>]`                                                              |
| Templates             | `/templates`                                   | -                         | `/templates/packages/<encoded-package>`; available by default; advanced config opt-out supported    |
| Channels              | `/settings/channels`                           | `/channels`               | Shared settings parameters below                                                                    |
| Connection            | `/settings/connection`                         | -                         | Shared settings parameters below                                                                    |
| Legacy General        | `/settings/general`                            | `/config`                 | Redirects to Appearance → Language                                                                  |
| Profile               | `/settings/profile`                            | `/profile`                | Shared settings parameters below                                                                    |
| Communications        | `/settings/communications`                     | `/communications`         | Shared settings parameters below                                                                    |
| Appearance            | `/settings/appearance`                         | `/appearance`             | Shared settings parameters below                                                                    |
| Notifications         | `/settings/notifications`                      | -                         | Shared settings parameters below                                                                    |
| Security              | `/settings/security`                           | -                         | Shared settings parameters below                                                                    |
| Secrets               | `/settings/secrets`                            | -                         | Shared settings parameters below                                                                    |
| Advanced              | `/settings/advanced`                           | -                         | Shared settings parameters below                                                                    |
| Approvals             | `/settings/approvals`                          | -                         | Shared settings parameters below                                                                    |
| Automation settings   | `/settings/automation`                         | `/automation`             | Shared settings parameters below                                                                    |
| MCP                   | `/settings/mcp`                                | `/mcp`                    | Shared settings parameters below                                                                    |
| Memory                | `/settings/memory`                             | -                         | `/settings/memory/memories\|settings`                                                               |
| Infrastructure        | `/settings/infrastructure`                     | `/infrastructure`         | Shared settings parameters below                                                                    |
| Labs                  | `/settings/labs`                               | -                         | Shared settings parameters below                                                                    |
| About                 | `/settings/about`                              | -                         | Shared settings parameters below                                                                    |
| AI and agents         | `/settings/ai-agents`                          | `/ai-agents`              | Shared settings parameters below                                                                    |
| Model setup           | `/settings/model-setup`                        | `/model-setup`            | Redirects to Model providers                                                                        |
| Model providers       | `/settings/model-providers`                    | `/model-providers`        | `?firstRun=1`; shared settings parameters below                                                     |
| Import memory         | `/memory-import`                               | `/settings/memory-import` | -                                                                                                   |
| Workboard             | `/workboard`                                   | -                         | `/workboard/<boardId>`                                                                              |
| Worktrees             | `/worktrees`                                   | `/settings/worktrees`     | -                                                                                                   |
| Sessions              | `/sessions`                                    | `/settings/sessions`      | `?session=<sessionKey>`, `?status=archived\|all`                                                    |
| Usage                 | `/usage`                                       | -                         | -                                                                                                   |
| Debug                 | `/debug`                                       | -                         | -                                                                                                   |
| Logs                  | `/logs`                                        | -                         | -                                                                                                   |
| Skill Workshop        | `/skills/workshop`                             | -                         | -                                                                                                   |
| Skills                | `/skills`                                      | -                         | -                                                                                                   |
| Plugins               | `/plugins`                                     | -                         | -                                                                                                   |
| Plugin settings       | `/settings/plugins`                            | -                         | `?tab=advanced`, `/settings/plugins/<pluginId>`                                                     |
| Automations           | `/automations`                                 | `/cron`                   | `?job=<jobId>`, `?job=<jobId>&run=<runId>`                                                          |
| Devices               | `/settings/devices`                            | `/nodes`                  | Shared settings parameters below                                                                    |
| Remote access         | `/access`                                      | -                         | `?member=<accountId>`, `?member=<accountId>&device=<peerKey>`, `?request=<member\|node>:<inviteId>` |
| Plugin tab host       | `/<slug>` when advertised; `/plugin` otherwise | -                         | Generic host: `?plugin=<pluginId>&id=<tabId>`; tab parameters: `?p.<key>=<value>`                   |

Once plugin tabs are known, a generic `/plugin?plugin=<pluginId>&id=<tabId>` link
for a tab with an available slug is replaced once in browser history with
`/<slug>`, preserving `p.*` parameters and the fragment. Tabs without an available
slug keep the generic URL. Both forms mount the same plugin page inside the
Control UI shell; slugs do not create plugin HTTP routes.
Opening or reloading a slug keeps that destination while the Gateway connects,
even when the browser remembers a chat session. Unknown slugs fall back to chat
after the Gateway supplies its plugin tabs.

Automation links open the exact job independently of the current list filters or
loaded page. Adding `run` opens its run history and highlights the matching loaded
run. A missing job shows the Gateway's lookup error.

Settings routes that use schema-backed deep links accept `?section=<section>`,
`?advanced=1`, and `#<setting-id>`. These values select content within the page;
they do not change the route identity.

A setting ID is the setting's config path, such as
`/settings/infrastructure#gateway.publicOrigin`. The link opens the section and
advanced group that hold the setting, centers the row, moves keyboard focus to
it, and briefly highlights it in your accent color. The highlight clears on its
own, or sooner if you click, tap, or press a key. With reduced motion, the page
jumps to the setting and the highlight stays still until it clears. Opening the
link does not change any setting or saved preference. If the config does not
define the setting's parent yet, the link lands on the nearest enclosing setting.

Quote an MCP server name that contains a literal dot with the bracket syntax used for config paths.
For example, `/settings/mcp#mcp.servers.docs.command` opens the Command row for
the server named `docs`. The Command row for a server named `docs.command` is at
`/settings/mcp#mcp.servers["docs.command"].command`.

`/settings/cloud-workers#cloudWorkersPage.profile.ttl` opens **Max lifetime** in
the current profile draft. If you can edit profiles and have no draft open, the
link opens an unsaved **Add profile** form.

Models and Agents rows take the same form:
`/settings/model-providers#agents.defaults.model.fallbacks` opens the default
fallback model, and `/settings/agents/<agent-id>#agent.model.fallbacks` opens one
agent's fallbacks.

Settings that plugins draw use the IDs their manifests declare.
`/settings/channels?channel=<channel-id>` opens that channel's detail, so
`/settings/channels?channel=whatsapp#plugin.whatsapp.linkedPhone` opens WhatsApp and
marks the linked phone.

Links to Settings sections that moved to another page replace the old URL with
the current destination while keeping the setting anchor. Back returns to the
page before the link, and Forward returns to the current destination.

First-run setup opens `/settings/model-providers?firstRun=1`: the Models page with detected ready-to-use models and activation recovery above **Connect a provider**, and **Find local models** for local model servers. Model setup links with `?firstRun=1` or `?firstRun=explicit` redirect there and keep the marker. Without either marker, `/settings/model-setup` and `/model-setup` redirect to `/settings/model-providers?connect=1`, which opens the connection dialog on Models. The Models page otherwise stays in place while connecting a provider or reviewing Gateway discovery.

After provider sign-in, Models refreshes credentials and the shared model catalog
without reloading its existing rows, usage, or cost requests. If credentials were
saved but status could not refresh, the page keeps its rows and offers **Retry**.

The retired General route and its `/config` alias are replaced once with
`/settings/appearance?section=__appearance__#settings-language`. The historical
`#settings-general-model` target instead lands on the Models behavior section.

Memory tabs use the paths in the table instead of `?tab=`. Older Memory links
with `?tab=memories|settings`, `?tab=search`, or
`?section=memory` are replaced once with the corresponding path while keeping
any setting anchor and other query parameters. Memory settings search adds
`?advanced=1` when a matching field is advanced, opening the advanced group without changing
the browser's saved advanced-settings preference. The same reveal survives a
reload or an older Memory link that includes `advanced=1`.

Plugin catalog tabs also use paths instead of `?tab=`. Older links with
`?tab=discover|installed` are replaced once with the corresponding path while
keeping other query parameters and the fragment.

Agent selection and its `overview|files|tools|skills|channels|cron|memory`
panels use paths. Older links with `?agent=<agentId>` are replaced once with
the agent path while keeping other query parameters and the fragment.

<a id="special-documents-and-startup-modes" />

## Other special documents and startup modes

These Gateway-served documents sit outside the application route table:

- `/?onboarding=1` opens the first-run onboarding presentation.
- `/approve/<approvalId>` opens a standalone approval document. With a base
  path, use `<basePath>/approve/<approvalId>`. The id identifies an approval but
  never authorizes it; normal Gateway authentication still applies. An approval
  notification uses a scope-relative approval path and may add
  `#gatewayUrl=<encoded-ws-url>` when the owning Gateway has
  `gateway.publicOrigin`. The Control UI strips that fragment before
  authentication and applies the normal remote-Gateway handoff below.

Registered exact and prefix plugin HTTP routes can own `/focus` and
`/focus/*`. After plugin authentication and dispatch decline a request, the
Gateway uses those paths as the Control UI focus fallback: unclaimed `GET` and
`HEAD` requests serve the Control UI document, while other methods return
`404`. Every unclaimed method returns `404` when Control UI serving is
disabled. Lookalikes such as `/focused` are not part of the focus fallback.

The approval namespace is reserved ahead of plugin HTTP routes for all HTTP
methods. When Control UI serving is disabled, it returns `404` instead of
falling through to a plugin route.

## Remote Gateway handoff

The Vite development UI can connect to a different Gateway:

```text
http://localhost:5173/?gatewayUrl=ws%3A%2F%2F<gateway-host>%3A18789
http://localhost:5173/?gatewayUrl=wss%3A%2F%2F<gateway-host>%3A18789#token=<gateway-token>
```

URL-encode a full `ws://` or `wss://` value. `gatewayUrl` is accepted only in a
top-level window, stored after load, and removed from the address bar. Prefer
`#token=` because fragments do not enter HTTP request logs or Referer headers.
The legacy `?token=` handoff remains a bootstrap-only credential fallback and
is stripped immediately. Passwords stay in memory only.

When `gatewayUrl` selects another Gateway, the UI does not fall back to local
configuration or environment credentials. Provide the remote Gateway's token
or password explicitly, and use `wss://` behind TLS.

## Related

- [Control UI](/web/control-ui)
- [Beam plugin](/plugins/beam)
- [Dashboard](/web/dashboard)
- [Session dashboards](/web/dashboards)
