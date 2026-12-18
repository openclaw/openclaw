---
doc-schema-version: 1
summary: "Run OpenClaw embedded agent turns through the official Codex app-server harness"
title: "Codex harness"
read_when:
  - You want to use the official Codex app-server harness
  - You need Codex harness config examples
  - You need explicit Codex runtime policy and fallback rules
---

The official `codex` plugin runs embedded OpenAI agent turns through Codex
app-server instead of the built-in OpenClaw harness. Codex owns the
low-level agent session: native thread resume, native tool continuation,
native compaction, and app-server execution. OpenClaw still owns chat
channels, session files, model selection, OpenClaw dynamic tools, approvals,
media delivery, and the visible transcript mirror.

Turns without a routable source conversation, such as operator CLI turns, return
their final response automatically to the caller. The `message` tool needs an
explicit `target` for sends from these turns; it cannot post progress to a
current conversation.

## Final replies

After a confirmed final source reply, OpenClaw gives Codex up to ten seconds to
complete its native turn. Natural completion preserves the successful tool result
without adding a false interruption marker to native history. Cancellation and
`sessions_yield` keep their existing interruption behavior; a turn that does not
finish within the grace period still uses the interrupt fallback.

Managed inference proxy restarts do not replace an otherwise reusable native
thread. Thread identity uses the proxy's upstream provider and routing policy, not
its temporary loopback address. Upstream, authentication-profile, and creation-time
policy changes still invalidate thread reuse; live requests continue through the
current owned proxy. Context-only projection refreshes use that same logical
inference identity when background work retains its predecessor, rather than
comparing the private relay URL with the logical route fingerprint.

If Codex discards an unused native thread, the next turn starts a replacement
through the existing thread lifecycle and logs a warning. A binding with recorded
conversation history is preserved when its native thread cannot be found;
OpenClaw reports the error instead of silently starting over.

If active work still claims a native thread, OpenClaw rejects configuration
changes that would release it without trying fallback models. Wait for that work
to finish or stop it before retrying. The original thread and its configuration
remain available.

When a changed runtime identity, tool catalog, MCP, web search, network proxy,
plugin app or context-engine configuration requires a new native thread, the
Gateway logs an info record such as
`codex app-server context-engine binding changed; starting a new thread` before
the replacement. The new thread starts without the previous prompt cache. To
diagnose a blocked reply after context refresh, read the context-engine record. It
includes `backgroundRetentionReason`: `retained`, `client-mismatch`,
`engine-policy-mismatch`, `tool-mismatch`, `not-background-only`,
`plugin-policy-mismatch`, or `immutable-config-mismatch`. It reports the first
failed check; later checks have not run. `retained` means preparation qualified,
not that a successor has committed. With the
[log file level](/gateway/logging) set to `debug`, a subsequent
`codex app-server retained thread release blocked` record reports whether the
physical owner still has a claim, protection, or background-only custody, and
whether it differs from the requesting client. These diagnostic fields contain
only fixed reason codes and booleans, not instructions or configuration contents.
The same-client and complete-policy checks remain enforced; diagnostics do not
make a previously refused continuation eligible.

Provider-review acknowledgments must continue the reviewed native thread. If
changed tools or runtime configuration would require a replacement thread, or
native resume fails, OpenClaw refuses the acknowledgment before creating or saving
a replacement. Restore the original tools and runtime configuration and retry
from the original conversation. The review remains pending until Codex accepts
the continuation; acknowledgment does not bypass the review checks or repair a
binding that was already replaced by an earlier failed attempt. When the stored
binding no longer points at the reviewed thread, the acknowledgment fails with
that cause before any native request; reset the chat or start a new one.

## Shared output projection

When Codex uses fallback metadata because it has no metadata for the selected
model, OpenClaw logs that diagnostic instead of posting it to chat. This does
not change model routing.

Codex uses the shared native harness projection owners for bounded tool output,
attributed assistant and tool messages, and presentation callback settlement.
The shared settlement owner preserves callback order and joins pending
presentation work before terminal delivery. Projection draining stays under the
attempt cancellation and settlement deadline.

Growing final-answer text uses the assistant stream. Answer-candidate telemetry
publishes snapshots when a candidate starts, completes with authoritative text,
is superseded, or is selected; it does not repeat the full answer for every delta.

When Codex automatically switches its Responses connection from WebSockets to
HTTPS, OpenClaw logs the switch without the provider's error details. Chat still
shows **Retrying** when Codex reports a retry, and a terminal failure is still
shown if recovery fails.

After a transient provider retry, final-answer recovery uses the original
persisted user prompt and the completed tool results. It can produce a summary
when the native turn finishes without text, without running those tools again.

The Codex adapter retains native item identities, protocol parsing, approvals,
hook handling, and transcript provenance. Constructed messages are persisted
through the existing scoped transcript APIs; the shared projection helpers do
not own storage.

The adapter validates native responses with checks and diagnostic schemas generated
from the pinned app-server schemas. This removes runtime schema compilation and
normalization while preserving invalid-response diagnostics. Protocol sync regenerates both outputs.
For validator-only changes, run
`pnpm codex-app-server:validators:gen` and verify with
`pnpm codex-app-server:validators:check` without running Codex.

Run tool summaries retain explicit native-tool failures recorded before execution,
including malformed patches and workspace refusals. A successful retry leaves the
earlier failure in the count. Code Mode wrapper output does not add another count
when a native execution item already accounts for it. A completed command result
with a nonzero exit code also marks the run unsafe to replay, even if its native
execution item is missing.

During `initialize`, OpenClaw uses `capabilities.optOutNotificationMethods` to
suppress unused app-server notifications before they reach the transport and JSON
decoder. This includes cumulative turn diffs; file-change items still carry the
individual changes. The plugin's notification policy owns the exact method list.
Turn and item lifecycle, transcript, usage, approval, and catalog notifications
remain enabled. Some events whose payloads are not projected still carry progress:
MCP progress, streamed patch updates, reasoning section markers, and model metadata
keep native work from appearing stalled. Terminal interaction also informs process
cleanup. These notifications remain enabled. Older app-servers that do not recognize
the optional capability ignore it; the normal minimum-version check still applies.

On unhosted Linux Gateways, the spawn broker starts local app-servers in their own
process groups and hands their stdio sockets directly to the transport. Orphan
registration tracks both the Gateway and the broker process that started the
app-server. Hosted Gateways, macOS, Windows, and Linux runtimes without broker
socket handoff use the dedicated stdio worker. Shared-client idle retirement
closes the transport and its app-server.

To count short-lived Codex starts, search the Gateway log at info level for
`Codex bounded app-server started`. Each line records the launch purpose and
whether the completion carried operator authority. `admission=unspecified`
indicates that the caller did not supply an admission classification. These lines
count child starts, including starts followed by a failed handshake.

The native session catalog keeps one resident index per Codex home, shared across
agents, working-directory filters, searches, and pages. After a config reload,
discovery can retain an index for the same home and connection without reopening
its file watchers or re-listing native threads. Requests bound to the old
configuration cannot use that index. Lists normally filter and page
bounded display rows in memory. They do not expire or restart native discovery
on the normal sidebar polling interval. Row publication maintains one sorted view
of eligible display rows and prepares their case-folded title text. A row change
does not make the next poll rebuild or sort the inventory. Page selection stops
after finding its rows and continuation; live status and workspace settings still
apply per page. Searches with few matches and backward navigation can still
examine the retained inventory, but do not allocate a filtered copy of it.
This memory-only boundary is the local
resident query. The Gateway also reads session entries from its resident session-row
projection once its metadata is ready; mutations can require exact-key metadata refreshes
before delivery. Catalog requests do not prepare unrelated session display rows, and
sharing and adoption checks still use current metadata before each delivery.
Display-only catalog refreshes retain prepared metadata selections; stored-entry,
identity, and topology changes still invalidate them.
Native adoption bindings still use their storage owner, and paired-node enumeration
can use network I/O. Previews remain limited to 500 characters;
native hydration and overflow requests ask for at most 16 threads per page.
Codex `thread/list` has no preview truncation or exclusion option, so wire JSON can
still be large. Native listing halves a page over 8 MiB and retries the same cursor
within the original request deadline, retaining the smaller page limit for that
resident home's lifetime.
If a single thread still exceeds 8 MiB but fits within 64 MiB, the catalog worker
parses that page once, retains only its bounded catalog projection as a degraded
entry, and continues with the server's cursor. The full payload is discarded
before the worker returns. Interactive entries display `systemError`; their degraded
marker survives restart and clears when a healthy native response replaces them.
The normal source filter still applies: noninteractive threads remain hidden
while discovery continues past them.
If the singleton exceeds 64 MiB or its identity or continuation cannot be recovered,
the host reports an error and waits 15 minutes before another native listing attempt; repeated
reads during backoff reuse that error without repeating its background warning.
Each local host has
one eight-second response budget covering all page reads and adoption projection,
matching the paired-node response budget. Healthy siblings still return; background
native hydration can continue warming the next request. Complete catalog `thread/list` pages and metadata-only `thread/read` responses
up to 64 KiB are parsed and projected inline, avoiding worker startup for small
catalog refreshes. Larger responses use a worker owned by their app-server client.
The shared worker pool retires an idle decoder after one minute, extending recurring
reuse to five minutes; memory pressure and client shutdown can retire it sooner.
Both paths apply the same projection. The stdout reader waits for the compact result
before delivering later responses or notifications. It transfers larger responses
as bytes, admits one worker task at a time, and pauses the transport while that task runs.
Malformed JSON frames produce a redacted diagnostic and are dropped; subsequent
valid frames continue normally. Native control reads, normal streaming notifications,
and full-history reads keep their in-process decoder. Control reads preserve complete
native metadata, including model selection and direct-input capability; transcript
consumers require complete native raw items.
Both paths apply the existing
prefix-first preview selector and 500-character display bound. Unchanged
background rows can reuse resident previews before delivery. Large native payloads
and their temporary objects stay in the worker. Metadata reads preserve exact
working directories and the native history paging mode.
Ephemeral threads are excluded as soon as native metadata acknowledges them, so
closing a short-lived helper cannot lose the exclusion while a background refresh is pending.
Recency, native position within exposed timestamp ties, and thread ID form the
stable ordering and opaque continuation key. Initial native positions preserve
the sub-second order that the protocol rounds to seconds. Unchanged rows keep
their positions across background refreshes, so existing cursors do not repeat
or skip them. Newly discovered or newly active rows receive fresh positions ahead
of an existing timestamp tie, preserving native order within each discovery batch.
An observed turn start also receives a fresh position when its recency falls in
the same exposed timestamp second as earlier activity.
If every earlier matching row disappears, backward navigation returns the first
remaining matching page. An empty known prefix retains forward continuation while
hydration is incomplete.

The retained window is not a discovery limit. Once a home reaches 20,000 retained
rows, recent unfiltered pages still use memory. Paging at the retained boundary,
working-directory queries, and title searches use authoritative native database-only
pages, including sessions absent from memory. Those requests can be slower. Each
fallback request retains at most one 16-row native page. Search, exclusion filling,
and any nested membership, status, or descendant reads share one 20-read budget
and the existing request deadline, including across scheduler pauses. The request
returns an opaque continuation when more discovery remains. Continue paging even
when a partial search page is empty. Native cursors preserve native ordering and
backward navigation. If a resident-to-native transition loses its anchor to a
concurrent native mutation, it reports a refresh error instead of silently ending
discovery. The snapshot remembers that the retained window may be incomplete.

Search and managed-session exclusion filling examine at most 20 resident pages
per request. If that limit is reached, the result retains an opaque continuation
cursor so the next request can find later visible matches. Queries served entirely
from the resident window perform no native reads; overflow discovery is the explicit exception.

Source backoff settles when the whole foreground fallback request completes,
including a bounded partial result with a continuation. Successful intermediate
pages do not clear earlier failures. A failed recovery check advances the existing
backoff schedule; abandoning a request releases its check without recording a new
host failure. Background hydration keeps its separate grouped attempt and can
walk the home to completion without consuming a foreground request's budget.

Homes hydrate on the first authorized catalog request, including explicitly
configured homes. Plugin activation does not start catalog-only app-servers for
the configured agent fleet. A home without a valid,
complete saved snapshot walks native `thread/list` pages once, yielding between
pages. Progressive lists serve resident rows immediately. If a local home is still
loading after 250 ms, the list returns that host as pending, preserving previously
displayed rows; the existing progress callback publishes its page or error when ready.
The page producer and publication remain owned by the list's background completion.
One-shot lists, host-specific lookups, and pagination wait for a usable native
page or confirmed empty inventory for at most five seconds (or the configured
app-server request timeout when shorter).
That single request budget also covers loading saved state. Partial results carry an opaque continuation cursor;
a continuation that catches up with discovery waits for the next page within its
request budget. If discovery is still pending at the deadline, the host reports a
loading error and asks the caller to retry. The shared hydration continues in the
background. Partial or invalid saved caches are rebuilt before their rows are
shown, and initial retries preserve positions already used in continuation cursors.
The index persists reconstructible display rows and file fingerprints through
plugin state in the OpenClaw SQLite database. A valid complete snapshot serves a
recent unfiltered page without a native request, including on remote app-servers.
Background work reconciles changed files and native metadata after snapshot restoration. A
database-only native metadata walk recovers changes made while the Gateway was
stopped. A full safety walk becomes due after 15 minutes and runs in the background on the next resident catalog read, including renames, Git branch and other displayed metadata, and the selected rollout
path after a native revert. An idle catalog does not re-list native history, and the first resident read after an idle interval can return cached rows before the walk finishes. Metadata changes and explicit clears are applied even
when native activity timestamps do not change. Overlapping events, snapshot restoration,
and background pages are best effort: a later completion can temporarily replace
newer display metadata until the next event or reconciliation. These coalesced background walks reuse previews for
unchanged rows and do not ask Codex to scan or repair rollouts. Requests over a
complete snapshot never wait for these refreshes. A local database-only response can omit existing files when
indexing is incomplete or unavailable, so omission alone does not remove a local
row; verified file disappearance and explicit lifecycle events own removal.
Loaded/active status has a separate memory-only lifecycle. For each thread, at most
64 native connections can support the same current status. Closing one connection
or receiving its `notLoaded` status withdraws only that connection's observation;
an unrelated helper cannot clear activity observed by another open connection.
Status resets to **Stored / activity unknown** after restart or when its final
observing connection closes, until fresh native events or metadata supply current
status. Overflow pages use this same source-owned status.
Late responses from a closed connection cannot restore its active status.
No native rollouts or transcripts are copied into the state database.
Live workspace and model-provider settings also stay in memory, with at most
64 supporting native connections per row. Settings notifications and successful
resume acknowledgements update this overlay immediately; both cwd filtering and
display use it, including overflow pages. When live cwd settings are present,
overflow discovery filters after applying them instead of relying on stored native
cwd. Native metadata refreshes cannot overwrite the overlay, and closing its
last supporting connection or receiving that connection's `notLoaded` event
restores the stored metadata. Resume publication uses
the response's current cwd, which can differ from the thread's persisted cwd.
For remote app-servers without local filesystem access, the saved snapshot is
available immediately and a background native walk reconciles changes made while
the Gateway was stopped or its app-server connection was unavailable. A full safety walk becomes due after 15 minutes and reconciles remote membership and metadata on resident catalog demand.
Unchanged display rows reuse their bounded resident previews before delivery.
Unchanged rows are not rewritten to SQLite.

Native starts, metadata refreshes, renames, archives, deletions, and changed file
fingerprints coalesce an incremental native check on the next 30-second tick.
It reads database-only pages in descending recency order and stops after a whole
page leaves the resident metadata unchanged, or at the 20,000-row retained limit.
The comparison includes timestamps, selected path, fingerprint, and bounded display
metadata; exposed timestamp ties keep their existing ordering. An unvisited tail
is never treated as deleted. With no activity, ticks issue no native requests; local file safety scans remain on their own 15-minute cycle. These checks reuse the existing preview cache
after JSON decoding; they reduce wire parsing by requesting fewer pages.

Silent changes outside the checked prefix, including timestamp-preserving metadata
edits and remote deletions or archives, appear at the next successful full safety
walk after resident catalog demand. Local file disappearance is checked on its independent
15-minute cycle; native database omission alone still cannot delete a local row.
Native walks become due 15 minutes after the previous walk attempt and start on a
subsequent resident catalog read. Native-backed overflow requests do not
start a second full walk. A failed native walk records its error and waits for
the next safety interval and catalog demand, subject to source backoff; it does
not retry on idle ticks or on every busy catalog read.
File scans retain their independent deadline and failure handling.
Notifications and acknowledged catalog actions continue to update rows immediately.

Native lifecycle notifications update affected threads, and successful catalog
archives immediately hide their rows. Turn starts and completions coalesce
single-thread metadata refreshes, so a running turn advances recency before it
finishes. When an observing client closes, queued reads against that client stop;
an interrupted read logs that its metadata refresh is deferred for automatic
recovery by the current catalog owner, retaining the original cause. Genuine read,
reconciliation, and storage failures still log background update warnings.
Observations do not keep retired clients alive. A startup scan and
the 15-minute safety scan discover external rollout changes. Each resident home
caches at most 20,000 fingerprints across 256 watched day directories. Directory
identity and timestamps detect replacements and membership changes; file-change
notifications invalidate the containing directory for in-place appends. Unchanged
directories reuse their fingerprints without statting each rollout. Unwatchable
directories, watcher failures, and directories beyond the cache bounds use a full
stat scan. Restart rebuilds this memory-only cache, and retiring the home closes its
watchers. On macOS, a full read after the watcher has armed closes its startup
notification gap before fingerprints can be reused. Parent directories are still
enumerated to discover new days.
Scans, snapshot restoration, and reconciliation yield between bounded batches.
The scan streams directory entries and retains at most 20,000 candidate fingerprints
while separately checking the presence of resident paths. Only changed or
new files are read: at most 128 KiB each from the head and tail of a plain rollout,
or a bounded 128 KiB compressed head. A missing first-user preview stays missing
until a later change makes it discoverable. Native titles are preserved when a
rollout has no title. A bounded read that cannot reach the first user message
preserves its previously known preview. Immutable, unmodified rollouts cause no content reads.
File-only rows remain provisional until native metadata arrives. After native
publication, changed rollout headers cannot replace the selected workspace or
native display metadata and `updatedAt`. A changed selected file can refresh its
bounded first-user preview; a bounded read that misses it retains the known preview.
Explicit native empty previews clear the stored fallback. Empty/nonempty preview
transitions remain visible even within one exposed timestamp second. Scans advance
recency only from parsed turn-start facts. This authority flag survives SQLite restore;
obsolete cached rows without it are discarded and pruned in the background before
rehydration. Name, status, and live-settings observations are stored separately
from file metadata. Overlapping updates are best effort; a native response can
temporarily replace a newer file update or restore a removed display row until
the next reconciliation.
Interrupted updates and transient file-read failures remain eligible for the next scan, even when
file size and modification time stay unchanged.
Plain and compressed rollouts share the native logical `.jsonl` identity;
the scanner prefers the plain file when both representations exist.
Codex owns the selected rollout path. Retained files from an earlier revert
cannot replace the current session's path or metadata during a filesystem scan.

Each home retains at most 20,000 display rows, 20,000 live-status records,
20,000 live-settings records, 20,000 name records, and 20,000 scan fingerprints, matching the existing Codex
managed-thread ceiling; eviction drops the oldest archived rows first, then the
oldest remaining rows. Row eviction preserves independently bounded live status and
settings while their supporting native connections remain open. Eviction removes only cached metadata: older sessions remain
discoverable through native paging/search and readable by ID. Initial and full safety walks finish pagination, but rows beyond the
resident limit are discarded before native-response metadata projection or preview
sanitization. Native requests use 16-row pages, and pagination continues to completion.
At most 20,000 detached native cursors are remembered during a walk.
The same archived-oldest row limit applies when restoring a complete snapshot.
Incomplete snapshots still cannot establish a pageable native prefix.
Plugin state also has its shared capacity limit. Persistence failure
leaves the live resident view available and is logged; a missing complete
snapshot rebuilds on restart. The derived cache adds no database schema-version
change. A snapshot read failure invalidates durable completeness for that index
lifetime; native hydration remains available in memory, and the next successful
restart enumerates and prunes unread stale keys. The cache does not
alter native session files, update migrations, or rollback.
Exact-thread requests use fresh native metadata. Every remote eligibility check,
including a resident cache hit, verifies authoritative non-archived membership because native `thread/read` can return
archived threads. These checks use the existing request deadline, without a retained-row
or page-count cutoff; paired-node exact lookup follows continuations under its existing deadline.
Gateway aggregation only coalesces concurrent requests, so completed aggregate
responses cannot delay the next poll's view of resident changes.
While delivery waits for fresh identity facts, progress keeps the latest update
for each selected catalog and observed host. It emits separate one-host frames;
retained progress scales with distinct hosts, not with the number of updates.

The row and bookkeeping limits are independent per home. Thread identifiers are
limited to 256 UTF-16 code units, paths and working directories to 4,096, display
metadata and previews to 500, status to 64, and active flags to 16 entries of 128.
Retained strings are detached from larger native input strings. Preview decoding
keeps its existing UTF-8 replacement behavior. Event scheduling and concurrent
single-thread projections each admit at most 20,000 operations; mutations,
obsolete cleanup keys, and pending persistence writes also have 20,000-entry
ceilings. Persistence reserves one additional complete-marker operation and one
in-flight write. Overflow preserves already-admitted writes, invalidates the
complete marker, and logs a warning; resident queries remain available. Periodic
reconciliation continues to refresh native metadata after an overflow.

These are payload limits, not a promise about total JavaScript heap or Gateway
RSS. With every string at its maximum length and two bytes per UTF-16 code unit,
the following conservative capacities apply. The 490 column assumes 490 occupied
entries in each named structure; a home with 490 current rows can still have
20,000 historical field or queue entries.
With those independent field and scan-path indexes full, settled string payload is
bounded by 473.566 MiB for 490 current rows, or 993.385 MiB for 20,000 rows. These
figures exclude active work and object/engine overhead. The watched-directory cache
can additionally retain 20,000 rollout paths (156.250 MiB at the maximum string
length) and 256 directory keys (2 MiB). Unchanged generations share fingerprint
objects with the scan result; these are conservative independent bounds.

| Retained string payload                        | 490 entries | 20,000 entries |
| ---------------------------------------------- | ----------: | -------------: |
| Display rows (12,469 code units each)          |  11.654 MiB |    475.655 MiB |
| Prepared title search (up to 1,500 code units) |   1.402 MiB |     57.220 MiB |
| Name, status, and settings records together    |   7.454 MiB |    304.260 MiB |
| One scan-path generation                       |   3.828 MiB |    156.250 MiB |
| Native thread DTOs pending projection          |  13.569 MiB |    553.856 MiB |
| Mutation identifiers                           |   0.239 MiB |      9.766 MiB |
| Cleanup or persistence keys (512-byte ceiling) |   0.479 MiB |     19.531 MiB |

The title-search bound allows locale case folding to expand a 500-code-unit
display title. This derived text is memory-only and is replaced or removed with
its resident row; it is never persisted in the catalog snapshot.

A native walk and file scan can each retain an older row snapshot, adding at most
two row generations. Pending persistence can retain another row generation plus
one in-flight row. An active event projection can temporarily hold two bounded native DTO
generations and one projected row. File currency retains the previous and
new fingerprint generations plus presence keys; arrays and maps share their
referenced row/string values. The native cursor set has its own 156.250 MiB
maximum string capacity even in a home with fewer rows. Status and settings each
retain at most 64 passive source references per entry (2,560,000 references across
both full indexes). Object, map, array, promise, allocator, and engine overhead,
transport buffers, and the separate managed-thread/provenance caches are outside
these string-payload figures.

The generic plugin-state `entries()` API decodes an entire namespace before the
catalog can validate or limit its rows. Its 1 MiB generic value limit permits
19.532 GiB of serialized values for 20,001 entries, before JavaScript expansion.
The resident limiter bounds the admitted result, not this predecode peak. Normal
catalog writes contain only the much smaller bounded row shape; resolving the
generic peak requires a paged state API.

Pasted text saved as a `.txt` attachment is extracted by OpenClaw and included in
the current turn as untrusted external content, subject to the existing file
extraction limits. Extracted attachments use the sender's filename in model context,
even when the stored or staged copy has a generated name. This also applies to
adopted and forked Codex sessions with locked model selection. Images continue
through Codex's native image input.

For an unsandboxed local Codex process with file-read permission, OpenClaw also
supplies verified paths to saved documents. Codex can process the complete file
when inline extraction is bounded. OpenClaw adds the paths to the admitted native
input without changing its stored attachment references or transcript text.
If the path note cannot fit the native input budget, OpenClaw omits it and retains
the original request and inline attachment context.
JSON escapes keep mention characters in attachment metadata from selecting skills
or plugins while preserving the decoded filenames and paths.
Codex retains that input in its own native conversation history. The path note
identifies a file; later turns still use the existing execution and tool-policy
admission. This does not expand workspace-only policies or expose Gateway paths
to remote app-servers.

Remote Codex app-servers can run on a different machine from the Gateway. Set
`remoteWorkspaceRoot` to validate remote workspace attachment paths. OpenClaw
transfers authoritative attachment bytes over the existing app-server connection
using a fixed, no-shell `command/exec` reader. The reader rejects symlinks,
enforces file and response size limits before allocation, and stages immutable
Gateway-managed media before channel delivery without requiring a shared or
synchronized filesystem. Codex images are materialized directly from typed
app-server events. Saved-path-only images use the same bounded remote reader.
Uploads always use the Gateway's configured channel identity and request timeout.

Use standard OpenAI model refs such as `openai/gpt-6-astra`. Do not configure
legacy Codex GPT refs. Put OpenAI agent auth order under `auth.order.openai`.
Legacy Codex auth profile ids and legacy Codex auth order entries are
repaired by `openclaw doctor --fix`.

### Parent-local inference connection recovery

When a managed turn exceeds the local inference relay's 32 MiB request limit,
OpenClaw preserves the failed turn and retires only its native thread binding.
Your next message starts a new native thread using bounded history from the
same OpenClaw conversation; the original transcript and native thread remain
available. OpenClaw does not automatically replay the failed turn or its tools.
Native-owned and supervised sessions retain their original binding instead.
A current message or attachment that exceeds the limit on its own still needs
to be made smaller.
Restored historical images also consume their encoded byte size when selecting
the bounded seed. A context engine's selected attachments must fit its rendered
allowance before they can be injected into a native thread.

When an ordinary managed turn ends with the exact `Codex parent-local inference
transport failed` error, OpenClaw settles its recorded output before retiring
that connection from future acquisitions. Retirement is skipped while sibling
work or idle Incognito history still owns the process: Incognito history cannot
be resumed from disk. Existing sibling turns
continue normally; preserving their ownership takes priority over this optional
connection refresh.
The next eligible attempt can resume the saved thread on a fresh connection.
The relay does not replay tools or add a retry loop; existing retry limits and
side-effect checks still apply. Unrelated upstream 502s, supervised sessions,
and client-bound native tool catalogs do not trigger this retirement.

The logs include `codex inference HTTP relay failed` with a bounded stage and
cause classification, plus `codex inference transport retired after settled failure`
when retirement occurs. These diagnostics omit private routes, credentials,
request bodies, and arbitrary exception text.

After installing a repair, verify its live activation receipt before calling it
active. If activation is pending, an authorized operator can run
`openclaw plugins reload codex --json`. Then verify a reply and a read-only tool
call in the affected session. For background-worker incidents, also follow up
with the same worker through its parent and verify the worker's completed result;
a successful parent reply alone does not establish worker recovery. Reconcile
previous tool results and delivery receipts before retrying external work.

With provider/model runtime policy unset or `auto`, the `openai/*` prefix alone
never selects this harness. OpenAI may select Codex implicitly only for an
exact official HTTPS Platform Responses or ChatGPT Responses route with no
authored provider request override. Valid model-scoped `params.fastMode` /
`params.fast_mode` values and valid cutoff keys are typed agent-runtime
controls, so they do not count as authored provider request params or select a
runtime by themselves. See
[OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).
If Codex owns auth before Platform versus ChatGPT routing is known, OpenClaw
still requires every candidate route to declare Codex compatibility. Native
auth ownership alone never bypasses that route check.

For managed local stdio, automatic selection uses the built-in OpenClaw harness
when no native Codex binary is available. This includes platforms without a
published binary, such as Linux RISC-V64. An explicitly selected or pinned Codex
runtime reports an error instead. Install a native Codex build and set
`plugins.entries.codex.config.appServer.command` or `OPENCLAW_CODEX_APP_SERVER_BIN`
to use it. Configured commands, WebSocket connections, Unix sockets, and
worker-hosted app-servers retain their own startup validation.

When no OpenClaw sandbox is active, OpenClaw starts Codex app-server threads
with Codex native code mode enabled (code-mode-only stays off by default), so
native workspace/code capabilities remain available alongside OpenClaw
dynamic tools routed through the app-server `item/tool/call` bridge. An
ordinary OpenClaw sandbox or restricted tool policy disables native code mode
unless you opt into the experimental sandbox exec-server path. The effective
tool profile must allow all native shell and filesystem capabilities: `coding`
and `full` do, while `messaging` and `minimal` disable the native surface. Agent
and provider profile overrides and explicit tool restrictions still apply.

Codex-native file edits remain limited to the turn cwd; linked worktrees need OpenClaw file tools or a managed worktree (`worktree: true`).

Selecting a managed GitHub Identity also uses OpenClaw's host-owned tools instead
of native Code Mode. The same exec owner used by the built-in runtime binds the
selected profile at child launch, preserves approval and caller lifetime checks,
and reports an unavailable profile without falling back to native GitHub auth.
Other tools and the conversation remain available; identity discovery does not
block turn startup. Reconnect or change GitHub Identity in Settings to recover.
With no managed identity selected, native Code Mode and shell defaults are unchanged.
Ordinary paired-node exec keeps node-local authentication: a Gateway GitHub
selection and command approval never export that credential to the node.

`openclaw agent exec` also uses host-owned tools so its one-shot cleanup can
join every command it starts. The generic `--code-mode` setting does not enable
Codex native Code Mode; `codeModeEngaged` reports OpenClaw Code Mode, not the
Codex harness's native surface.

For one-shot runs without native commands, cleanup closes app-server stdin and
waits for normal exit before resorting to process termination. Confirmed forced
termination produces a warning without replacing a completed answer with an
error. Unconfirmed process cleanup or native commands whose descendants cannot
be accounted for still fail cleanup and retain state ownership until exit.

When sandboxing disables the native surface, allowed shell commands remain available
through `sandbox_exec`. Denying `process` removes `sandbox_process` and background
continuation, while `sandbox_exec` runs to completion under the existing timeout,
sandbox backend, and workspace-access policy.

When native Code Mode is available, normal threads call listed tools by their
exact qualified names and use `tool_search` for deferred tools when supplied.
The fallback is Codex's native JavaScript `exec`, where `ALL_TOOLS` and `tools`
are JavaScript globals. Code-mode-only threads use that JavaScript discovery
path. These globals are not shell environment variables, and OpenClaw shell
command tools are separate from the native JavaScript runner.

When the native surface is disabled, OpenClaw publishes its allowed dynamic
tools directly instead of requiring deferred discovery. This includes managed
GitHub identity and sandbox-backed execution paths. The current tool policy,
argument validation, session authority, and effect owners still apply. Dashboard
and widget actions use those session-bound tools; a shell CLI connection and
its device pairing do not replace them.

Sandbox turns also use these tools when Codex allows only managed hooks and cannot
install the native process-admission hook. OpenClaw selects this existing execution
path before preparing the tool catalog and prompt. Existing policies that require
other enforcing native hooks still require their normal preflight to pass.

The sandbox exec-server option does not bypass those tool restrictions. Node-backed
`remote-exec` on a paired device or cloud worker instead uses its
placement-owned environment without that experimental flag. A dedicated cloud worker with a completed project preparation keeps the bound workspace and `HOME` paths, so native commands can reuse setup caches. The node exec-server still uses a separate temporary `CODEX_HOME` for each connection. Ending the connection removes that Codex state and preserves the prepared project home.

Some placements require native execution. Node-backed `remote-exec` turns reject
a limited profile when they cannot run without native tools. A native-owned
attached Codex thread can also reject a restricted turn when applying the policy
would require replacing that externally owned thread. This can interrupt an
existing conversation after an upgrade. To retain a limited profile, use a
Gateway-managed conversation or runtime with a compatible execution environment.
If native shell and filesystem access is intended, the operator can choose
`coding` or `full`. Other explicit tool and sandbox restrictions still apply;
an explicit finite tool allowlist still blocks native execution. OpenClaw does
not broaden tool access or replace externally owned threads automatically.

Scheduled and other runtime tool allowlists use the same aliases, groups, and
wildcards as the OpenClaw harness, including `cron`, `group:runtime`, and `web_*`.
An explicit empty runtime allowlist disables tools. Independent restrictions
must all permit a tool before OpenClaw registers it with Codex.

Eligible native-shell turns also retain `gateway_exec` and `gateway_process`
as a distinct OpenClaw execution path. Use `gateway_exec` only when a command
needs OpenClaw-managed Gateway environment access, including Secret Store
agent-readable environment values or protected egress sentinels. It is pinned
to the Gateway host and follows OpenClaw exec policy. `gateway_process` uses the
existing per-session OpenClaw process scope for background follow-up. Prefer
Codex native shell for ordinary local work.

For an automation's finite `payload.toolsAllow`, author these capabilities as
`exec` and `process`: the host-created `gateway_exec` and `gateway_process`
aliases are captured under those canonical names. The saved Gateway target and
approval restrictions remain in force. See [Automation tool policy](/automation/cron-jobs/payloads#agent-turn-options).

A native shell command can yield a session handle before it exits. When a
successful turn ends with that exact command still owned by the native thread,
its tool row records **Outcome unknown** and explains that the process is still
running. This is not command success or failure. Collect the retained handle
with the native process-wait tool to obtain its output and exit code. The
continuation records that result without rewriting the earlier turn's snapshot.
Confirmed background commands keep their native thread subscribed until their
matching completion or source closure, including when the sandbox exec-server
is disabled. Idle conversation eviction does not interrupt that work.
The existing unknown-outcome audit diagnostic remains; cancellation and a
command with no confirmed live owner retain their failure handling.

### Intentional yield and native interruption markers

`sessions_yield` pauses the OpenClaw run while it waits for a follow-up event.
OpenClaw returns the dynamic tool result, then uses `turn/interrupt` to stop the
native Codex turn. The current app-server protocol has no client-requested normal
completion: `turn/completed` is a server notification, `turn/interrupt` accepts
only thread and turn IDs, and `DynamicToolCallResponse` carries only content and
success. Returning that tool result alone allows another model step; OpenClaw's
internal terminal-tool flag cannot finish the native turn through the protocol.

As a result, Codex can persist a `<turn_aborted>` marker saying the user
interrupted the previous turn even when the agent intentionally yielded.
OpenClaw preserves native history and adds explicit yield context to the saved
continuation: the pause was agent-requested, and a native interruption marker for
that yield does not mean the user requested Stop or canceled the task. Work
continues when the expected follow-up arrives. Avoiding this native marker needs
an upstream completion or per-interrupt reason contract; OpenClaw does not
disable interruption guidance globally or rewrite the native rollout.

### Stop and cancellation

Stop interrupts the active Codex turn, not sibling runs or a replacement
session. After Stop finishes, you can send another message in the same chat
without reconnecting.

If a parent yielded to native children, Stop waits for its admitted descendants
to finish and record their results. Children that finish successfully keep their
results. Stop waits for each canceled child's processes to exit, even if the
turn was already interrupted. It doesn't interrupt a finished turn again.

Stop cancels a pending handoff without waiting for the old process to exit.
Before resuming, the next turn still needs confirmation that the old process
exited or the thread unloaded. If it misses the shutdown notice, it checks the
old thread again without interrupting other chats. It waits up to ten seconds
for confirmation, less if startup times out first. If it times out, retry in the
same chat after a few seconds. Other sessions can keep using the replacement client.

Session-wide Stop preserves the caller's request ownership, protected-run, and
side-run restrictions. Native descendants retain host-captured request custody
after their foreground parent finishes; restored observations without that
custody cannot acquire cancellation authority from session or run IDs alone.

With the OpenClaw sandbox exec-server, each admitted sandbox context keeps its
local execution endpoint until its owned Codex process exits. For an externally
owned app-server, the endpoint stays open until Gateway shutdown. Turn cleanup
stops the concrete processes admitted by that turn and
preserves independent background work in the same reused thread. Each process
retains its original source until settlement, including after foreground
completion. Visitor Access expiry and revocation stop the guest's retained
processes without interrupting a later maintainer turn. Native command admission and subsequent
process input recheck the original source; cleanup remains available after
revocation.

Other native execution modes retain thread-wide background-terminal cleanup.
Other Codex threads and deliberately backgrounded `gateway_process` jobs are
unaffected.
If native terminal cleanup fails, the run reports an error instead of silently
claiming cleanup succeeded. Inspect that thread's running terminals before
starting more work. This uses Codex's terminal ownership. It does not guarantee
cleanup of commands that deliberately detach from that ownership.

With the default `tools.exec.host: "auto"` and no active OpenClaw sandbox,
Codex also receives `node_exec` when a connected node supports `system.run`.
Offline paired devices and devices without shell support do not expose this tool.
When a node is configured, that binding must resolve to an eligible node. Native shell
remains on the Codex app-server host and workspace
(Gateway-local for the default stdio deployment). `node_exec` selects the sole
connected node that supports `system.run`, or requires a name or id when several
are eligible. It keeps OpenClaw's node approval policy in force and waits for the
remote command to finish. Remote-node background follow-up is not available. If
a finite runtime allowlist disables native Code Mode and leaves the turn without
an execution environment, OpenClaw keeps its policy-filtered `exec` and
`process` tools available instead for direct, unsandboxed execution.

When `tools.exec.host: "node"` or `/exec host=node` makes the node the session
default, OpenClaw hides the Codex-native shell and exposes `node_exec` only while
the node target is eligible. If it is unavailable, reconnect the configured node
or explicitly change the exec host. OpenClaw does not silently fall back to the
app-server or Gateway machine.

`gateway_exec` is not exposed when an active OpenClaw sandbox, a node-default
execution policy, memory-flush restrictions, tool allow/deny policy, or
`codexDynamicToolsExclude` would make Gateway host access a bypass. Secret
Store environment values never enter the Codex app-server process, native
shell, sandbox exec-server, ACP children, sandbox exec, or node exec.

This Codex-native feature is separate from
[OpenClaw Code Mode](/tools/code-mode), a separate JavaScript runtime with its
own automatic per-model activation and explicit overrides. It has a different
`exec` input shape. For the
broader model/provider/runtime split, start with
[Agent runtimes](/concepts/agent-runtimes): `openai/gpt-6-astra` is the model
ref, `codex` is the runtime, and Telegram, Discord, Slack, or another
channel is the communication surface.

## Saved-account usage

The plugin's `codex.accountUsage` Gateway method accepts `agentId` and `profileId`.
It reuses `account/rateLimits/read` in a temporary local app-server with the
selected login, even when the normal harness uses a native home or remote server.
Each request fetches current quotas for the selected saved subscription login.
The request requires `operator.admin` and rejects changed or removed credentials.
Proxy launch arguments are rejected to avoid changing a shared daemon's login.

## Native subagent status

Native Codex subagents use Codex's execution and collaboration controls, not
OpenClaw's retired Tasks view. Their current execution, assignment result, and
result delivery remain separate facts.

Once every native child has finished and its result has been captured, pending
result delivery no longer prevents the parent from resuming. OpenClaw retains
those results for delivery and retry. Running children still protect the parent
subscription. Interrupted assignments remain resumable without pinning an idle
parent. Admitted resumed execution reacquires protection before inference, even
if its start notification is delayed.

Retirement revokes captured requester authority immediately, then joins accepted
native submission and assignment writes before releasing child subscriptions.
Client disposal joins those writes before releasing retained owners.

An approval or input request shows what needs attention. A native mailbox wait
shows that the agent is waiting for messages; it does not invent a list of child
dependencies. Idle, interrupted, or unloaded native threads do not prove that
the delegated task succeeded. A resumed native turn clears the previous turn's
current tool activity while retaining the native assignment identity.

Follow-up work after a native child has finished creates a separate assignment
on the same Codex thread. Earlier results and their delivery status remain intact.
The native thread retains its conversation; there is no shared Tasks transcript
viewer. Interrupted work keeps its assignment identity when the native turn resumes.
If a recovered turn's end is still unknown, OpenClaw waits for native history or
an end event before deciding whether later work resumes that assignment or starts
a new one. Older assignments without enough native turn information remain
unresolved instead of borrowing another turn's result.

Pending native assignments retain their run, child-thread, native-parent, and
known native-turn identities in metadata on the existing parent binding. This
adds no SQL table and does not migrate old Tasks rows. On parent registration,
OpenClaw can restore observation from those saved identities and native history
only under fresh completion authority for the same requester session, lifecycle,
and connection. Native-parent thread rotation can preserve those assignments;
resetting the requester or changing the connection does not adopt them. Missing
assignment metadata is not reconstructed from retired Tasks history.

In Codex V1, `resume_agent` can find a worker even when `send_input` reports
“Cannot verify this worker belongs to the current parent.” Changing the
app-server address or credentials can give the same chat a new native parent
thread. Check the parent's history and confirm what the worker finished,
including any file changes or remote writes. If the outcome is unclear, don't
resend the task. If the earlier work is settled and a different worker is
acceptable, use `spawn_agent` with `fork_context: false` for the next task.
Pass only the confirmed results it needs.

For Codex V1 follow-ups, the parent binding keeps a successful submission receipt until OpenClaw
records the matching turn as an assignment. This allows recovery after a yield or restart.
When a warm thread closes, observation stops but unmatched receipts remain available.
A receipt alone won't keep an idle connection open. Resetting the parent or replacing its native connection invalidates these receipts.

If the [Gateway logs](/cli/logs) show `Native assignment durability could not be updated`,
check the parent's history and any actions it took before repeating work. A delivered result
still marked pending can reach the parent again after restart, even if the drain reported ready.
Before downgrading, let pending work finish. Older versions can read the binding but may discard receipts when updating it.

Closing a native child applies to the assignment selected when the close starts.
OpenClaw waits for Codex to confirm that the child's runtime is absent before
marking unfinished work canceled; a delayed close cannot cancel a later assignment.
If confirmation is unavailable, the close remains unresolved; retry the close
request rather than treating it as successful cancellation.
Native result receipts do not identify the child's turn. If an earlier result
is still being recovered or repeated identical results make a receipt ambiguous,
OpenClaw preserves the later pending delivery instead of risking a lost result;
this can cause an additional continuation.

Codex owns native subagent execution and controls. OpenClaw leaves Codex native
multi-agent (`spawn_agent`, `send_input`, `resume_agent`, `wait_agent`,
`close_agent` and the v2 tools) at Codex's default, which is on, unless your
Codex config turns it off or the turn is restricted. Both subagent surfaces are
available: native children run Codex-native tools only and cannot run OpenClaw
tools yet; `sessions_spawn` children run OpenClaw tools and can use other agents,
other models, ACP and visible sessions. Follow up through the parent session,
which can use Codex's native collaboration tools. For an admitted native
assignment, OpenClaw's harness observes the child and routes results after the
parent yields. The native foreground parent already receives completion messages, so OpenClaw does not
send another continuation for a result it has consumed. Stored submission and result
receipts are recovery evidence, not permission to adopt a child or deliver to a
replacement parent.

When a native child spawns its own child, Codex delivers that grandchild's result
to the immediate native parent. OpenClaw retires the completed assignment without
another root continuation, including after restart when native lineage can be
verified. Unavailable lineage leaves the assignment pending for later recovery;
native-parent rotation alone does not prove nested delivery.

For native Codex V1 agents, a completed `wait` result also records delivery to
the foreground parent. OpenClaw does not start another continuation for that
same child result after the parent replies.

## Choosing subagent tools

Both subagent surfaces are available by default. Choose the tools your agents need:

- **Codex-only:** deny `sessions_spawn` and `subagents` in the OpenClaw tool policy.
  Codex's native `spawn_agent` stays available.
- **OpenClaw-only:** turn off Codex native multi-agent in your Codex config with
  the same three settings OpenClaw uses for restricted turns: `agents.enabled = false`,
  `features.multi_agent = false` and `features.multi_agent_v2 = false` in
  `config.toml`. `features.multi_agent` alone is not enough: a model can select
  native multi-agent by itself, and `multi_agent_v2` keeps it on when enabled.
  Keep `sessions_spawn` and `subagents` available in the OpenClaw tool policy.
- **Both (default):** keep both surfaces enabled. OpenClaw's `sessions_spawn` is
  needed to delegate to other providers, OpenClaw agents, or Agent Client Protocol
  (ACP) harnesses. Native Codex children cannot run OpenClaw tools.

Denying a session or conversation tool does not disable native delegation.
If you used `tools.deny: ["sessions_spawn"]` to block all delegation, also set
`agents.enabled=false`, `features.multi_agent=false` and `features.multi_agent_v2=false`
in your Codex config.
Hidden OpenClaw children at their configured depth cap still lose native
delegation, regardless of these tool denies.

## Requirements

- The official `@openclaw/codex` plugin installed. Include `codex` in
  `plugins.allow` if your config uses an allowlist.
- Managed Codex app-server `0.160.0` or newer. The plugin ships
  `@openai/codex` `0.179.0` and uses a newer stable `codex` from `PATH` only
  after it passes a version check and an app-server handshake; see
  [Newer installed Codex](/plugins/codex-harness-reference/app-server-transport#newer-installed-codex).
  Explicit custom, remote, and macOS desktop-owned
  app-servers must report a parseable semantic version of `0.149.0` or newer.
  Newer versions continue with a compatibility warning and normal runtime
  validation.
- Node.js on the remote Codex app-server host when `remoteWorkspaceRoot` is set
  and cross-machine workspace attachments must be transferred.
- Codex auth through `openclaw models auth login --provider openai`, an
  app-server account already present in the agent's Codex home, or an
  explicit Codex API-key auth profile.

For auth precedence, environment isolation, custom app-server commands,
model discovery, and the full config field list, see
[Codex harness reference](/plugins/codex-harness-reference).

## Quickstart

Install the official plugin, then sign in with Codex OAuth:

```bash
openclaw plugins install @openclaw/codex
openclaw models auth login --provider openai
```

Enable the `codex` plugin and select an OpenAI agent model:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
      },
    },
  },
  agents: {
    defaults: {
      model: "openai/gpt-6-astra",
    },
  },
}
```

If your config uses `plugins.allow`, add `codex` there too:

```json5
{
  plugins: {
    allow: ["codex"],
    entries: {
      codex: {
        enabled: true,
      },
    },
  },
}
```

Plugin config changes apply automatically in the default hybrid reload mode.
See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).
If a chat already has a
session, run `/new` or `/reset` first so the next turn resolves the harness
from current config.

## Verify Codex runtime

Use `/status` in the chat where you expect Codex. A Codex-backed OpenAI
agent turn shows:

```text
Runtime: OpenAI Codex
```

Then check Codex app-server state:

```text
/codex status
/codex models
/codex binding
```

After installing or updating OpenClaw, explicitly verify the managed package
binary before cutover:

```bash
openclaw doctor --lint --only codex/managed-app-server --json
```

For an effective Codex route using the managed stdio app-server, this
default-disabled check resolves the platform-native executable and requires the
exact Codex version pinned by OpenClaw. It does not execute custom, remote, or
macOS desktop-owned app-servers.

`/status` reports the resolved OpenClaw Fast policy (`on`, `off`, or `auto`)
and the selected runtime. It does not report the upstream service tier actually
honored or returned for a completed request. `/codex binding` reports the
attached native thread and current model settings. `/codex status` reports
app-server connectivity, account, rate limits, MCP servers, and skills.
Neither Codex command is provider-response telemetry. `/codex models` lists
the live Codex app-server catalog for the harness and account. If `/status` is
surprising, see
[Troubleshooting](/plugins/codex-harness/troubleshooting).

## Luna Reserve and credit usage

Ordinary `gpt-5.6-luna` and Luna Reserve (`gpt-reserve`) are separate routes.
Selecting ordinary Luna does not consume Reserve merely because its quota has
capacity. Turning Fast off changes the requested service tier, not the model route.

OpenClaw currently reports the Reserve bucket when Codex returns it, but does not
implement the backend-authorized Reserve transition and recovery flow. Do not
force the hidden Reserve model or treat an unused counter as authorization.
Account and client eligibility remain backend decisions.

After included usage is exhausted, ordinary requests may consume credits under
your account settings. Check the provider’s usage and spending controls before
continuing high-volume automation. Account balances and quota percentages are
not per-request billing receipts; `/status` and `/codex binding` do not establish
the service tier or charge actually applied to a completed request.

## Where each section moved

Every section of the single-page version now lives on this page or on one of the
nine child pages below. The anchors from the single-page version still resolve here.

### Run Codex on another machine

[Run Codex on another machine](/plugins/codex-harness/placement) — Place Codex native execution on a paired device or a cloud worker.

- <a id="run-codex-on-a-paired-device"></a>[Run Codex on a paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device)
- <a id="run-codex-on-a-cloud-worker"></a>[Run Codex on a cloud worker](/plugins/codex-harness/placement#run-codex-on-a-cloud-worker)

### Codex routing and deployment

[Codex routing and deployment](/plugins/codex-harness/routing) — Choose which OpenAI routes select Codex and shape the deployment around them.

- <a id="routing-and-model-selection"></a>[Routing and model selection](/plugins/codex-harness/routing#routing-and-model-selection)
- <a id="deployment-patterns"></a>[Deployment patterns](/plugins/codex-harness/routing#deployment-patterns)
- <a id="basic-codex-deployment"></a>[Basic Codex deployment](/plugins/codex-harness/routing#basic-codex-deployment)
- <a id="mixed-provider-deployment"></a>[Mixed provider deployment](/plugins/codex-harness/routing#mixed-provider-deployment)
- <a id="fail-closed-codex-deployment"></a>[Require Codex for deployment](/plugins/codex-harness/routing#fail-closed-codex-deployment)

### Codex harness configuration

[Codex harness configuration](/plugins/codex-harness/configuration) — Codex harness config map, restricted turns, project instructions, compaction, and long context.

- <a id="configuration"></a>[Configuration](/plugins/codex-harness/configuration#configuration)
- <a id="restricted-turns-and-ring-zero"></a>[Restricted turns and ring zero](/plugins/codex-harness/configuration#restricted-turns-and-ring-zero)
- <a id="project-instructions"></a>[Project instructions](/plugins/codex-harness/configuration#project-instructions)
- <a id="compaction"></a>[Compaction](/plugins/codex-harness/configuration#compaction)
- <a id="direct-api-long-context"></a>[Direct API long context](/plugins/codex-harness/configuration#direct-api-long-context)

### Codex app-server policy

[Codex app-server policy](/plugins/codex-harness/app-server) — App-server transport, approval posture, auth order, and environment isolation.

- <a id="app-server-policy"></a>[App-server policy](/plugins/codex-harness/app-server#app-server-policy)
- <a id="native-approval-audit-evidence"></a>[Native approval audit evidence](/plugins/codex-harness/app-server#native-approval-audit-evidence)
- <a id="auth-order"></a>[Auth order](/plugins/codex-harness/app-server#auth-order)
- <a id="scheduled-app-authority"></a>[Scheduled app authority](/plugins/codex-harness/app-server#scheduled-app-authority)
- <a id="environment-isolation"></a>[Environment isolation](/plugins/codex-harness/app-server#environment-isolation)
- <a id="local-testing-env-overrides"></a>[Local testing env overrides](/plugins/codex-harness/app-server#local-testing-env-overrides)

### Codex plugin config fields

[Codex plugin config fields](/plugins/codex-harness/config-fields) — Top-level and appServer config fields for the Codex plugin.

- <a id="config-fields"></a>[Config fields](/plugins/codex-harness/config-fields#config-fields)

### Codex commands and diagnostics

[Codex commands and diagnostics](/plugins/codex-harness/commands) — The /codex command surface, Fast mode controls, and local thread inspection.

- <a id="commands-and-diagnostics"></a>[Commands and diagnostics](/plugins/codex-harness/commands#commands-and-diagnostics)
- <a id="shared-fast-mode-and-codex-fast-mode"></a>[Shared Fast mode and Codex fast mode](/plugins/codex-harness/commands#shared-fast-mode-and-codex-fast-mode)
- <a id="inspect-codex-threads-locally"></a>[Inspect Codex threads locally](/plugins/codex-harness/commands#inspect-codex-threads-locally)

### Codex runtime behavior

[Codex runtime behavior](/plugins/codex-harness/runtime-behavior) — Dynamic tools, web search, image loading, turn liveness, and runtime boundaries.

- <a id="dynamic-tools-and-web-search"></a>[Dynamic tools and web search](/plugins/codex-harness/runtime-behavior#dynamic-tools-and-web-search)
- <a id="image-loader-ownership"></a>[Image loader ownership](/plugins/codex-harness/runtime-behavior#image-loader-ownership)
- <a id="turn-liveness-and-timeouts"></a>[Turn liveness and timeouts](/plugins/codex-harness/runtime-behavior#turn-liveness-and-timeouts)
- <a id="parallel-chats-and-thread-ownership"></a>[Parallel chats and thread ownership](/plugins/codex-harness/runtime-behavior#parallel-chats-and-thread-ownership)
- <a id="runtime-boundaries"></a>[Runtime boundaries](/plugins/codex-harness/runtime-behavior#runtime-boundaries)

### Native Codex state and features

[Native Codex state and features](/plugins/codex-harness/native-features) — Share native Codex threads, supervise sessions, and enable native plugins and Computer Use.

- <a id="share-threads-with-codex-desktop-and-cli"></a>[Share threads with Codex Desktop and CLI](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli)
- <a id="supervise-codex-sessions"></a>[Supervise Codex sessions](/plugins/codex-harness/native-features#supervise-codex-sessions)
- <a id="native-codex-plugins"></a>[Native Codex plugins](/plugins/codex-harness/native-features#native-codex-plugins)
- <a id="computer-use"></a>[Computer Use](/plugins/codex-harness/native-features#computer-use)

### Codex harness troubleshooting

[Codex harness troubleshooting](/plugins/codex-harness/troubleshooting) — Symptoms and fixes for Codex harness selection, app-server, and memory problems.

- <a id="troubleshooting"></a>[Troubleshooting](/plugins/codex-harness/troubleshooting#troubleshooting)

## Related

- [Codex harness reference](/plugins/codex-harness-reference)
- [Codex harness runtime](/plugins/codex-harness-runtime)
- [Codex supervision](/plugins/codex-supervision)
- [Native Codex plugins](/plugins/codex-native-plugins)
- [Codex Computer Use](/plugins/codex-computer-use)
- [Agent runtimes](/concepts/agent-runtimes)
- [Model providers](/concepts/model-providers)
- [OpenAI provider](/providers/openai)
- [OpenAI Codex help](https://help.openai.com/en/collections/14937394-codex)
- [Agent harness plugins](/plugins/sdk-agent-harness)
- [Copilot SDK harness](/plugins/copilot)
- [Plugin hooks](/plugins/hooks)
- [Diagnostics export](/gateway/diagnostics)
- [Status](/cli/status)
- [Testing](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing-live.md#live-codex-app-server-harness-smoke)
- [ACP agents](/tools/acp-agents) — how ACP agents are configured and bound
- [ACP agents — setup](/tools/acp-agents-setup) — configuring this harness as an ACP agent
