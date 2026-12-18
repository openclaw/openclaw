---
summary: "Session list bootstrap, the common event families, and the node helper and exec lifecycle contracts"
read_when:
  - Bootstrapping a session list in one subscribe call
  - Subscribing to a gateway event family
  - Implementing node helper methods or exec lifecycle handling
title: "Gateway protocol session bootstrap and events"
sidebarTitle: "Bootstrap and events"
doc-schema-version: 1
---

How a client bootstraps a session list in one call, the common gateway event families, and the node helper and exec lifecycle contracts.

## Session list bootstrap

Call `sessions.subscribe` with a non-empty `sessions.list` parameter object, such
as `{ limit: 60, ownerFirst: true }`, to subscribe and load the initial roster in
one request. A successful WebSocket response has the payload
`{ subscribed: true, list }`, where `list` is the normal `SessionsListResult`.
Calling with `{}` preserves the acknowledgment-only response
`{ subscribed: true }` and does not read a snapshot.
List parameters select the snapshot; they do not filter the connection's session
event subscription.

`sessions.subscribe` also accepts `includeMessageBodies: true` to retain complete
roster `session.message` bodies on that connection, or `false` to release that
preference. Omitting the option preserves the current preference. This option
alone returns the acknowledgment without reading a list. Clients can set the
initial preference with `includeSessionMessageBodies: true` in `connect`.

The web Control UI advertises the additive `roster-message-bodies-optional`
connect capability. For these clients, the Gateway omits only `message` from a
visible `session.message` when the connection has no exact subscription for the
resolved session and agent, and has not requested `includeMessageBodies`.
Every exact subscription counts, including narration, approvals, and any
`subscriptionId`. The event name, routing, message ID and sequence, run and
ownership receipts, clocks, full session row, and ancestor coverage remain
unchanged. Rows still use the connection's negotiated row codec. Clients without
the capability, including native apps, continue receiving complete messages.
Diagnostic event logs on opted-in roster-only clients consequently omit bodies.

The Control UI plugin host retains complete roster bodies while any plugin has
an `onEvent("session.message", ...)` listener. Listeners present before connect
set the initial preference; runtime registration requests it with
`sessions.subscribe`. Plugin delivery begins once the Gateway confirms full-body
delivery for the connection. Bodyless frames already in flight are delivered to
core UI consumers but never to plugin listeners. Removing the last listener
releases the preference without reconnecting. Pending shared-reader canvas
widgets retain their own exact subscription, including while parked, until their
document loads or their lifetime ends.

List views can pass `rowMode: "compact"` to omit repeated detail-only metadata:
`contextWindows`, `contextWindowDefault`, `thinkingLevels`, `thinkingOptions`,
`thinkingDefault`, `toolOverrides`, `providerReview`, `nativeRuntimeConsent`,
`contextBudgetStatus`, `agentRuntime`, and `pluginExtensions`. Each returned row
carries `rowMode: "compact"`; those omissions mean the detail was not requested,
and must not clear previously admitted detail fields. Use `sessions.describe`
or the full `chat.history.sessionInfo` for details. Omitting `rowMode` preserves
the full row contract. Title, preview, and Activity recap enrichment remain
controlled by their existing include flags.

The sidebar requests `rowMode: "sidebar"` to retain navigation, identity, unread,
run, placement, and membership facts while omitting execution settings and usage.
Repeated display objects are sent once in the response's `sharedFacts` array.
A row's optional `sharedFacts` contains indexes into that response-local array;
merge those partial objects into the row before reconciling it with cached state.
The row's own fields take precedence. Fields outside the sidebar projection are
unrequested, not deletion receipts, just as with compact rows. Other clients can
continue requesting compact or full rows without decoding shared facts.

Sidebar replies include an opaque `rowsRevision`. A client can send it as
`ifRowsRevision` on the same query to receive `rowsUnchanged: true` and an empty
`sessions` array when the authorized rows are unchanged. Counts, defaults, and
facets still describe the current full window.

Compact and dashboard callers can opt into the same shared-fact and conditional
row contract by sending `ifRowsRevision: ""` on the initial read. Subsequent reads
send the returned revision, scoped to the same query and connection. Omitting
`ifRowsRevision` preserves their ordinary full row arrays without shared facts.

Clients that also accept row deltas send `ifRowsRevision: "delta:<revision>"`.
When that query's previous row identities are still retained, `sessions` contains only
changed or inserted rows, and `rowsDelta` contains `baseRevision` and `order`.
Expand response-local shared facts, concatenate the cached base rows with those
changed rows, then select the complete window by the integer indexes in `order`.
Omitted base rows are removed; repeated raw keys across agents remain distinct. `count`
still counts the complete window, including owner-first rows. Require a matching
base revision before applying a delta. Revision misses, retired views, and reads
without a useful delta return the normal full row array. Current authorization
and selection always precede this comparison. The Gateway retains up to 32 prior
identity vectors per bounded query view, including across runtime activity and selection
revision updates such as membership changes. A selection revision refreshes the
current selection without discarding previously served comparison identities.
Each historical vector stores its revision and eight-byte numeric row identities;
it does not retain the old row objects or their encoded JSON.
Configuration, identity, and explicit selection resets retire the view and its history.
Views are retained in least-recently-used order, with limits of 512 cache slots
(selection and row presentation use separate slots) and 32 MiB of estimated
retention per projection. The estimate counts history identities, current row
references and cached row/fact encodings, serialized array buffers, selection and
partition entries, query keys, and view overhead. Shared current row encodings are
counted once per projection, while packed replies are charged per view. Selection
vectors charge eight bytes per reference to an upstream-owned entry pair;
facet and map records retain a larger per-record estimate. Selection
refreshes remove superseded filtered partitions and their byte charges together;
unchanged partitions remain reusable. This accounting does not depend on garbage
collection. This is a
retention estimate rather than whole-heap
attribution. A response exceeding the budget is
served without retaining its baseline. Eviction does not change authorization
or selection; a later read can return full rows to establish a new baseline.

This mode is optional: bare revision tokens never receive deltas, and older
Gateways treat the prefixed token as a miss and return full rows.

Control UI list requests use a bounded diagnostic `source`:
`sidebar`, `dashboard`, `activity`, `sessions-page`, `chat-pane`, `agent-roster`,
`command-palette`, or `skill-workshop`.
The source does not change selection or access. List and event rows include
`hasBoard`, the prepared dashboard-membership fact, so a dashboard gallery can
apply row updates without enumerating its pages again. Expanding a compact row
on the Sessions page reads its full details with `sessions.describe`.
Rows also carry `childOwnerSessionKeys`, the current retained owners used by the
Gateway's `spawnedBy` filter. These receipts include runtime-controller and
navigation ownership, expire through that same owner, and let child windows
apply events without reimplementing retention rules in the browser.

The Gateway registers the subscription before projecting the list. Clients must
listen for `sessions.changed` before making the request: events can arrive while
the snapshot is being built. Reconcile those events with the response and issue
a trailing `sessions.list` refresh when needed, including when an event only
invalidates the cached list. Reconnects require a new subscription and snapshot.

The Gateway keeps durable session metadata in memory and finishes its initial
row materialization before normal startup completes. Reconnecting clients can
read the initial roster as soon as the Gateway is ready. Committed owner changes
refresh affected rows incrementally; responses consume current row facts without
a staleness window. Keyed descriptions,
resolution, and chat startup prepare their requested row without waiting for the
bulk refresh. Newly admitted or replaced stores load their metadata once, and
rows disappear when their store leaves the current topology. Each response
applies the current viewer's visibility and current activity time. Equivalent
viewers share immutable row presentations and encoded row bytes until their
projection facts change; `snapshotAt` retains the row's sampling time. Runtime
authority, permission changes, and clock-expiring facts are checked before reuse.
WebSocket views of the same identity, sharing policy, and query also share
selection and facets within the current row publication. Queries that depend on
live runs, a clock window, child retention, or search select again for each read.
Every read presents current rows; unchanged rows share their array and assembled
JSON bytes. In-process callers retain their own selection and row wrappers for
authorized enrichment.

Resident rows use stored titles and usage. Optional message previews and terminal
fallback-model metadata fill in through bounded read-only background transcript
reads; they can be absent from an early response. Foreground requests take priority.
These reads do not restore cold archives, parse oversized messages, call a model,
or change stored metadata or session activity ordering. Missing historical titles
and legacy ACP keys are repaired only by `openclaw doctor --fix`. Missing usage
remains absent until the normal usage writer records it.

Both methods accept `activeOnly: true` to select currently running or queued sessions before pagination. Activity comes from the live runtime owners, not a stored status flag. Ordinary listing behavior is unchanged when the option is omitted or false. Active-only results include each visible agent-owned `global` and `unknown` session with its raw key and captured `agentId`; callers identify rows by agent, key, and `sessionId` together. Literal `agent:<id>:global` and `agent:<id>:unknown` sessions remain different rows. Active-only raw sentinel rows omit the optional `childSessions` and `hasActiveSubagentRun` fields; use `hasActiveRun` for direct activity. Normal permissions, archive/inclusion filters, and page limits still apply. Sessionless/internal runs are outside the session index.

Subagent child rows carry an optional `subagentRunState` from the subagent
registry's current run for that child: `active` (running or queued), `paused`
(the run called `sessions_yield` and waits for a continuation, either a message
or its own children's results), `interrupted`, or `historical` (ended). A paused
row keeps the `status` and `endedAt` its yielded turn recorded, usually
`done`, so clients that do not know `paused` keep their current presentation.
Clients that show a paused child should check `subagentRunState` before
`status`, and should still let `hasActiveRun` win: a separate follow-up turn can
run in a child whose delegated task stays paused. A continuation, completion,
kill, or settlement replaces or clears the pause and publishes the row through
`sessions.changed`; the pause survives a Gateway restart because the task can
still be continued. The row exposes no acknowledgment text or other child
content. `sessions.changed` events carry the same field. Rows without a
subagent run omit it, and the `dashboard` row mode does not include it.

Both methods accept `ownerFirst: true` to prepend up to 60 matching viewer-owned
rows (or `limit`, when smaller) to the normal first page, deduplicated by session key. This applies only
when `offset` is zero or omitted; later pages use normal pagination. Owned rows
must pass the same visibility and list filters as the shared page. The Gateway
resolves the viewer from the authenticated connection; no client-supplied
identity selects these rows. Without an authenticated viewer identity, or when
`ownerFirst` is false or omitted, the list uses normal ordering.

The shared page still determines `limitApplied`, `offset`, `nextOffset`,
`hasMore`, and `totalCount`. Prepended rows can make `sessions.length` and `count`
exceed the shared page size. Use `nextOffset` to advance and deduplicate rows by
session key across pages; do not derive the next offset from the displayed row
count.

## Session message subscriptions and narration

`sessions.messages.subscribe` subscribes one connection to a session's live
messages. Its `key` and optional `agentId` select the session; this is separate
from the broad roster subscription above. Omit `mode` for full `chat` and `agent`
streams, including foreground transcripts and passive views of runs started by
another client. Repeating a request replaces that observer's subscription mode.
`sessions.messages.unsubscribe` removes the observer identified by the same
optional `subscriptionId`; omission selects the legacy observer.
The subscribe acknowledgment includes the normalized `key` and resolved `agentId`.
Clients retain the resolved owner for later `global` requests, whose key alone
does not identify an agent. The SDK sends a stable opaque `subscriptionId` for
each wire observer and includes it in resubscriptions and unsubscribe requests.
For multiple IDs on one connection and session, full-stream interest takes
precedence until its last owner releases; approvals remain enabled while any
owner requests them. Unsubscribing an observer resets the connection's text baseline;
remaining observers receive a complete snapshot before append-only delivery resumes.
Omitting the ID retains the legacy single-observer behavior.
Older clients remain compatible with the updated Gateway; the updated SDK's
ownership fields require an updated Gateway.

The OpenClaw ACP bridge advertises `session-scoped-events` and subscribes to the
sessions opened by its editor. It restores those subscriptions after a reconnect
so an in-flight prompt can continue. The MCP channel bridge also advertises this
capability and keeps its separate roster subscription for message notifications.

Clients that need final chat states for sessions they have not subscribed to can
advertise `session-scoped-stream-deltas` instead of `session-scoped-events`. The
Gateway then sends `agent` frames and `chat` deltas only for sessions subscribed
with `sessions.messages.subscribe`. All other session events, including `chat`
final, error, and aborted states, keep their usual audience. This changes
delivery, not permissions. The Gateway echoes the flag in
`hello-ok.features.capabilities`; older Gateways ignore it and send the full
stream, so treat a missing echo as full delivery. The iOS app's operator
connection uses this mode and subscribes separately when Talk needs incremental
speech.

Foreground readers can include `initialHistory` to receive the first `chat.startup`
snapshot in the same acknowledgment. It accepts `cursor`, `knownState`, `limit`,
`maxBytes`, `toolResultMaxChars`, and `inputRunIds`; the subscription's normalized
session and agent select the transcript. The Gateway admits the observer before
reading history, so subsequent live events cover activity after the snapshot.
The response adds `initialHistory: { ok: true, payload }` or
`initialHistory: { ok: false, error }`. A history error leaves the successful
subscription active: retry the history read or release the returned observer.
Clients that omit `initialHistory` keep the existing acknowledgment shape. This
optional request requires a Gateway that supports it; it does not change wire
protocol v4.

Background narration consumers declare `mode: "narration"`. The Gateway replaces
their token-level `chat` deltas and raw `agent` assistant events with
`session.narration` snapshots. Each snapshot contains `sessionKey`, optional
`agentId`, `runId`, and `text`: at most 16,384 characters of the current visible
assistant tail. Hidden reasoning and internal context are removed before the
tail is bounded. An empty `text` retracts the previous narration. Consumers can
derive a compact line from this text without reconstructing token deltas.

The first text update can arrive immediately. Subsequent snapshots arrive at
most once every two seconds per session per connection, using the latest text
without postponing the pending deadline. Terminal chat events flush the last
snapshot immediately before the terminal event, including final text corrections
or retractions; this final flush is exempt from the two-second interval.
Newer tool activity or a change of run discards pending older text, so a delayed
snapshot cannot replace a newer tool line or switch the sidebar back to an older run.
Lifecycle, status, tool, final, abort, and error events retain their existing
delivery. Narration-only tool events retain identity, phase, error and visibility
metadata, but omit `args`, input `diff`, `partialResult`, and `result` bodies.
Tool progress still arrives through activity items. Opening the session admits
full streams before fetching history; persisted tool cards retrieve complete
output on demand through `chat.message.get`. Full subscribers and clients that
omit narration mode retain the existing tool payloads.
Raw thinking streams and in-progress preamble or answer-candidate text
are omitted; item completion and answer selection still arrive. Approval events
still require `includeApprovals: true` and the normal
approval authority. Queued narration is discarded on unsubscribe, mode changes,
connection retirement, or run retirement, and delivery rechecks current access.

The Gateway client SDK shares matching session addresses among local owners.
The Gateway also combines independently identified observers that resolve to the
same subscription key. If any owner requires full streams, delivery remains
full; it returns to narration only after the last full owner releases it.
Narration consumers sharing a foreground subscription must also accept full
stream events. The Control UI waits for foreground admission before fetching
history, so the snapshot covers activity emitted before full streams were enabled.

The bundled Control UI declares narration intent for sidebar interests. It is
version-locked to its Gateway and reloads on upgrade. Shared Apple chat clients
use the default full mode for foreground sessions; Android and the TUI retain
their broad event delivery. Existing SDK callers and older clients that omit
`mode` retain full streams. Custom UI roots, development UIs, and cross-origin
UIs exempt from build admission can therefore retain full-stream narration until
updated. This is an additive protocol-v4 contract, with no capability negotiation
or protocol-version change.

## Common event families

- `socket.drain`: session reset (`reset` or `new`) or deletion (`delete`) notice
  for session-list and matching message subscribers. The payload includes
  `sessionKey`, `reason`, `ts`, and, when available, `agentId` and `sessionId`.
  It follows the same session access checks as other session events; clients
  with `session-scoped-events` receive it only for their subscribed session.
  This is a best-effort cache invalidation, not task completion, a WebSocket
  transport drain, or a durable delivery receipt. Reconcile state after reconnects.

- `chat`: UI chat updates such as `chat.inject` and other transcript-only chat
  events. A `state: "delta"` payload carries the append in `deltaText`.
  The first text frame delivered to a recipient for a run also includes the
  complete `message` snapshot, including when that recipient attaches mid-run
  or reconnects. Later append frames omit `message`. A supplied snapshot is
  authoritative and already includes `deltaText`; do not append the delta twice.
  Non-prefix replacements set `replace=true` and use `deltaText` as the entire
  replacement text, including an empty string to clear it. Replacements and
  canvas or media changes that require a new baseline include a complete snapshot.
  Clients retain non-text message blocks across ordinary text appends. Final,
  aborted, and error events retain their existing complete-message and intentional
  message-omission semantics. Pending appends are concatenated in order; tool and
  terminal boundaries flush pending text before settlement.
  Failed runs (`state: "error"`) may include `errorDetail` alongside the coarse
  `errorKind` and human-readable `errorMessage`. The fields in this closed object are
  optional: `provider`, `model`, `failoverReason`, `rateLimitResetAt`,
  `providerRuntimeFailureKind`, `providerErrorCode`, `providerErrorType`,
  `httpStatus`, and `providerErrorMessagePreview`. Strings are capped at 300 characters;
  `httpStatus` is an integer from 100 through 599. When known for the failed rate-limited
  route, `rateLimitResetAt` is a positive Unix timestamp in milliseconds, not a relative delay.
  Details come from the failed attempt's sanitized provider observation, not
  from reparsing the user-facing message.
  The preview is credential-redacted and may be shorter than the protocol cap.
  Raw bodies, raw previews, and diagnostic hashes are never included in
  `errorDetail`. Runs without provider observations omit it; successful and
  canceled events do not carry it. This is an additive protocol-v4 field.
- `agent`: assistant text events use `data.delta` for appends. Optional `data.text`
  is an authoritative snapshot of that assistant item and already includes the
  delta. The first delivered text event, replacement/item boundaries, and media
  updates retain snapshots where needed. Honor `data.replace`, including empty
  replacements, and keep assistant item text separate from the display-projected
  `chat` stream. Subscribe to one text projection for a display; consuming both
  streams into one accumulator duplicates output. In-process agent observers
  retain their cumulative-text contract.
  Non-tool agent events carry run/session identity and stream data, without a
  session-row snapshot. Use `sessions.changed` and `session.message` for roster
  metadata, including when observing channel-routed runs through an exact
  session subscription.
  A client that renders assistant text solely from `chat` can advertise
  `chat-only-assistant-text` in its connect `caps`. The Gateway then omits
  text-bearing `agent` events with `stream: "assistant"` from that connection,
  including foreground and background narration subscriptions. Other agent
  streams (tools, items, usage, run status, lifecycle, plans, and approvals),
  assistant events without text, and the `chat` stream are unchanged. Filtered
  frames do not consume connection sequence numbers. Clients without the
  capability keep both projections; native clients that display current-item
  agent text separately from cumulative chat text should not advertise it. The
  Gateway-connected TUI renders assistant text from `chat` and advertises this
  capability.
- `agent.identity.changed`: `{ agentId }`. Published after an accepted write to
  that agent's identity document, covering `agents.files.set` and a session file
  update whose target resolves to the identity file. The Gateway reloads its
  identity cache before broadcasting, so any identity a client already holds is
  stale as of this notice. Requires `operator.read`. Refetch the effective
  identity through `agent.identity.get` rather than keeping the old one; that read
  applies its own precedence, so a configured `identity.name`, `identity.avatar`,
  or `identity.emoji` still wins over a value the write stored in the file.
- `session.message`, `session.operation`, `session.tool`: transcript, in-flight
  session operation, and event-stream updates for a subscribed session.
  `session.tool` carries the tool event's run identity, session address, sequence,
  timestamp, and `data`; session-row metadata arrives through `session.message`
  and `sessions.changed`. Exec tool results and updates retain their bounded
  text in `content`, omitting the redundant `details.aggregated` output when text
  content is present. Results with no text content retain bounded aggregated
  output. Live `dispatch_action` results omit the raw target-result and tool
  mirrors from `details`, keeping the existing bounded display content and
  other details. Stored transcripts and internal tool-result callbacks keep the full
  output; recipient subscription and native delivery rules are unchanged.
- `sessions.processes.changed`: `{ sessionKey, agentId? }`. Keyed notice that the
  session's background process list changed. Delivery follows the session's
  ordinary access checks and requires `operator.sessions.read`. It is a cache
  invalidation, not a process log: refetch the list instead of appending anything
  from the payload. `agentId` is present when the registry change carried one and
  omitted otherwise. Terminal-driven changes coalesce on a short timer, so one
  notice can stand for several process events, and the notice uses slow-client
  dropping; reconcile with a full read rather than assuming the list is current.
  A node that reports `worker.processes.changed` for an active worker placement
  produces the same notice for the placement's session.
- `session.narration`: bounded assistant-text snapshots for subscriptions with
  narration intent, paced and settled as described above.
- `session.approval`: sanitized pending and terminal approval truth for an
  explicitly opted-in exact-session subscriber. Child approvals use the
  persisted ancestor audience; events never mutate transcripts or wake agents.
- `session.observer`: safe live session headline and status digest. A model-authored
  preamble can update the headline immediately; utility-model assessments replace
  it later when available. Session lists save the completed preamble, not its
  streaming fragments. Web, iOS, and Android use the same run-scoped digest.
  Utility-model replies may wrap the JSON digest in one plain or `json` Markdown
  fence; surrounding prose and invalid digest fields are rejected. If repeated
  invalid replies disable the observer for a run, the warning includes a redacted,
  whitespace-collapsed prefix of the last rejected reply, capped at 160 characters.
  The optional `sessionId` and opaque `lifecycleRevision` identify the session
  lifecycle; `lifecycleRevision` can be absent before the first reset. Revisions
  increase across runs within that lifecycle but can restart after a reset.
  `/clear` preserves `sessionId` and changes `lifecycleRevision`.
  Clients show its headline or inspector link only while the digest's exact `runId`
  is present in `activeRunIds`.
- Committed transcript presentation is bounded per exact session/store/lifecycle.
  If one publication is still executing, queued message notifications for the same
  known lifecycle can collapse into one `sessions.changed` event with
  `phase: "message"` and no `messageId` or `messageSeq`. Refetch history on that
  invalidation; the durable transcript still contains every committed message.
  Executing publication, other sessions, and live-source completion obligations
  remain independent. Unknown legacy ownership and pending assistant errors are
  not coalesced. A collapsed notification does not claim individual message
  delivery, so unpublished assistant text retains its existing live fallback.
- `sessions.changed`: session index or metadata changed. Keyed changes carry the
  affected row in `session`, presented for that connection. Nested rows in
  `sessions.changed` and `session.message` use the same full prepared metadata,
  viewer permissions, and clock as `sessions.list` with title, last-message,
  and activity-summary enrichment enabled. This adds catalog-backed fields such
  as thinking options and replaces legacy model aliases with standard model IDs
  in event rows. The Control UI applies these rows locally to existing roster
  members, so their values match the list. An explicit model, account, or runtime
  selection can also mark the event with `catalogChanged: true`.
  Full rows can include `sessionModelRevision`, which changes with saved model,
  account, runtime, and lifecycle inputs, independently of title and activity.
  Visible Control UI panes retain matching model catalogs and refresh changed
  selections immediately. Missing revisions and explicit `catalogChanged` hints
  still invalidate the catalog. Session events retain the agent's command list;
  `chat.metadata.changed` invalidates commands unless `commandsChanged: false`.
  Usage-only and model-only publications leave commands available without another
  metadata RPC.
  Successful usage-cache refreshes publish the latest `usageUpdatedAt` for each
  agent at most once per 500 ms collection window. The underlying commits and
  usage reads remain immediate. A refresh failure first publishes that agent's
  pending success, then its failure receipt, so clients retain the last successful commit.
  Model, authentication, and command invalidations do not use this window.
  Top-level lifecycle and capacity fields
  remain event receipts, including explicit clearing values. When a nested row
  omits an optional field, honor its top-level clearing tombstone; nested values
  take precedence when present. Merge an existing
  roster member's snapshot locally when the query's membership and pagination
  window remain valid. The Control UI reuses lifecycle and ordinary `patch`,
  `participants`, `placement`, `send`, `steer`, `agent.run.started`, `agent.input.settled`, `run-capacity`, and
  `chat.title` snapshots for held rows with unchanged identity, archive,
  pin, owner, and parent facts and nondecreasing recency. Keyed `sessions.changed`
  and `session.message` publications also carry `ancestorSessions`, an array of
  full rows for the affected navigation, control, requester, and swarm ancestors,
  and may carry `ancestorSessionRefs` for unchanged ancestor presentations already
  delivered on that connection. References never appear inside `ancestorSessions`.
  The projection walks existing parent references up to the roots,
  deduplicates physical row identities, and stops cycles. Each ancestor passes
  the same per-viewer visibility filter and presentation as `sessions.list`;
  invisible intermediates do not prevent delivery of visible ancestors above them.
  The two arrays together contain at most 64 ancestors. If an ancestor cannot be
  resolved or the traversal exceeds that bound, both fields are omitted so clients
  retain authoritative refresh behavior. The presence of `ancestorSessions`
  certifies complete visible ancestor coverage across both arrays; an empty array
  certifies no visible ancestors only when `ancestorSessionRefs` is also absent or
  empty. These are additive protocol-v4 fields; they do not change subscription
  scope or list membership and require no capability negotiation.
  Full ancestor rows carry an opaque `ancestorRevision`; each reference contains
  `key`, `revision`, and `snapshotAt`, with `sessionId` and `agentId` when present
  on the full row. Before adding the revision tag, the Gateway compares the exact
  connection-specific presented row, excluding only `snapshotAt`. A reference
  certifies that the presentation identified by `revision` remains unchanged.
  Clients retain a referenced row only when they still hold that exact admitted
  presentation with matching identity, then advance its clock without changing
  its other facts. The Control UI binds the revision to the immutable admitted
  row only after confirming that its facts match the full presented row. A list
  replacement or local row change loses that proof, even if its sampling clock
  happens to match. Missing rows, generation or revision mismatches, and uncertain
  presentation ownership require the existing authoritative refresh path.
  The Gateway bounds this per-connection record and sends full rows after first
  delivery, a successful legacy list read, reconnect, resubscribe, reset/delete, changed presentation or visibility,
  eviction, or uncertain delivery. Unsubscribe and disconnect clear the record;
  session deletion invalidates remembered ancestors.
  Recap-only (`reason: "activity-summary"`) events keep their ancestor payloads,
  but full rows in those events retire the corresponding reference records:
  shared rosters may skip recap admission. The next ordinary event supplies full
  rows again; unchanged references already held by the client remain reusable.
  Older web clients ignore the additive reference field. Because `ancestorSessions`
  contains full rows only, they cannot apply a reference as a partial row and erase
  held fields. Missing ancestor snapshots cause their existing authoritative
  `sessions.list` refresh. Bundled same-origin Control UI build admission prevents
  version skew; custom roots, development UIs, and cross-origin clients can use
  this correct but slower path. Native Apple and Android clients, the TUI, and
  the SDK do not reconcile ancestor rows and retain their existing behavior.
  Clients apply the child and held full ancestor rows together, honoring each row's
  identity and clock. In full snapshots, omitted optional row facts
  clear previously held values, including child links, swarm summaries, and
  descendant-running flags. Non-null legacy top-level row fields do not fill
  omissions in a complete, viewer-filtered row. Explicit null clearing receipts
  and separate lifecycle receipts remain effective. The existing optional title/preview enrichment and
  thinking-metadata preservation rules still apply.
  The Control UI coalesces an authoritative
  refresh for missing rows or snapshots, broad/keyless changes, `catalogChanged`,
  filters whose membership cannot be established from row facts, incomplete ancestor snapshots, and uncertain boundaries (including owner-first rows
  promoted into the shared page). Events overlapping a roster read retain a
  trailing refresh so its response cannot lose an update. A retained list with a
  read error also refreshes on the next relevant event. Profile identity, runner
  availability, and loaded cron bindings can produce broad invalidations.
  Activity-summary-only publications update opted-in Activity consumers; shared
  session and agent rosters do not refetch for those recap-only changes.
  Ensuring an already-current recap does not announce an updating/current cycle.
  Held row updates preserve unfiltered and dashboard-filtered windows without
  refetching; title and preview enrichment flags do not change membership.
  Healthy row traffic retains one fallback read after at least 60 seconds.
  Dashboard pagination belongs to the shared roster window, which keeps loaded
  pages across row updates and coalesces simultaneous reads for the same query.
  Child windows use the Gateway's ownership receipts and complete parent child
  lists. Certified excluded ancestor rows can be skipped; references require an
  admitted current row from the connection's shared provenance owner.
  The sidebar owner-count facet also retains its aggregate when admitted old and
  new row facts prove unchanged contributions. Running state, ownership, sharing,
  archive, or uncertain filter changes still require an authoritative count read.
  Prepared row publications yield between bounded slices during bursts. Pending
  activity-summary updates for the same session generation share the latest
  snapshot within a 750 ms window, leaving headroom for delivery within one second.
  The deadline stays fixed during continuous
  activity; lifecycle, capacity, transcript, deletion, and clearing receipts remain
  immediate and distinct. Live activity indicators use those separate events,
  not recap delivery. Publication rechecks row readiness after each yield. Accepted recap
  notifications outlive the compaction or scheduler work that triggered them.
  Queued session-change notifications also survive completion or cancellation of
  the request that committed the change, so connected clients still receive the row.
  Shutdown stops new notifications and joins admitted publications before closing
  clients and disposing their projection.
  Authorized incognito descriptions and events use the same row presentation from
  transient process-local state. Incognito rows remain excluded from the session
  roster, and queued events cannot cross a reset or database replacement.
  Tool/progress events keep delivering while rows refresh; their optional row
  metadata can be absent until ready. Full roster rows remain guaranteed on
  keyed `sessions.changed` and `session.message` snapshots.
  Active-run fields use the
  same aggregate and complete-exact semantics as `sessions.list`; `activeRunIds: null`
  clears cached exact identities to unavailable, omission leaves the cache unchanged,
  and an array replaces it. Delete notifications from `sessions.delete` and incognito
  reset carry the removed generation's `sessionId`, without a current-row snapshot.
  Clients must not delete a replacement with a different ID. A key-only delete event
  or a rowless global notification invalidates the saved session list; it does
  not identify the current generation as deleted.
- `presence`: system presence snapshot updates, or keyed resets/deltas for clients
  advertising `presence-deltas`. See [presence deltas](/gateway/protocol/presence#opt-in-presence-deltas)
  for version matching, ordering, and full-snapshot recovery.
- `tick`: periodic keepalive/liveness event.
- `health`: gateway health snapshot update.
- `heartbeat`: heartbeat event stream update; requires `operator.read`.
- `cron`: cron run/job change event with the changed job's identity and attention
  state. The optional `job` contains `id`, `name`, `agentId`, `enabled`,
  `updatedAtMs`, and the next/last run, running, and auto-disable fields in `state`.
  Job definitions, run summaries, diagnostics, and delivery traces are omitted;
  use `cron.get`, `cron.list`, or `cron.runs` when displaying those details.
  Internal `cron_changed` plugin hooks still receive the full job snapshot.
  A `finished` event already carries the next-run time; clients should not expect
  a duplicate `scheduled` event for that same schedule. Quiet trigger evaluations
  still publish `scheduled` when they advance the schedule without a completion.
- `cron.inventory.changed`: payload-free notice after a committed cron definition
  change, including add, update, retarget, remove, and enable/disable changes.
  Creating, redirecting, or canceling a transfer offer also invalidates inventory
  without changing the job's configuration revision or session bindings.
  It reaches every operator connection admitted to read cron, including readers
  who can no longer see a retargeted job. It contains no job ID, session, or job
  content; clients refresh only their own authorized inventory. Normal runtime
  `started`, `finished`, and `scheduled` events do not invalidate inventory.
  State-only `updated` publications and unchanged declarative saves also stay
  quiet. A run that actually disables a job publishes a definition invalidation;
  completing an already-disabled job does not. The same committed-definition
  comparison gates `sessions.changed` with reason `cron-binding`, including
  both old and new bound sessions on retarget. Known jobs consume runtime facts
  locally; unrelated unknown job IDs do not require a list read.
  Support is advertised in `hello-ok.features.events`. Clients using this
  contract debounce invalidations, share inventory reads by connection and query,
  and defer hidden views until they become visible. When the event is absent
  from the catalog, retain the older `cron`-event refresh behavior. The notice
  uses the ordinary per-connection sequence and slow-client gap recovery.
- `worktrees.branches.changed`: `{ repoRoot }`, sent only to the connection that
  requested the read. When a worktree branch read has to refresh, the Gateway
  recomputes the result and then invalidates that caller's cached branches, so a
  client holding a branch list refetches instead of trusting the cached copy.
  Requires `operator.write`. A request whose connection is gone, whose client
  authority was dropped, or whose runtime config changed since the read publishes
  nothing.
- `projects.checkoutOptions.changed`: `{ projectId, agentId }`, sent only to the
  requesting connection. Keyed invalidation for the checkout options a session
  creation preview resolves, echoing the `projectId` and `agentId` of that
  preview so the client can match it to the read it issued. Requires
  `operator.sessions.read`. Requests whose caller lost authority, whose runtime
  config changed, or whose authenticated profile changed before the refresh do
  not publish it.
- `shutdown`: Gateway shutdown notification. A tracked update restart may include
  `updateRunId` for `operator.admin` clients that advertise `shutdown-update-run-id`.
  After reconnecting, query that ID with `update.runs.get`.
- `node.pair.requested` / `node.pair.resolved`: node pairing lifecycle.
- `node.invoke.request`: node invoke request broadcast.
- `node.runnerInventory.changed`: `{ nodeId }`. That node's runner inventory or
  desktop availability changed, so the commands and worker capacity it advertises
  must be re-read. Requires `operator.read`. It reports the node, not the new
  contents. Treat it as a cache invalidation for that node only.
- `node.invoke.input`: node-addressed, not an operator broadcast. The Gateway
  sends `{ id, nodeId, seq, payloadJSON }` to the node running an invoke when the
  caller feeds input into it. Read it through the node connection's own event
  stream; no operator subscription receives it.
- `device.pair.requested` / `device.pair.resolved`: paired-device approval lifecycle.
- `device.pair.changed`: payload-free notice that a paired device's operator
  metadata changed, currently a successful `device.pair.rename`. Requires
  `operator.pairing`. It carries no device ID, so refresh the paired-device list
  rather than patching one cached entry.
- `device.pair.setup.completed`: exact setup-code handoff completion, scoped to
  `operator.pairing`.
- `device.pair.setup.deliveryUncertain`: replay-safe setup-code retirement whose
  credential response delivery could not be confirmed, scoped to `operator.pairing`.
- `voicewake.changed`: wake-word trigger config changed.
- `plugins.changed`: plugin runtime publication completed. The payload is
  `{ generation }`; refresh `plugins.list` to reconcile installed and runtime state.
- `config.changed`: a config write persisted (payload carries the config path,
  the new snapshot hash, and a timestamp — never config content). Operator-read
  scoped; clients refresh via `config.get`.
- `skills.changed`: connectivity, the skill catalog, config, or eligibility
  changed after the gateway invalidated its skills snapshot. The payload's
  `reason` is `watch`, `watch-unavailable`, `manual`, `remote-node`,
  `config-change`, or `workshop`. Passive disk changes publish after the background
  discovery pass (about once per minute); explicit skill changes publish immediately
  after refresh. Operator-read scoped; clients refresh via `skills.status`.
- `exec.approval.requested` / `exec.approval.resolved`: exec approval
  lifecycle.
- `plugin.approval.requested` / `plugin.approval.resolved`: plugin approval
  lifecycle.
- `openclaw.approval.requested` / `openclaw.approval.resolved`: OpenClaw
  system-agent approval lifecycle.

## Session event row deltas

The web Control UI advertises `session-row-deltas` in connect `caps`. For that
connection, full `session` and `ancestorSessions` row slots in `sessions.changed`
and `session.message` use either `{ key, agentId?, version, full }` or
`{ key, agentId?, base, version, set, remove }`. Other clients retain the existing
payloads. Ancestor references, top-level receipts, and message bodies are unchanged.

Web clients also advertise `session-event-field-refs`. Together with
`session-row-deltas`, this allows duplicate envelope values to be replaced by
`sessionFieldRefs`: an array of zero-based indexes into the decoded `session`
row's own field names sorted in JavaScript's default string order. Undefined
fields are omitted, just as in JSON. Each index restores the matching field and
value to the envelope; only equal values are referenced. Fields with different
values, including clearing receipts absent from the row, remain explicit.
Routing keys remain explicit too. The decoder restores these fields and removes
`sessionFieldRefs` before dispatch, preserving the same complete payload for all
listeners. Invalid indexes or conflicts with explicit envelope fields discard
the frame and use the same reconnect recovery as an invalid row patch. Clients
without this additive capability continue receiving explicit envelope fields;
the protocol version is unchanged.

The decoder replaces changed top-level fields from `set` and deletes fields named
by `remove`; nested objects and arrays replace whole. A patch requires the same
agent/key identity and exact held `base` version. The browser reconstructs full
legacy payloads once before dispatching any event listener. A missing or invalid
base discards the event and reconnects through the normal subscription recovery.

First delivery, changed generation, eviction, or a patch no smaller than its full
wrapper sends `full`. Both ends retain at most 1,024 rows in least-recently-used
order, based on successful delivery. The server also bounds its field-hash
vectors to 2 MiB per connection. At either limit, new rows can use a full
wrapper with `retain: false`, which discards that baseline on both ends.
A repeated primary row can replace the oldest baseline if that baseline has
stayed idle since the first miss. This preserves active baselines during a
scan through more rows than the connection can retain.

The server releases a vector when the session is deleted or an exact-only
viewer removes its last observer for that session. It can keep the slot's
position until the client can safely reuse it. A roster subscription still
receives the session's events after an exact unsubscribe. Subscription changes,
ordinary fact updates, and hidden ancestors invalidate ancestor certification.
For clients negotiating row deltas, list reads preserve ancestor
certification too: replies cannot replace the socket's retained event rows. Before
referencing an unchanged ancestor, the server checks that its wire baseline is
still retained; eviction or `retain: false` requires a full ancestor again.
Legacy clients keep the list-read reset because their ancestor receipts belong
to admitted roster rows. Wire baselines describe the last row delivered to
the socket; current authorized fields still determine every patch. A response can
follow a newly delivered row on the same socket.
Connection retirement clears the state. A dropped event invalidates server
baselines; subsequent rows are full, and sequence gaps trigger the existing
reconnect behavior. List/describe replies
do not establish event baselines or overwrite the decoder's held rows. Projection
detach/attach also resets the server baselines.

The Control UI's swarm roster consumes the reconstructed nested rows, including
their authorized `swarm.groups[].children`. The outer event envelope can contain
only aggregate swarm counts; it is not the source for member details. A complete
nested row updates the roster without another `sessions.describe`. Summary-only
rows and unknown ancestry still require detail reads. Explicit placement and
goal recovery reads also remain fresh because they validate current state before
continuing an operation. Shared descriptor reads retain their existing
connection-scoped reuse, event invalidation, and explicit refresh behavior.

## Node helper methods

Nodes may call `skills.bins` to fetch the current list of skill executables
for auto-allow checks.

## Node exec lifecycle events

Nodes report `system.run` lifecycle through the node-role `node.event` RPC with
`event: "exec.started"`, `"exec.finished"`, or `"exec.denied"`. These are not the
operator `exec.approval.*` broadcasts and do not use the retired TCP bridge.

The RPC accepts a JSON string in `payloadJSON` or an object in `payload`. A string
`payloadJSON` takes precedence when both are supplied. For example:

```json
{
  "event": "exec.finished",
  "payload": {
    "sessionKey": "agent:main:main",
    "runId": "<exec-run-id>",
    "host": "node",
    "exitCode": 0,
    "timedOut": false,
    "success": true,
    "output": "done"
  }
}
```

Current headless nodes include `sessionKey`, `runId`, and `host: "node"`.
Additional fields are:

| Field                  | Meaning                                                      |
| ---------------------- | ------------------------------------------------------------ |
| `command`              | Raw or formatted command text.                               |
| `exitCode`, `timedOut` | Process completion code and timeout flag.                    |
| `success`              | Producer result flag, not the notification-gating predicate. |
| `output`               | Bounded combined stdout, stderr, and error text.             |
| `reason`               | Denial reason for `exec.denied`.                             |
| `suppressNotifyOnExit` | Suppress this invocation's system notification.              |

Echo the correlation fields forwarded with `system.run`; neither an ID nor the
payload's `host` field grants authority. The Gateway matches the authenticated
node and connection, run ID, and session key when the invocation binds one.
Unmatched events return `handled: false` with `reason: "unmatched_exec_event"` and
produce no system notification. A narrow legacy macOS-client path may match a
missing or mismatched run ID only to one unambiguous invocation on that
connection/session; new clients must send the issued run ID.

`exec.started` retains the authorization record; `exec.finished` and
`exec.denied` consume it before notification filtering. `tools.exec.notifyOnExit:
false` or `suppressNotifyOnExit: true` suppresses notifications. Denied events
never enqueue a system event or wake agent work. Finished events notify only for
timeout, nonzero or unknown exit code, or nonempty compacted output; successful
exit 0 with no output stays quiet. Finished notifications with a run ID are
deduplicated by resolved session and run ID. While the `system.run` invocation
that started the run still waits for its result, the Gateway holds the finished
notification: the caller receives the output inline, and the notification is queued
only if that invocation then fails (timeout, cancellation or disconnect). A
started, finished, or denied event that arrives after the caller already received
a successful result inline produces no notification; a terminal event consumes
the retained authorization. A
heartbeat wake is requested only after a system event is queued.

Node event delivery is best-effort, not a durable completion ledger.
