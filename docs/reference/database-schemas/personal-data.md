---
summary: "Where personal GitHub connections, personal model accounts, Apple companion journals, and native chat drafts live"
read_when:
  - "Checking where per-person credentials and selections are stored"
  - "Understanding Apple companion delivery journals and their migration behaviour"
  - "Changing how the iOS or macOS chat composer keeps unsent drafts"
title: "Per-person and companion storage"
---

## Personal GitHub connections and publication

Personal GitHub connection state uses the existing `secret_store_entries` identity scope, with the primary authenticated profile as `scope_id` and the fixed private name `github-connection`. It is not a generic identity-secret API or a profile preference. One bounded record owns selection, pending device authorization, and refresh recovery. Personal managed CLI credentials use a separate `credentials/github/personal/<opaque-profile-id>` directory, outside older system/agent cleanup roots.

Personal publication uses the lazy, same-version `github_personal_publication_requests` table. It records the requesting profile, selected connection generation and account, immutable target/workspace snapshot, duplicate prevention, and outcome; it contains no tokens. Reading status does not create the table. Existing system and agent requests remain in their original table.

Local shared and personal publication records use the first-use `github_publication_session_lifecycles` companion table to bind each request to its admitted session lifecycle revision. The key is the publication kind and request ID; the binding commits in the same transaction as the request. An explicit `NULL` records that the session had no revision at admission. A missing binding cannot authorize unfinished publication and is never filled from the current session. Terminal receipt history remains readable.

The companion table leaves both existing local request-table definitions and their receipt digests unchanged. State schema 18 adds `requester_authority_json` to this companion and to repository publication receipts so shared requests retain their original requesting authority. Historical rows stay unbound; terminal receipts remain readable. These optional tables require a version bump because shipped schema validators reject additional columns even when nullable. See [state schema 18](/reference/database-schemas/state-schema-history#state-schema-18) for migration and rollback.

Some publication columns are retained but no longer drive behavior. Current builds write `NULL` to `source_index_tree` in the shared and repository request tables, and write `NULL` to `last_effect` and `effect_state` in the repository and personal tables without reading them. The personal table's required `source_index_tree` stores the accepted workspace tree so its receipt digest stays valid. Existing values are left in place. Dropping these columns needs a table rebuild that shipped schema validators reject, so the drop waits for a later reader floor.

Older builds ignore both the personal request table and identity-scoped credential rows instead of executing a personal request as System. Re-upgrade still enforces original authorization expiry. Unfinished personal publication requires fresh confirmation by the same authenticated owner after a Gateway restart; remote-result reconciliation reuses the original request markers.

Disconnect removes usable local credentials and retains a secret-free disconnected selection to fence stale work. Profile merges preserve target state, including an explicit disconnection; a source connection transfers only when the target has no state, with new selection authority. Credentials stranded by a profile merge performed on an older build require reconnect, not runtime adoption through aliases.

Personal publication receipts remain for the logical session's lifetime. Archive/reset preserves receipts and invalidates incompatible unfinished work. An already-dispatched GitHub operation can still record its observed result, without gaining authority for another operation. Permanent session deletion fences execution and removes its personal receipts and lifecycle bindings. There is no time-based expiry for duplicate prevention, and deleting local state does not undo an already-created GitHub commit or pull request.

See the accepted [personal GitHub ownership and publication design](https://github.com/openclaw/openclaw/issues/133590) and the operator-facing [GitHub connections guide](/concepts/user-model#github-connections).

## Personal model accounts

Personal model accounts use the existing `secret_store_entries` identity scope, keyed by the primary Gateway profile. A versioned `model-accounts` record owns provider selections, while each `model-account:<profile-id>` record owns one inline OAuth or token credential and its usage state. Each record retains the existing 64 KiB secret-store limit; connecting more accounts or merging profiles does not combine credentials under one size limit. This adds no table, column, index, or schema version. Generic secret-list/read methods and profile preferences do not expose these records.

The credential and its selected link commit in one synchronous transaction after the Gateway revalidates the initiating authorization. Runtime loads only an explicitly selected credential and routes refresh and usage updates to that same owner. Shared and agent-local auth saves exclude the reserved personal-profile namespace, including runtime snapshots and CLI mirrors.

The shared-state reader loads default links through their current one-hop owner in one statement, without a separate read transaction. It loads selected personal credentials with one batched query. One-hop profile merges keep existing credential IDs usable, while missing merge targets and unflattened merge chains never supply credentials. Gateway skill-authoring role and requester checks consume the profile owner's committed catalog, including its write receipts, without reading SQLite on the main thread.

Unlink records an explicit disconnected selection and retains credentials used by existing session pins. A verified identity merge transfers only the live source's records, preserving the target's selections and disconnections while retaining old credential IDs for pinned sessions. Credentials stranded on an alias by an older build are not adopted at runtime. A compatible downgrade leaves private records outside the older shared-account pool; re-upgrade can use retained records, while accounts stranded by older identity merges need reconnecting.

See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts) for connection, cancellation, session billing, and unlink behavior.

## Apple companion delivery journals

Companion Watch chat has separate app-local storage. It does not change the
Gateway control-plane or per-agent database schema, and `openclaw doctor`
does not migrate it. Open the updated iPhone and Watch apps to use the new
delivery protocol. See [Watch voice and chat](/platforms/ios#apple-watch-voice-and-chat)
for delivery statuses and recovery.

The iPhone's existing `client-state.sqlite` owns `watch_message_journal`.
The named GRDB migration `client-state-watch-message-journal-v9` adds that table
and a nullable `watch_route_generation TEXT` column to
`gateway_routing_identity`. The generation changes after Forget and re-pairing;
a late callback or queued command from the old pairing cannot become new work.
Admission, accepted run identity and terminal receipt state share one journal
owner, separate from the general chat outbox.
The journal's nullable `command_fingerprint BLOB` stores SHA-256 of each
admitted command's normalized serialized bytes. Dismiss preserves this hash, so reusing an
ID with changed content or submission time cannot return the original result
after its command text is cleared. The hash expires with the row or is removed
by Forget; legacy imports have no command fingerprint.
The migration is registered by shared Apple client storage, so the Mac client
also sees the additive schema; it does not process companion Watch delivery.

The additive `client-state-watch-message-legacy-receipts-v1` migration creates
`watch_message_legacy_imports`. It stores SHA-256 hashes of exact legacy command
IDs and imported content, never the text or Gateway ID. A nullable content hash
records the older app's ID-only recent-message suppression policy; it is not
proof of a matching body or successful execution.

The iPhone reconciles a snapshot of both Watch preference blobs in one SQLite
transaction. Ordinary
unsent text becomes a **Needs review** row. Disputed text and unseen text from a
forgotten connection get separate local UUIDs. These rows have no command,
Gateway ID, route generation or expiry. Their `legacyRecovery` kind carries the
Gateway ID hash when known, so a pending Forget can finish without deleting them.

Each distinct recovered body has a `held:<ID hash>:<content hash>` receipt
that survives Discard and Forget. At the first dispute, a saved legacy original
moves to a local UUID. Its former ID holds a text-free tombstone with no expiry,
linked to the original. Released readers keep that reservation past their
48-hour duplicate window. Replaying a matching body and recent ID leaves the
original intact. Discard or Forget removes the original and reservation together.
If an older reader discards the original, the current journal clears its orphaned
reservation on the next import.

After committing the snapshot, the iPhone rechecks both preference blobs,
clears the executable queue and old reply links, and retains the August reader’s
recent IDs. v2026.12.7 clears both blobs on import, so a subsequent downgrade to
v2026.8.2 loses those IDs.

Forget imports the queue and stages removal before clearing Access. A failed
Access cleanup cancels the stage. Bootstrap pairing keeps its preparation in
memory. The Watch keeps new commands for retry during preparation. Previously
admitted commands can still receive their saved receipts. If the app stops
before commit, queued work and drafts survive even when the connection has
yet to be registered. The commit records the removal,
clears the old route, and preserves the disputed original and its reserved ID
in one SQLite transaction. If an erasure encounters a late legacy queue, the
iPhone requests import immediately and retries cleanup after import commits.
This also runs on startup without a paired Watch or a Gateway connection.
Full onboarding reset clears both preference keys and the client databases.

New commands and their reply replay instead have
an immutable 48-hour deadline. Dismiss hides a completed card without changing
its receipt, acknowledgment state or deadline; active deliveries cannot be
discarded or dismissed.
Expired copies are pruned when delivery state is next used, including opening
the phone's delivery list. An idle or suspended app does not promise immediate
wall-clock erasure.

The Watch owns its outbound commands and received results in its own SQLite
journal. A 90-second speech timeout does not remove this delivery state or
cancel the remote run. Both apps commit before issuing their application-level
admission or terminal receipt. A permanent rejection is explicitly not an
admission and creates no phone journal row. If dispatch became ambiguous before an accepted run was recorded,
recovery reports uncertainty rather than automatically executing the message
again. The phone retains its current WAL policy: this is app-termination
recovery, not a claim of power-loss durability.

Forget removes phone journal rows in the existing irreversible removal
transaction, including rows imported without a routing parent. The phone first
accounts for retained legacy source and refuses removal if that cannot be done
safely. The additive
schema leaves the old reader's explicit routing updates intact, and a deletion
trigger keeps its Forget path effective after downgrade. An older app cannot
offer the new receipt protocol. Do not remove migration markers or reset
`client-state.sqlite` to downgrade: that file also contains other user-owned
client state.

The [accepted design](https://github.com/openclaw/openclaw/issues/136617) records
the schema, migration, ownership, retention and validation boundaries.

## Native chat composer drafts

The iOS and macOS chat composer keeps each session's unsent text and
attachments in the same `client-state.sqlite`, so a draft survives app restart,
termination and crash. The additive GRDB migration
`client-state-composer-drafts-v11` creates two STRICT tables:

- `composer_drafts`: one row per `(gateway_id, draft_key)` with `text`, the
  composer `revision` at the last save, and `updated_at`.
- `composer_draft_attachments`: `(gateway_id, draft_key, position)` rows with
  `type`, `mime_type`, `file_name`, the `payload` bytes and an optional
  `duration_seconds`, deleted with their draft.

The draft key is the agent-qualified session key. A draft is not read or
written until the agent, and for `main`/`global` the Gateway routing contract,
is known; text typed earlier is appended to the stored draft when it loads, and
until then it stays in memory, including across session switches.
Text saves wait for a short typing pause and never rewrite attachment blobs;
iOS saves immediately when the app moves to the background and macOS before it
quits. Attachments are written as they are added or removed. If a save fails,
the text stays in memory, including across session switches, and the next save
retries it; an attachment that could not be saved keeps the chat from switching
until it is saved, sent or removed. Sending clears the draft:
a queued send clears it in the same transaction that queues the message, and
a live send clears it immediately. Two windows editing one session's draft
keep the last write.

A draft holds at most 40 MB of attachments, the same limit as one queued
message. Drafts on one Gateway share 50 MB: adding an attachment over that
budget first removes the attachments, never the text, of the least recently
updated other drafts. Drafts have no timed expiry. A draft whose key becomes
unreachable, for example after its agent is removed, stays until Gateway
Forget.

Forget deletes the Gateway's drafts in its existing irreversible removal
transaction. The `composer_drafts_forget` trigger deletes them when an older
app build runs Forget, since that build does not know these tables. Older
builds otherwise ignore the tables. The Share extension and the Watch do not
use composer drafts.

## Apple OpenClaw ID node enrollment

The shared Apple node adapter owns an app-private database at
`URL.applicationSupportDirectory/OpenClaw/node-enrollment.sqlite`. On macOS this
is the app's Application Support directory (normally
`~/Library/Application Support/OpenClaw/node-enrollment.sqlite`); on iOS it is
inside the app's sandbox. Tests supply an isolated URL. This file uses
`OpenClawNativeStateSQLite`, not the TypeScript-owned Gateway database or the
separate client-credential format: node enrollment has its own app lifecycle and
contains no client/operator credentials.

The named initialization `apple-node-enrollments-v2` creates two STRICT tables
and sets `PRAGMA user_version = 2` atomically in an empty database. Version 1
upgrades in one transaction, preserving existing pins and enrollments. Its binding
Gateway key is recovered from the snapshot key only when both binding sequences
match; otherwise it remains unknown until a binding is verified. An unrecognized
database, a different version, or an incompatible schema is refused unchanged.
The shared `openclaw_id_node_targets` table has these columns:

- `hostname TEXT NOT NULL PRIMARY KEY`
- `claw_id TEXT NOT NULL`, `root_fingerprint TEXT NOT NULL`
- `binding_sequence INTEGER NOT NULL`, nullable `binding_gateway_key TEXT`
- `snapshot_sequence INTEGER NOT NULL`, `snapshot_issued_at INTEGER NOT NULL`
- `snapshot_binding_sequence INTEGER NOT NULL`, nullable `snapshot_gateway_key TEXT`

The `openclaw_id_node_enrollments` table contains non-null `TEXT` columns:
`hostname`, `enrollment_id`, `discovery_origin`, `relay_url`, `server_key`,
`peer_key`, and `evidence_json`. Its primary key is `(hostname, enrollment_id)`.
Restart reads use the adapter's enrollment identity, so another enrollment on the
same host cannot replace the identity selected by the app.

Binding pin, snapshot binding retirement, and newest membership `(sequence,
issued_at)` are independent retained facts. Verified nonfuture observations merge
inside an immediate transaction even when the refresh refuses a connection.
A verified root-signed binding advances the pin even when its snapshot is invalid
or future-dated; those refused snapshots do not advance snapshot state.
Target commits validate against the current row, not a prior read. Cancellation,
revoked attempt authority, and persistence failure never yield a dial target.
`synchronous = FULL` retains the SQLite power-loss durability contract. There is
no timed pruning of trust pins or high-water marks. A verified owner reset stops
old access without adopting the new root. Only explicit enrollment, anchored by
a new kit, handoff, or invitation and the verified signed succession from the
current pin, replaces that hostname’s trust and retires its old restart rows.

`enrollment_id` selects a dedicated `ai.openclaw.node-enrollment` Keychain item.
The node key W is generated separately per enrollment identity, including on iOS;
it is never the phone's client/operator key. It stays in a non-synchronizing,
`AfterFirstUnlockThisDeviceOnly` Keychain item, never in SQLite or config.

Reopen restores refresh inputs, not dialing authority. With the retained W,
`OpenClawIDNodeEnrollmentClient.refresh` sends a signed descriptor GET without a
new invite or redemption POST. The shared verifier checks fresh signed descriptor
and membership evidence against the retained pins/high-water marks and persists
stronger evidence before returning a target. Saved evidence and routes cannot
bypass that verification. These are library capabilities; app/controller wiring,
device runtime, and the user-facing enrollment flow remain separate work.
