# Apple app database journals

For maintainers. The public page is [Personal data](https://docs.openclaw.ai/reference/database-schemas/personal-data).

## Apple companion delivery journals

Companion Watch chat has separate app-local storage. It does not change the
Gateway control-plane or per-agent database schema, and `openclaw doctor`
does not migrate it. Open the updated iPhone and Watch apps to use the new
delivery protocol. See [Watch voice and chat](https://docs.openclaw.ai/platforms/ios#apple-watch-voice-and-chat)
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

## iOS offline Home and agent selection

The Gateway decides which agents an operator can use. The iOS app caches
its last decision alongside the route, not in a separate preference. The
GRDB migration `client-state-selectable-agent-roster-v15` adds a nullable
`selectable_agent_roster_json` column to `gateway_routing_identity` in
`client-state.sqlite`. There is one versioned value per Gateway. No
transcript or outbox rewrite, index or roster backfill is needed.

- **Confirmed:** selectable IDs belong to the operator profile and pairing.
  An empty list means no agent is eligible, not “use the default”.
- **Connection-local:** if either identifier is missing, the list stays in
  memory. While the app is running, the same verified pairing can still
  switch agents and start a new chat after a disconnect. The row records
  the available pairing context and the Home destination (or no Home),
  not the list. After a cold offline start, the same pairing can reply on
  that established route, but must reconnect before starting a new chat.
- **Retired:** changing accounts invalidates the previous decision. Neither
  Home nor a failed Home message can submit through that route. The user can
  still edit or discard a failed message.

The app writes a fresh decision and its route in one transaction. Forget
removes both with the route. The cache contains no credentials. An unknown
or invalid payload does not grant access. A release row with no payload
keeps the previous routing behavior until a refresh or retirement.

If saving the roster fails, iOS keeps the open draft and blocks sends and
retries until recovery. A rejected or ignored write is an error, not a
reason to replace the route row. If the normal writer cannot retire the
old row either, a per-Gateway pending-retirement flag in preferences
prevents iOS from trusting that stale row on restart. The flag cannot
grant access and contains no agents. A successful save, retirement or
removal clears it. If all storage is unavailable, the in-memory block
cannot guarantee persistence across process loss.

An older build does not enforce these restrictions. Its route update
invalidates an existing decision even when the route fields are unchanged.
On returning to the newer app, connect to refresh the list. A Watch-only
generation update leaves the decision intact. Prefer a forward fix to
deleting or rolling back the database: it also contains drafts and queued
messages. Preserve the whole client database in any backup.
