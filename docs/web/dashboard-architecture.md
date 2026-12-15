---
summary: "Session dashboard architecture: widget hosting, capabilities, board storage, and protocol"
read_when:
  - Maintaining or reviewing session dashboards and their security boundaries
  - Changing widget hosting, the widget bridge, or board storage
title: "Dashboard Architecture"
doc-schema-version: 1
---

Session dashboards are persistent widget boards attached to a session. This
reference covers their ownership, sandbox and capability boundaries, storage,
and Gateway protocol. For the operator workflow, see
[Session Dashboards](/web/dashboards). For the widget authoring API, see
[Show widget](/tools/show-widget).

## Vision

A dashboard turns the session into a workbench: the agent renders interactive
widgets, the user pins them onto a persistent board, and the board can occupy
either the main area or a side panel alongside chat. Focusing the main view gives
it the full task area. The board and conversation remain part of the same session.

Principles:

- **A board belongs to a session. It is not a new workspace.** A session with no
  pinned widgets is plain chat. Pin one widget and the board exists in that
  session's Dashboard view. Boards inherit the session's identity, agent
  ownership, naming, pinning, and lifecycle. There is no `dashboard_create`, no
  board registry, and no separate ACL model.
- **Agent parity.** Everything the user can do on a board, the agent can do
  with tools: add/update/remove widgets, arrange them, manage tabs, switch the
  visible tab, and request split or expanded presentation.
- **Native shell.** The board uses Solid components in the Control UI shell
  (the same design system as the rest of the app). Data reports render directly.
  Custom executable widgets use sandboxed iframes; Browser dashboards reuse the
  Browser panel and its navigation controls.
- **Small agent surface.** Widgets are addressed by stable name and updated in
  place. Layout is a fluid auto-compacting grid. The agent speaks sizes and
  anchors, never pixels or coordinates.
- **Capabilities over trust.** Widget code is arbitrary agent-authored HTML/JS
  in a hard sandbox. Reach (gateway data, actions, network) exists only through
  a declared, operator-granted capability manifest.

## Concepts

| Concept             | Definition                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session (thread)    | Existing gateway session, keyed by stable `sessionKey`. Owned by an agent.                                                                                                                                                                                                              |
| Board               | The widget board of one session. Exists iff the session has widgets/tabs. Survives `/new`/`/reset` (attached to `sessionKey`, not the transcript).                                                                                                                                      |
| Tab                 | A presentation page of a board: which widgets and their arrangement. Boards start with one implicit tab.                                                                                                                                                                                |
| Widget              | Named content cell owned by the session: a native report, HTML/JS, MCP App, or plugin widget. Addressed as `sessionKey` + `name`.                                                                                                                                                       |
| Capability manifest | Per-widget declaration of reach: `netOrigins` (allowed origins), `tools` (read bindings, actions, and prompt sends), and `queries` (complete approved live queries).                                                                                                                    |
| Pin (widget)        | Moving a transcript widget onto the session's board (user affordance or agent tool arg). Unpin removes it from the board.                                                                                                                                                               |
| Pin (session)       | Root sessions and ordinary Home-linked dashboard sessions can be pinned; spawned, subagent, and nested-child sessions reject pin requests. Subagent runs appear in session transcripts, outside sidebar navigation. Opening a pinned session restores that browser's saved task layout. |

## UX flows

The dashboard gallery requests `sessions.list` with `rowMode: "dashboard"`.
Rows retain card display, navigation, and membership facts; model, usage,
permission, and participant details remain available through `sessions.describe`.
The gallery uses the shared session-event reconciler and paced fallback refresh.
Omitted fields never clear richer session facts already held by another view.
Other session lists retain their existing compact or full projections.

Each dashboard's **Session** label and the **Session attribution** filter and
grouping use the same rule: the session creator (`createdActor`), then the session
owner (`owner.actor`) when no creator is recorded. If neither is available, the
gallery uses the session's agent ID, falling back to the selected or default
agent. It displays the actor's label when available. For an agent without a
label, it looks up the agent's configured name or identity name (for example,
`Molty` for `main`). If no name is available, it displays the ID. It shows
**You** for the connected user. This describes the session's attribution:
agent-created widgets can appear in a session attributed to a human.

- **Graduation:** agent calls `show_widget` from an inline-capable chat → widget
  renders in the transcript → hover shows **Pin to dashboard** → widget appears
  on the session's board. The agent can pass `pin: true` to do the same. A
  channel presenter can instead make the same core document visible on the
  current transport.
- **Board view:** **Dashboard** in the side panel opens the current task's board,
  including its empty state, without editing the chat draft. The first pinned
  widget opens a resizable dashboard beside chat unless a task layout is already
  saved. The task toolbar's **Swap** button exchanges the main view and
  active side-panel content, including Chat, Dashboard, Browser, Terminal,
  Files, and Review. Its tooltip names the two views. The same toolbar's
  **Layout** menu positions the side panel left, right, or below. **Focus** in
  the same toolbar gives the main view the full task area. **Restore split**
  restores the side panel.
  Later board updates preserve the user's current layout. Closing the Dashboard
  tab removes only its view. Closing the whole side panel hides it without
  changing the main view.
- **Layout ownership:** the browser stores the arrangement per session, including
  the main view, active side tab, dock position, dimensions, and focus state.
  Ordinary revisits and gallery opens use personal presentation overrides before
  the shared session default. Explicit links with `?dashboard=expanded` make
  Dashboard main and focus it for that visit without creating a personal override. Placement changes reuse the mounted content
  so widget frames, browser views, terminals, and chat drafts survive a swap.
  The task toolbar and side-panel tab header align above their respective panes
  in left/right layouts. Stacked layouts keep each header above its own pane.
- **Navigation retention:** one connected session-page owner retains up to three
  recent sessions per pane across task navigation and visits to other routes.
  Hidden pages relinquish foreground activity, viewer presence, focus, and commands.
  Chat and dashboard route loaders share the same Gateway/authentication scope as
  the mounted views. Connection-owner changes retire both, while ordinary reconnects
  preserve them. Cached successful routes render during background refresh.
- **Drag:** user drags widgets. Grid auto-compacts (widgets float up, neighbors
  reflow). Resize by handle snaps to size steps. No pixel placement — for
  anyone.
- **Reset warning:** `/new` / `/reset` on a board-bearing session asks for
  confirmation in the web UI ("context resets, the dashboard stays") and keeps
  the board.
- **Sidebar:** opening a pinned session restores its saved task arrangement.
  The Home session's board is the default "agent dashboard".
- **Interactions** (three tiers, see below): silent state events, visible
  prompt sends, and automation triggers.

## Interaction tiers

1. **State events (default).** Widget UI interactions the model should know
   about but not respond to. `bridge.emitState({...})` appends a structured
   session notice (same mechanism as group-activity notices). No agent turn is
   started. The model sees accumulated notices on its next run.
2. **Prompts (explicit talk).** `bridge.sendPrompt(text)` — requires user
   activation, and sends a visible user message into the owning session.
   Rate-limited. Each send is user-confirmed unless the widget holds
   the `prompt` capability grant.
3. **Automation.** `bridge.runAction(name, args)` — fires a manifest-declared
   action. Initial verb set: `cron.trigger` (run an existing cron job now) and
   `binding.refresh`. Cron jobs already run in visible, isolated run-sessions
   and can use a cheaper model: that is the "small model powers the widget"
   path. No hidden sessions anywhere.

## Widget model and hosting

HTML/JS widget content is authored by the agent (typically via `show_widget`), wrapped
in the standard document shell (CSP meta, size reporter, bridge bootstrap), and
rendered in an opaque-origin content iframe. In the Control UI's default
`scripts` embed mode, both inline and board widgets use the dedicated-origin
sandbox proxy described below.

- **Inline (transcript) widgets** use managed Canvas document artifacts under
  `<stateDir>/canvas/documents`, read through the authenticated
  `canvas.document.view` RPC and pruned per scope.
  These artifacts are separate from SQLite board storage and need no capability
  approval (they are capless by construction — prompt sends require a user gesture).
  Opening an inline preview creates no board state and never inherits the
  pinned copy's grants.
- **Board widgets** are session state: bytes live in the owning agent's SQLite
  DB (`board_widgets`), served by a core gateway route
  (`/__openclaw__/board/<agentId>/<sessionKey>/<name>/`) that reads the DB.
  Pinning a transcript widget copies the bytes. Caps: 10 MiB of UTF-8 HTML per
  document including the wrapper, 8 KiB per native widget's JSON props, and
  48 widgets per board.
- **Update in place:** re-emitting a widget with the same `name` and content
  owner replaces its content, bumps `revision`, and broadcasts `board.changed`.
  Live views update that cell. Document widgets reload that iframe only.
  Naming the widget's current tab does not change its position. A different
  tab or an explicit `after` anchor requests a layout move.
  Changing the content owner requires removing the widget before creating its replacement.
- **Byte freezing:** HTML grants bind to the SHA-256
  digest of the approved content. Preserving a grant requires the same content
  scope, a matching approved digest, and a declaration that does not widen.
  Changed bytes require a new decision under the session's approval policy,
  even when the declaration stays the same or shrinks.

### Widgets host content; MCP apps are one content kind

The **widget is the OpenClaw primitive**: the named, pinned, sized,
session-owned board cell with a grant record. What renders inside it is a
content kind:

- `session:report` — core-owned native data report, authored through `dashboard`
  or the structured `report` field of `show_widget`. Board storage holds its bounded JSON props.
- `html` — agent-authored via `show_widget`, bytes in board storage.
- `mcp-app` — a third-party MCP app view (`ui://` resource from a configured
  server) hosted inside the widget cell.

MCP apps do not define the widget model. Widgets gained the ability to host
them. Identity, placement, pinning, grants, and the author-facing API stay
OpenClaw's — so `show_widget` code stays as short as it is today and never
needs to know the MCP Apps spec exists.

Shared hosting infrastructure:

- **One sandbox host.** `html` widgets render through the same hardened
  pipeline MCP apps shipped with (double-iframe on the dedicated sandbox
  origin, with malformed per-widget CSP declarations rejected) instead of a second
  custom iframe host. The proxy receives HTML by value, so local content is
  the natural case.
- **Authenticated loading.** The trusted Control UI reads inline Canvas HTML
  over its existing Gateway connection and board HTML over its ticketed HTTP
  route, then passes the bytes to the proxy. The content iframe never navigates
  to the authenticated document route. This avoids a separate iframe login
  redirect to a page that refuses embedding.
- **One authorization model for executable content.** A widget's reach is a
  granted allowlist. For `html` widgets, the allowlist holds host tools. For
  `mcp-app` widgets, it holds the server's app-visible tools and same-server
  resources (via the existing live App-interaction authority, made durable per
  widget instead of per-minting-run).
- **Host tools for `html` widgets** (exposed over the widget bridge, checked
  against the grant):
  - `openclaw.prompt.send` — tier 2, routed through the visible composer,
    user-confirmed unless granted
  - `openclaw.state.emit` — tier 1 session notices (coalesced, size-capped)
  - `openclaw.data.read` — parameterized read-only bindings (existing
    allowlisted read RPC set), resolved gateway-side
  - `openclaw.action.run` — tier 3 plugin-owned automation
  - `openclaw.cron.trigger` — tier 3 automation
- **`net` = CSP.** Network reach uses the already-shipped per-widget CSP
  declaration (`connect-src` origins) — the self-updating weather widget
  fetches its API directly from the sandbox, no gateway involvement.
- **Static assets.** The shared widget CDN allowlist permits public scripts,
  stylesheets, and fonts in the document, proxy, and direct-response policies.
  This is independent of `connect-src` and host-tool grants. Third-party code
  runs with the widget's content and granted capabilities; asset URLs must not
  contain private data. See [Libraries and fonts](/tools/show-widget#libraries-and-fonts).
- **Grants.** HTML widgets declaring nothing render immediately
  (sandboxed, `default-src 'none'`, prompt sends individually confirmed).
  Declared capabilities and interactive MCP Apps follow an explicit
  [session permission mode](/gateway/permission-modes). **Full access** grants.
  **Auto-review** uses an AI reviewer and rejects anything it does not allow.
  **Ask me** shows **Allow**/**Reject**. **Read only** rejects. Without an
  explicit session mode, the equivalent configured exec approval policy applies.
  Grants are per widget name and content scope. HTML updates preserve a grant
  only while the approved digest matches and the
  declaration does not widen. Wrapper-authored board widgets forward user-clicked
  `http`/`https` new-tab links to the Control UI host. This ordinary navigation
  needs no grant and never grants iframe popup permissions.
- **Authoring shim.** The document wrapper injects `window.openclaw.prompt`,
  `window.openclaw.state`, `window.openclaw.data`, `window.openclaw.action`,
  `window.openclaw.cron`, and the host-provided
  `window.openclaw.host.controlUiBaseUrl` as the stable author API. Dashboard
  calls and trusted new-tab link clicks share one view-ticket-bound request
  channel. The host opens links with `noopener,noreferrer`. Size reporting and
  theme tokens remain separate host notifications.

The outer proxy runs on a different origin from both the Control UI and the
Gateway. Its iframe allows `allow-same-origin` so the host can authenticate
proxy messages against that dedicated origin. The proxy puts widget bytes in
an inner `srcdoc` iframe with `allow-scripts allow-forms`, without
`allow-same-origin`. Widget code therefore has neither application-origin
access nor the proxy's origin. Inline views adopt only the wrapper's private
prompt channel. Dashboard views initialize their separate ticket-bound bridge.

The public proxy shell uses a URL fingerprint of its HTML and security headers.
Browsers can cache that exact version for repeated widget mounts; changing the
shell or its policy changes the URL. Unversioned or mismatched requests remain
uncached. This cache contains no widget documents, credentials, or view tickets.
The Gateway reuses up to 64 public shell URLs by their complete normalized policy,
avoiding repeated shell rendering and hashing when boards share that policy.
Current widget grants still determine the policy on every read; policy changes
select a different URL, and Gateway process replacement retires the URL cache.

The shared loader fetches board HTML while the sandbox proxy starts, then
delivers it only after that exact proxy reports ready. Dashboard widgets keep a
themed loading placeholder until the proxy confirms that the current inner
document has loaded. This rendering signal is separate from HTML delivery and
bridge initialization, so an empty widget can finish loading without reporting
a positive content height. Focused dashboard routes reuse an already resolved
session key and agent owner to avoid a second session lookup.

Mounted widgets retain their loaded document across presentation changes and
ticket renewal. Inline views share concurrent reads of the same document only
within one client and connection generation. Each view still owns its own sandbox
and prompt channel.
Managed `[embed ref="..."]` previews use that authenticated path whenever their
effective sandbox policy permits scripts, including the default with no explicit
sandbox field. Explicit strict previews remain script-free.
There is no completed-document cache: Canvas permits replacing named document
IDs, so a remount reads the current source again. A transient disconnect keeps
an already-mounted inline iframe and its local interaction state, but retires
pending results and server-action authority from the previous connection.
Reconnect revalidates the document: unchanged bytes preserve the frame, while
changed content or identity replaces it. This is in-memory presentation retention,
not a durable document cache or permission to replay widget actions.

### Website widgets

`session:website` uses the existing native widget descriptor with validated
`props: { url }`. The board store owns persistence, revision, same-name updates,
and deletion; no schema, protocol method, or configuration change is needed.
Older renderers show the ordinary unavailable-widget state for this unknown kind.

The Control UI renders an HTTPS website in its own sandboxed frame, with scripts,
same-origin website storage, forms, and popups enabled. It rejects URLs containing
userinfo and refuses the Control UI and connected Gateway hostnames across ports,
since browser cookies share a hostname boundary. OpenClaw injects no Gateway token,
capability ticket, message bridge, or parent-navigation
permission. Its own HTTP headers and browser cookie rules still apply. The Gateway
never fetches or relays its content. Passive gallery previews never mount the frame.

Website widgets do not use the HTML document sandbox or its capability grants.
That owner continues to block descendant frames. A full-width website can fill
the existing expanded dashboard; shared grids retain their ordinary sizing.
See [Show a website fullscreen](/web/dashboards#show-a-website-fullscreen).

### Browser dashboards

The Browser plugin advertises `browser:dashboard` to operators with Browser
access. Its saved props contain an HTTP(S) URL and optional local managed
profile. The native renderer reuses the Browser panel's streamed viewport and
input path, fixed to the dashboard's exact browser target. Ordinary Browser
preview results do not replace this dashboard presentation.

The board owns the definition and insertion identity. Native plugin widgets
store an internally generated `pluginInstanceId` in existing manifest metadata
and expose it as the optional `instanceId` field. Same-owner updates preserve
it; remove/recreate rotates it. Older native rows receive an identity on their
next put, with no read-time backfill. Document widgets retain their existing
per-put view and grant generations; those are a different lifetime.

Browser owns the tab association and stopped state in its existing
`browser.session-tabs` SQLite namespace, including the browser/profile
fingerprints used for safe cleanup. Concurrent views and agent calls share
materialization for one board instance. Stop before the first open persists a
typed intent in the same store without a browser target or fingerprints; it
survives reload and is retired after successful Resume or definition removal.
Calls resolve the current definition
and revalidate the association through the existing browser route/profile
admission before acting. A saved target ID alone is not authority.

The existing `browser.request` transport carries the dashboard identity for
Control UI requests. The model-facing `browser` tool accepts the widget name
as `dashboard`; `dashboard` remains the board authoring/layout tool. Stop and
Resume update Browser's lifetime state without rewriting board props or
overwriting a concurrent definition edit. UI unmount releases only the stream.
Browser publishes lifetime invalidations through its existing plugin event
service, so agent Stop/Resume updates the visible dashboard. Board-change and
session-deletion notifications request reconciliation; the existing cleanup
cycle also reconciles removed/replaced definitions when ordinary idle cleanup
is disabled. Conversation reset preserves the board and its valid tab association.

### Native data reports

`session:report` is an advertised core widget kind. Its validated `props` contain
text, metrics, tables, bar or line charts, and HTTP(S) links. The Control UI
renders these blocks directly from the board snapshot, without a document fetch,
iframe, capability ticket, or widget bridge. This pure renderer can also appear
in passive dashboard gallery previews. That exception does not enable arbitrary
native plugin widgets in previews.

Both authoring paths use the same validator in `src/boards/board-report.ts`:

- `dashboard`: `action: "widget_put"`, `pluginKind: "session:report"`, `props: report`.
- `show_widget`: `report: { blocks: [...] }`, `pin: true`. Omit `kind` and `widget_code`.

The report uses the existing generic `plugin` descriptor and JSON props storage.
There is no new storage schema or protocol method. Its complete JSON is capped
at 8KB and 24 blocks. Reports accept no capabilities, executable actions, HTML,
CSS, media, network reads, or RPCs. `show_widget` report mode is dashboard-only,
with no inline, device-panel, or channel presentation. Its structured `report`
field cannot be mixed with `kind`, `widget_code`, `capabilities`, or device
presentation. The existing source-kind enum and plugin registrations are unchanged.

Same-name report updates retain the `session:report` content owner. Converting an
HTML widget requires an explicit remove followed by creation, with no automatic
migration. Prefer reports for pinned data summaries. Keep HTML for arbitrary
interactive or inline content. See the [report schema and example](/tools/show-widget#native-dashboard-reports).

### Plugin capability declarations

Enabled plugins can extend the widget host through `dashboard.dataBindings`
and `dashboard.actionVerbs` in `openclaw.plugin.json`. Plugin-local ids become
grant names prefixed by the plugin id, such as `workboard.cards.list` and
`workboard.dispatch`. `%` and `.` in the plugin-id segment are escaped so a
different plugin/local-id split cannot inherit the same persisted grant. During
plugin registration, OpenClaw verifies that every binding targets an RPC
registered by the same plugin with `operator.read` and every action targets one
with `operator.write`. Invalid declarations fail the plugin load. The validated
registry is rebuilt only with plugin lifecycle changes, while widget grants
remain per-widget and byte-and-revision-bound.

`show_widget` uses this validated active registry for bounded author discovery,
including complete descriptions and action parameter schemas where available.
It never loads plugins merely to describe their dashboard capabilities.

### Authenticated GitHub reads

Core's existing GitHub identity and HTTP owners serve `github.actions.runs`
through `board.data.read`. The closed parameter contract constructs only the
repository or workflow run-list operation at `api.github.com`. Both credential
selection and transport stay bound to `github.com`, even when project discovery
uses a configured Enterprise host. Enterprise credentials are never used for
this public-host capability. Flexible reads require general Gateway read access
and the exact normalized `github.actions.runs:<owner>/<repo>` tool grant.
Network-origin grants never supply GitHub identity authority. Approval discloses
that Actions metadata, including private repository data accessible to the
agent, is shared with the widget/session audience.

For saved summaries, an authorized agent selects results and publishes a
`session:report`. Readers consume that saved session data without live query
authority. Existing HTML widgets are not converted automatically.

Live sharing uses named queries stored in the widget's `declared.queries`.
Each definition fixes the `github.actions.runs` binding, repository, workflow,
branch, status/date filters, result limit, pull-request handling, and response
field allowlist. Selectors use explicit `null` values for an intentionally
unfiltered query. Approval displays the complete definition and discloses that
the agent's credentials supply private and future matching results to the
session audience. Any definition change requires renewed approval under the
existing policy, including changes with identical HTML or narrower filters.

Authenticated session readers call `openclaw.data.query(name)`, which sends only
`{ ticket, queryName }` to `board.data.read`. The Gateway resolves the current
approved definition; extra fields and parameter overrides are rejected.
Session readers cannot use the flexible `{ ticket, bindingId, params }` form.
Existing repository-only grants do not authorize named queries. The router
derives the session from the verified view ticket and retains the caller's
current session visibility through delivery, including cached results. Current
widget bytes, revision, view generation, query grant, and revocation checks
remain required. Session visibility alone does not approve sharing private
Actions metadata. Other data bindings, actions, and anonymous transcript embeds
do not gain host API access.

Author guidance is conditional on a usable connected agent identity, not a
tool-construction-time check. `board.widget.put` verifies and revalidates that
identity before saving HTML (including materialized Canvas documents) declaring
this host capability or a named query. The same preparation owner
serves pinning and reads, including source-config preview-credential scrubbing
and OAuth refresh. Caller cancellation and session mutation authorization are
rechecked before persistence. Failure leaves existing content and grants intact.
MCP App tool names use their own contract and do not trigger this preflight.

The board capability owner carries the resolved agent/session privately and
rechecks the live Gateway, ticket generation, widget revision and grant across
awaits for both data and action paths. GitHub selects the agent override, System,
or native identity using the existing credential owner and OAuth refresh
service. Read authority additionally revalidates selection and credential
rotation before fetch and before returning data. Native `gh auth token` reads
can reuse a successful lookup for up to 60 seconds, so host login, logout, and
account switching can take that long to appear. Environment tokens, managed
credentials, and caller authority remain live checks. This does not change the
personal publication broker or its admitted credential-snapshot semantics.

Authenticated reads never use preview authentication or anonymous retry.
Redirects are refused. Only this Actions read permits an upstream body up to
1 MiB. Other GitHub JSON callers retain their 256 KiB default. The owner validates
and projects at most 30 runs into a small response, without raw repository
objects or secrets. A Gateway-local cache holds at most 32 successful results.
For 30 seconds, reads reuse the result. Expired results return with `stale: true`
while a single background refresh runs under the Gateway's execution owner.
The first read still awaits GitHub. At most 32 concurrent callers can prepare
or await reads, and at most 32 transports can remain in flight.
The shared transport caches only validated projections under its captured
credential scope and request filters, across sessions using that identity.
This internal cache write is not delivery to a widget.
Every caller, including the initiator, followers, and cache hits, revalidates its
own live authority before delivery, and named queries project only their
approved response fields. Removing one caller does not invalidate
another authorized caller's result. Failed refreshes log sanitized guidance and
evict the old result; the next read retries through the normal error boundary.
Failed transport reads are not cached as success. See the
[authoring contract and example](/tools/show-widget#read-github-actions-runs).

### Modeled residual: WebRTC data channels

The sandbox CSP emits the proposed `webrtc 'block'` directive, but
[Chromium's current CSP directive set](https://chromium.googlesource.com/chromium/src/+/main/services/network/public/mojom/content_security_policy.mojom#95)
does not implement it. Scriptable widgets can therefore use WebRTC data
channels for egress without CSP enforcement of that directive. This residual
also applies to inline chat widgets and the MCP Apps host.

**Accepted tradeoff:** OpenClaw does not gate scriptable widgets on this
residual. Widget content gains access to sensitive OpenClaw data only through
policy-granted, byte-frozen data bindings, and the sandbox Permissions Policy
blocks camera and microphone access.

Inline and board widgets enable a DOM API guard before widget code runs. It removes
same-realm WebRTC constructors and blocks common ways to create descendant
browsing contexts with fresh constructors. This reduces exposure but remains
best-effort defense-in-depth, not an isolation or authorization boundary. It
does not eliminate the accepted residual. The guard is implemented in
`src/agents/sandbox-host.ts` and enabled by the Canvas and board view owners.

### Transcript display: one widget card

Inline HTML and MCP App previews share a widget-card renderer that dispatches
on content kind. Eligible previews expose the same **Pin to dashboard**
affordance. Generated widget names let the card recognize an existing pin and
avoid offering a duplicate. The renderer and pin paths live in
`ui/src/pages/chat/components/widget-card-view.tsx`.

Widgets compose through grid adjacency: an agent-authored widget and an MCP App
can occupy neighboring cells on one tab. Each keeps its own sandbox and bridge
identity. An MCP App must not render inside an agent-authored iframe, where
nesting would compromise bridge identity and allow overlays over granted app UI.

### Server-sourced widgets (pinned MCP apps)

With the unified host, pinning a third-party MCP app is just a widget whose
content is fetched from the server instead of stored: `board_widgets` keeps the
descriptor (`serverName`, `toolName`, `uiResourceUri`, originating
`toolCallId` + `sessionKey`) instead of HTML bytes, and the board re-mints the
view lease past the chat-turn 10-minute TTL (re-fetching the `ui://` resource
on staleness). Chat inline MCP app views have the same **Pin to dashboard**
affordance as agent widgets. Re-opened views are read-only today by design.
Pinned apps that should stay interactive get a durable grant over the server's
app-visible tools (explicit allowlist shown to the operator on pin), decoupled
from the minting run. Ungranted pins can render their fetched App HTML but
cannot call tools or access the same-server resource bridge. Pins belong to the
originating session's board. Cross-session pinning is not supported.

### WorkBoard integration

The WorkBoard integration program keeps cards and boards plugin-owned. It stitches dispatched cards back to their session boards through the existing `sessionKey` and `runId`. It exposes WorkBoard feeds and dispatch through plugin-declared bindings and actions. It composes those results with the existing `html` and `mcp-app` widget kinds instead of introducing a WorkBoard-specific widget type.

## Layout: fluid grid

12 columns, fixed row height, **auto-compacting** (gravity-up, push-aside on
drag — gridstack semantics, implemented natively). Grid math stays pure and
DOM-free. Widget layout state per tab: `{ name, w (1-12), h (rows) }` plus
order. Agent vocabulary:

- `size`: `sm` (3×3) · `md` (6×4) · `lg` (8×6) · `xl` (12×8) · `full`
  (single-widget tab)
- `after: <widgetName>` optional ordering anchor. Omitted = append
- User drags/resizes freely. The same order+size model round-trips.
- With a widget focused, use **Alt + Arrow** to move it one place, or an arrow
  alone to focus its neighbor. Keyboard moves and menu size changes appear while
  they save. Auto height uses the widget’s reported content height when available.
  If the save fails, the board shows the last confirmed layout.

## Data model (per-agent DB)

Board state lives in `agents/<agentId>/agent/openclaw-agent.sqlite`:

- `board_tabs` stores tab identity, ordering, chat dock, and board revision.
- `board_widgets` stores widget identity, placement, content or descriptors,
  capability declarations, approved digests, and grant state.

The source table definitions, constraints, and indexes are in
`src/state/openclaw-agent-schema.sql`. The board schema setup and repair path is
`src/state/openclaw-agent-board-schema.ts`. Runtime reads and writes are owned by
`src/boards/sqlite-board-store.ts`. See [Database schemas](/reference/database-schemas)
for schema versions, migration and downgrade rules, and the review checkpoint for
material storage changes. Do not use a copied SQL sketch as the schema contract.

Ordinary disk snapshots and widget-document reads use the existing session
history read worker. Mutations borrow the shared per-agent SQLite writer
connection, where the Boards backend checks current caller authority at
transaction entry and commit. Committed changes
invalidate the host's exact session projection before the mutation returns;
cleanup failures do not turn a completed write into a retryable failure.
Existing-session write preflight, source-handle acquisition,
schema/bootstrap/migration, and board-presence projection retain their existing
owners. Reads capture their physical store before waiting. For an admitted database,
`board.get` serves a committed metadata snapshot without joining the per-agent write queue. A concurrent
write may supersede that snapshot; document delivery and capability use still
check the current widget revision and grants through ordered reads.
Authority-consumer reads join the same per-agent FIFO as writes.
The read worker retains its admitted read-only connection and reads one coherent
snapshot without creating missing board tables or opening a writer publication.
The host checks the captured physical identity, native mutation witness, and
current authority before starting consumption and releasing the queue.
External consumer promises run without holding that queue, so queued
revocation cannot be overtaken by a later protected publication. Gateway close
rejects new requests and joins accepted reads and publication cleanup before
worker teardown. Incognito reads and writes continue on their process-held
connection. The worker never owns a second agent database actor, and this cut
changes no board schemas, retention, update behavior, or protocol payloads.

Board existence = any rows for the `sessionKey`. Deleting a session deletes its
board rows. `/new`/`/reset` does not touch them.

## Protocol surface

RPCs (core method table, typebox schemas in `gateway-protocol`):

- `canvas.document.preview { html }` → unchanged caller-owned HTML and the same
  isolated sandbox connection metadata as `canvas.document.view` — `operator.read`.
  It accepts at most 2 MiB of UTF-8 data (including empty HTML), rejects extra
  fields, and never reads or creates a stored document. It honors Canvas host
  disablement and returns no capability ticket or prompt/tool/host access. File-tab
  clients use the default SandboxHost policy with descendant frames blocked, not
  app-origin active `srcdoc` or the Canvas widget prompt/API bridge.
- `canvas.document.view { docId }` → HTML and sandbox connection metadata —
  `operator.read`. It accepts managed script-enabled Canvas documents up to 2 MiB,
  creates no board state, and returns no capability ticket.
- `board.get { sessionKey }` → tabs + widget metadata and native props (no document bytes) — `operator.read`
- `board.update { sessionKey, ops[] }` — tab CRUD/reorder, widget move/resize/
  remove/unpin, dock state, focus-tab — `operator.write`
- `board.widget.put { sessionKey, name, content, declared?, placement? }` —
  `operator.write` (agent tool path and pin path)
- `board.widget.grant { sessionKey, name, decision }` — `operator.approvals`
- `board.event { ticket, payload }` — ticket-bound tier-1 state event ingest.
  The legacy trusted-host `{ sessionKey, widget, payload }` shape remains —
  `operator.write`
- `board.prompt.authorize { ticket }` — returns whether a visible prompt send
  still needs per-click confirmation — `operator.read`
- `board.data.read { ticket, bindingId, params? }` — gateway-side allowlisted
  core or active-plugin read binding resolution — `operator.read`.
- `board.data.read { ticket, queryName }` — resolves a complete approved named
  `github.actions.runs` definition. Also accepts authenticated
  `operator.sessions.read`, with ticket-derived session authorization and the
  current widget's exact query grant. Runtime query overrides are rejected.
- `board.action { ticket, action, ... }` — exact-grant automation dispatch
  through the existing cron run-now path or an active plugin's validated action
  verb — `operator.write`

Both Canvas document replies include optional `embedSandbox` metadata with the
effective `gateway.controlUi.embedSandbox` ceiling (`strict`, `scripts`, or
`trusted`, default `scripts`), resolved from the active runtime config when the
reply is produced. This is not a capability grant: clients apply the stricter
of this ceiling, their own content policy, and the preview's policy without
relaxing sandbox origin or CSP isolation. Missing or unrecognized values require
a strict fallback, not an inferred default or a broader credential.
The web Control UI continues to read this ceiling from its authenticated
bootstrap; independent clients can use the Canvas reply without a separate HTTP
credential path.

The field's presence identifies support; the RPC advertisement or protocol
version alone does not. Older Gateways can still return document bytes without
it. Each fresh view or preview reads the current active policy. Clients should
invalidate retained policy on reconnect and available `config.changed` notices,
but that notice describes a persisted write, not confirmation of runtime
application. It is limited to `operator.read` (including admin), can be dropped
for slow clients, and is not a policy-revocation signal for session-only readers.
Already-rendered frames are not automatically revoked by this metadata.

Events (in `EVENT_SCOPE_GUARDS`, read scope):

- `board.changed { sessionKey, revision, widget? }` — persisted state changed.
  UI refetches (and reloads one iframe when `widget` is present).
- `board.command { sessionKey, command }` — transient UI drive (agent switches
  the visible tab or dashboard panel presentation) — the `ui.command` pattern.

Board widget bytes use the authenticated HTTP surface. Inline Canvas widget
bytes use `canvas.document.view`. Native clients and direct document opens keep
the existing Canvas HTTP routes.

## Agent tools

Three tools total, in core. `show_widget` is exposed for an `inline-widgets`
client, one unambiguous matching current-channel presenter, or a persistent-session
automation whose server-authored tool policy explicitly allows pinned-only authoring:

- `show_widget { title, widget_code?, report?, kind?, name?, pin?, size?, tab?, after?,
  presentation?, capabilities? }` — create/update by name. `kind` accepts `html`,
  which is the default. HTML uses `widget_code`.
  Native reports use `report` without `kind` or `widget_code`, require `pin: true`,
  and render only on the board. For HTML, `pin` also places the widget on the board.
  Without `name`/`pin` it behaves exactly like today (inline, ephemeral).
  Headless scheduled authoring requires `pin: true`, cannot select a presentation
  target, and is unavailable to detached cron-run sessions.
- `dashboard { action, ... }` — board management verbs: `read`, `tab_create`,
  `tab_update`, `tab_delete`, `tabs_reorder`, `widget_put`, `widget_move`,
  `widget_resize`, `widget_remove`, `focus_tab`, `set_presentation`,
  `set_default_presentation`. The shared `boardPresentation` default belongs to
  session metadata (`session_nodes.entry_json`), not board layout state. UI and
  agent writes use `sessions.patch`; existing session read/change projections,
  authority, reset retention, and deletion own its lifecycle. Browser layouts
  cache presentation separately from explicit personal overrides. Shared changes
  apply on the next dashboard open, not to active viewers.
  Presentation is `split` or `expanded`. `expanded` makes Dashboard main and
  focuses it, while `split` reveals Dashboard using the current arrangement and
  brings chat alongside when Dashboard is main. The Control UI owns the side
  panel's dock position. The tool maps presentation onto the existing
  `set_chat_dock` wire command without changing the Gateway protocol.
- The existing `automations` tool covers the automation tier. No new tool needed.

Tool descriptions teach the size/anchor vocabulary and the tier model. The
agent is told about user tier-1 events via session notices, e.g.
`[dashboard] user clicked "Refresh" on widget weather (tab main)`.

## What this replaces

- **`extensions/workspaces` is deleted.** Experimental, `enabledByDefault:
  false`, never in a stable release (first appeared in 2026.7.2 betas). No
  migration. A doctor rule removes stale `<stateDir>/workspaces/` if present.
  Harvested ideas: pure grid math, bridge security model (port bootstrap,
  binding gating, rate limits), byte-frozen approval.
- **Core owns widget hosting.** The canvas doc store, document wrapper, HTTP
  serving, and the `show_widget` tool live in core (`src/canvas/`). The Canvas
  plugin owns the macOS node-panel presenter. The `pluginSurfaceUrls["canvas"]`
  advertisement and
  `/__openclaw__/canvas` paths are shipped native-client contracts and stay
  stable. Discord Activities register a contextual presenter behind core's
  shared `show_widget` tool.

## Current boundaries

- Boards do not introduce a separate sharing or ACL model. Session visibility
  and membership use the existing session-sharing surface. Widget capability
  grants remain separate from membership.
- Native Android, iOS, and macOS board rendering is through the embedded Control UI. The
  inline-widget path is unchanged.
- Enabled plugins extend data bindings and action verbs through
  the existing registries.
