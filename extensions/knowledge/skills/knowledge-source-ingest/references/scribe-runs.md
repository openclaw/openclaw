# Scribe runs

The scribe's prompt checks access, sets up any automation and lists its
settings; this is only the work. Do not ask questions. Read Slack only through
the Slack plugin's `message` tool actions `channel-list` and `read`. Never send,
react, edit, pin or change anything in Slack. Read Gmail only through
`scripts/gmail-read.mjs`. Never run `composio` yourself, and never send, draft,
label, archive or delete mail. Read Notion only with the `notion-get-self`,
`notion-get-tool-access`, `notion-search` and `notion-fetch` tools of the
Notion connection the prompt names (the Notion plugin's, unless it names
another); never create, edit, move, comment on or delete anything in Notion.

Progress lives in `knowledge_scribe_checkpoint`, not in the vault: one entry
per source item, under the scribe's ID (`slack`, `mail` or `notion`). `record` an entry
only after the outcome it states is final; `read` with a key prefix to see one
kind or one source at a time, following `next`. Dates are `YYYY-MM-DD` in the
owner's time zone. Pass the prompt's IANA time zone as `timezone` on every
checkpoint read and record so expiry follows that calendar day, not UTC.
Entries record outcomes only: never resume notes, plans or
instructions for a later run.

**Earlier Slack or Mail checkpoint page.** When a `read` with prefix `meta` returns nothing
and the vault has the note page the scribe's section names, import it once:
`record` each of its lines as the entry below that carries the same values,
100 per call, then `meta` last. Skip lines the format below would already have
dropped. Leave the page unchanged; it is no longer read or written.

## Learn from Slack

Read Slack with the bot token by default. Use the user token or read direct messages only when the owner opts in. Name the token on every call: omitting `readAs` selects the user token whenever one is configured.

The prompt names how far back to start (today, or the last 7 or 30 days, in the
owner's time zone), whether the Slack user token may be used, and whether
direct messages and group DMs are included.

**Working files.** The Slack captures and generated files hold the owner's
messages. Before step 1, make a private folder with `mktemp -d` and run every
generated command from inside it. `knowledge_attach_file` reads only inside
the agent workspace, so the run's manifest goes in a second folder made there
with `mktemp -d .knowledge-slack.XXXXXX`; first remove any `.knowledge-slack.*`
folder in the workspace that is more than two hours old (left by a run that
was killed). When the run ends, whether it finished, stopped early or failed,
remove both folders with `rm -rf`. Call this skill's `scripts/` by their full
path. In a sandboxed session `knowledge_attach_file` is refused: retain with
`knowledge_attach` instead ([sources](sources.md)).

1. **Plugin.** Tool search for the `message` tool and check that the Slack
   channel offers the `read` and `channel-list` actions. If `read` is missing,
   or Slack says no account is configured or running, stop with
   `Scribe status: failed — the Slack plugin has no connected account`. If
   only `channel-list` is missing, stop with
   `Scribe status: failed — Slack channel listing is off (the channels.slack.actions.channelInfo setting)`.
2. **Checkpoint.** Scribe `slack`, entries:
   - `meta`: `{start}`, the start date the prompt set on the first run.
     Record it on the first run. The earlier page was
     `Knowledge scribe checkpoint · Learn from Slack`.
   - `channel/<channel id>`: `{finished, newest}`, the date the channel was
     last finished and the newest message `ts` ingested (omit `newest` when
     none was).
   - `thread/<channel id>/<root ts>`: `{newest, read}`, the newest reply `ts`
     ingested and the date the thread was last read, with `expiresAt` 90 days
     after that newest reply. When a root is deferred unread, record a
     placeholder with `read` set to today, no `newest` value and no
     `expiresAt`, so the next run revisits it as read longest ago. Only threads
     with at least one reply.

   Read `channel/` once per run, and a channel's `thread/<channel id>/` when
   you read that channel.

3. **Channels.** Every `channel-list` and `read` call passes `output: "file"`
   and `readAs` explicitly; never omit `readAs`, since the default reads with
   the user token whenever one is configured. The tool saves the complete
   JSON result and returns its `path` and `bytes`. Read channel IDs, workspace
   identity and pagination from that file, never from a reconstructed copy.
   If file output is unavailable or a capture cannot be read, stop with
   `Scribe status: failed — Slack source capture is unavailable` before
   creating manifests, uploading attachments or advancing checkpoints.
   Run every `channel-list` and `read` call in this run itself. Hidden helper
   sub-agents lose the `message` tool and cannot read Slack.
   Call `channel-list` with `limit: 200` and, while the captured result has
   `nextPageToken`, again with it as `pageToken`. A page can be
   short or empty and still have a `nextPageToken`. Archived conversations are
   left out (don't pass `includeArchived`).
   - With `readAs: "bot"`: every channel the bot is a member of. Read these
     with `readAs: "bot"`. If that call says the account has no bot token
     (an account that posts as the user): with the user-token setting on, go
     on with the `readAs: "user"` listing and reads below only; with it off,
     stop with
     `Scribe status: failed — the Slack account has no bot token; turn on the user-token setting to read as the user`.
   - Only when the settings allow the user token: also list with
     `readAs: "user"`. If that call says no user token is configured, go on
     with the bot's channels only. Read channels found only in this listing
     with `readAs: "user"`. Without the setting, never list or read with
     `readAs: "user"`, and never read a channel the bot is not a member of.
   - Only when the settings include direct messages: pass
     `types: ["public_channel", "private_channel", "im", "mpim"]` to the
     listings above. Read each DM with the `readAs` of the listing that
     returned it. Omit every `im` entry whose `userId` is `USLACKBOT` before
     ordering or reading; neither token can read that Slackbot DM. Otherwise
     keep the default types (channels only).

   Each listing's top-level `teamId` is the workspace of its channel IDs; the
   source key is `slack:<teamId>/<channel id>`.

4. **Order.** A channel without an entry counts as the oldest, so a
   newly joined channel goes first; then channels by the date they were last
   finished, oldest first. Every channel gets its turn across runs.
5. **Read.** Pass `output: "file"` and the channel's `readAs` from step 3
   on every call. Inspect the captured JSON programmatically for pagination
   and thread roots; preserve the file unchanged for normalization.
   - **History.** `read` with `after` set to 3 days before the channel's newest
     ingested `ts` (never before `start`), or for a new channel to midnight of
     `start` in the owner's time zone (ISO 8601 with its offset). The 3-day
     overlap re-reads recent messages so edits are reconciled; an edit to a
     message older than that is not. A page holds the newest messages first:
     while `hasMore` is true, `read` again with `before` set to the oldest `ts`
     received.
   - **Threads.** Slack history does not show an old root again when it gets a
     new reply, so threads are read by root. Read every thread whose root is in
     the history read, has `reply_count` above 0, and already has an ingested
     entry with a `newest` reply; every thread with an ingested entry whose
     newest reply is less than 14 days old; and up to 10 more threads with
     ingested entries, those read longest ago. Roots without an ingested entry
     are bounded to 10 per run on every run, not only a channel's first read:
     new roots in the history read and unread-root placeholders from earlier
     runs share that limit. Read at most 10 of them, those read longest ago
     first (a root with no entry counts as never read), and record an
     unread-root placeholder for every root left for later runs, as described
     in step 2. The channel may be published and finished while those roots
     remain outstanding.
     `read` with `threadId` set
     to the root `ts` and `after` set to 3 days before its newest ingested
     reply (or the root `ts` for a new thread). Replies come oldest first: while
     `hasMore` is true, `read` again with `after` set to the newest reply
     received. A reply to a thread that has no entry (quiet for 90 days, or
     older than `start`) is not seen.

   Use each returned file directly; never transcribe or regenerate message
   JSON from tool display text, and never invent timestamps or pagination.
   A channel whose reads hold nothing newer than its
   entry gets its finished date and does not count toward the run's
   channels.

6. **Normalize.** Run `scripts/slack-read-normalize.mjs` with each captured
   `read` file as an `--input`, with `--team` set to the listing's `teamId` and
   `--channel`. Item IDs are `<channel>/<ts>`. Authors and mentioned users are
   named only from what `read` returned (author profile, bot name or
   `userProfiles`), otherwise by their stable Slack user ID; never look names
   up with another action. Write a mentioned user by the name the transcript
   shows, not as `<@U…>`. Run
   `scripts/chat-transcript.mjs` with the source key for a line-stable
   transcript.
7. **Snapshot and plan.** Follow steps 1, 3 and 4 of the procedure: find the
   canonical source page and prior snapshots by `slack:<team>/<channel>`, run
   `scripts/source-manifest.mjs snapshot` over the normalized JSONL for the
   interval read (`--completeness partial`), write the manifest into the
   workspace folder, and `plan` it against overlapping prior manifests. Learn
   from Slack snapshots are always
   `partial`: thread reads start at different points than the history read,
   and replies under roots without an entry are never read, so Slack
   reads can't prove a message is gone. A missing message is never treated as
   deleted.
8. **Ingest.** Run step 5 of the procedure: ingest the substantive
   discussions (decisions, commitments, plans, project news, introductions)
   through `knowledge-ingest`, with `knowledge-entities` for the people,
   companies, projects and concepts in them. Greetings, reactions, bot noise
   and chatter carry nothing to save. Publish and verify (steps 6 and 7) before
   the channel counts as done.
9. **Record.** Only after the channel's ingestion is published and verified,
   `record` the thread entries read and unread-root placeholders, then its
   channel entry (today's date, the newest `ts`) last, so an interrupted run
   never advances a channel past threads it did not save. A channel whose read
   failed for any reason other than the omitted Slackbot DM keeps its old
   entries and is not marked finished, so the next run retries it. Do not treat
   `channel_not_found` or `not_in_channel` on another conversation as
   completed. A channel you start, you finish:
   reading or digesting it is not a stopping point. A scheduled run's message
   sets how many channels with new messages it ingests; without one, ingest
   every channel. That number is a target, not a limit: compaction keeps what
   you published, so a long run is no reason to stop early.
10. Count channels read and left for a later run, messages read, discussions
    ingested, and pages and claims written. The status line gives counts only:
    never a channel name, author or message text. Remove both working folders
    before writing the status line.

## Learn from Mail

The owner decided that this scribe reads Gmail through Composio, and that a
decision model decides which threads are ingested. Its extraction follows
gbrain's open loops: what the owner promised, and who is waiting on whom.

The prompt names how far back to start (today, or the last 7 or 30 days, in the
owner's time zone) and whether threads with mail the owner sent are listed too.

The working files below hold the owner's mail. Before step 1, make a private
folder with `mktemp -d` and run every command of the run from inside it, so
the relative paths below land there. `gmail-read.mjs` also tells the Composio
CLI to save its large answers under `.composio` in that folder.
Call this skill's `scripts/` by their full path from the skill's directory.
When the run ends, whether it finished, stopped early or failed, remove that
folder with `rm -rf`. Never leave copies of mail anywhere else.

1. **Connection.** Run `node scripts/gmail-read.mjs check`. It prints
   `{"ok": true, "account": "<address>"}`, or `{"ok": false, "problem", "detail"}`.
   Stop on a failure, with the status line its problem names:
   - `cli-missing`: `Scribe status: failed — the Composio CLI is not installed on the Gateway host`
   - `signed-out`: `Scribe status: failed — the Composio CLI is not signed in (composio login)`
   - `gmail-not-linked`: `Scribe status: failed — Gmail is not linked in Composio (composio link gmail)`
   - `temporary` or `gmail-error`: `Scribe status: failed — Gmail could not be read through Composio`

   Run every `gmail-read.mjs` command the same way, and stop the same way when
   one fails. When several Gmail accounts are linked, Composio asks for one:
   that is a `gmail-error` to report, not one to choose for the owner.

2. **Checkpoint.** Scribe `mail`, entries:
   - `meta`: `{start, account, listedThrough}`: the start date the prompt set,
     the checked account and the RFC 3339 time the listing last finished.
     Record it on the first run without `listedThrough`. The earlier page was
     `Knowledge scribe checkpoint · Learn from Mail`.
   - `thread/<thread id>`: `{history, messages, newest, outcome}`: the history
     ID, the messages digest, the newest message's date and `ingested` or
     `skipped (<reason>)`, with `expiresAt` 90 days after that newest date.

   If `account` names another address than the check printed, stop with
   `Scribe status: failed — the Gmail account linked in Composio changed`.

3. **List.** Note the time, then run
   `node scripts/gmail-read.mjs list --after <epoch seconds> [--sent] --output list.json`,
   with `--sent` when the settings list sent mail. Start one day before
   `listedThrough`, or at midnight of `start` in the owner's time zone when
   there is none; never before `start`. The script leaves out promotions,
   social and forums mail, chats and drafts, and returns threads oldest change
   first. `read` the listed threads' entries by `keys`, 100 at a time. A
   thread whose entry has the same history ID is unchanged: leave it.
4. **Fetch.** Work through the other threads in that order, in batches of up
   to 20: fetch, prefilter and triage a batch (steps 4 to 6), ingest the
   threads it picked (step 7), then take the next batch. Fetch with
   `node scripts/gmail-read.mjs threads --id <thread id> ... --output-dir threads`. Then run
   `node scripts/gmail-normalize.mjs triage --account <address> --input threads/<id>.json ...`.
   A thread whose `messages_digest` is the one on its entry holds the
   same messages and only changed labels (it was read, starred or archived):
   update its history ID and keep its outcome. Any other digest means a message
   was added or deleted: triage it again, and ingest an `ingested` thread again
   whatever the triage says, so the manifest plan reconciles the change.
   After a MIME decoding error, the normalizer can use readable Composio
   `messageText` or an unambiguous HTML alternative for the full body. It never
   substitutes a preview or snippet after a decoding error. If no usable full
   body is available, `messages` refuses the incomplete export and `triage`
   emits an `error` row for that thread. The triage command still prints the
   readable threads and exits non-zero. Leave that thread's entry unchanged so
   a later run retries it, name it in the run report as
   `failed (undecodable)`, and carry on with the readable rows: one bad thread
   does not stop the batch ([#208280](https://github.com/openclaw/openclaw/issues/208280)).
   This is unlike a `gmail-read.mjs` failure, which stops the run.
5. **Prefilter.** A triage row with a `prefilter` reason (`list-mail`,
   `automated-sender`, `bulk-category`, `calendar-notice`, `spam-or-trash` or
   `no-mail`) is skipped with that reason, without reading it further. The
   prefilter keeps every thread the owner wrote in, whatever its labels.
6. **Triage.** For each remaining row, call `decision_evaluate` with the row's
   `decision` object unchanged. Its `ingest` answer decides: an explicit
   `answer` of `true`, or a `probabilityTrue` of at least 0.5 without one,
   means ingest; otherwise skip with the `kind` choice as the reason (for
   example `skipped (routine)`). When the agent has no `decision_evaluate`
   tool, or the result is unavailable, an error or an abstention (`null`),
   decide yourself from the same state and criteria, and write the reason as
   `skipped (rubric: <kind>)`. Never send the thread anywhere else to decide.
   Record each skipped thread's entry as soon as it is decided.
7. **Ingest.** Oldest first, one thread at a time:
   1. Run `node scripts/gmail-normalize.mjs messages --account <address> --input threads/<id>.json --output messages.jsonl`.
      Its stderr names the source key `gmail:<address>/<thread id>` and the
      thread's Gmail link. Run `scripts/chat-transcript.mjs` over it with
      `--channel "Email: <subject>"` and the source key for a line-stable
      transcript.
   2. Follow steps 1, 3 and 4 of the procedure: find the canonical source page
      and prior snapshots by the source key, run
      `scripts/source-manifest.mjs snapshot` (`--provider gmail`,
      `--completeness complete`, coverage from the first message to the time
      the thread was fetched), and `plan` it against prior manifests. A thread
      read is the whole thread, drafts left out, so a message missing from a
      later read was deleted in Gmail; that is observed source state, not a
      reason to erase Knowledge. Keep the Gmail link on the canonical source
      page.
   3. Run step 5 of the procedure through `knowledge-ingest`, with
      `knowledge-entities` for the people, companies and projects. Resolve
      each sender and recipient who matters by the `email:<address>` alias
      first ([identity](identity.md)); add the alias to a person page you
      create or confirm. The account address is the owner. Never write an email
      address in page prose.
   4. Save the thread's decisions and commitments in both directions: what the
      owner promised or asked for, and who is waiting on the owner (or on
      whom the owner waits), each with the counterparty, the date and any due
      date, as `commitment` or `decision` claims on the most specific page.
      A question addressed to the owner that their newest message did not
      answer is someone waiting on the owner. Quoted text, signatures and
      newsletters carry nothing to save.
   5. Publish and verify (steps 6 and 7) before the thread counts as done, then
      record its entry `ingested`.

   A thread you start, you finish: reading or digesting it is not a stopping
   point. A thread whose ingestion fails keeps its old entry (or none), so the
   next run reads it again. A scheduled run's message sets how many threads it
   ingests and the most it triages; without one, triage and ingest every
   listed thread. The ingest number is a target, not a limit: compaction keeps
   what you published, so a long run is no reason to stop early.

8. **Record.** When every listed thread has an entry, record `meta` with
   `listedThrough` set to the time noted in step 3. A run that left
   threads for later keeps the old value, so the next run lists them again.
9. Count threads listed, left out by the prefilter, triaged, skipped, ingested
   and left for a later run, and pages and claims written. The status line
   gives counts only: never a subject, sender, address or message text.
   Remove the run's working folder before writing it.

## Learn from Notion

The owner decided that this scribe reads Notion through one Notion
connection, which belongs to the whole Gateway and not to one person, and that
it never switches to another set of pages on its own: the settings name the
connection and the pages, and a run that cannot list them stops and says why.

The prompt names the Notion connection in the settings line
`Notion connection: the MCP server named <name> (…)`: the MCP server whose
tools this run uses. `<name>` ends at the first space, or before the full
stop that ends the line. A message without that line reads `notion`.
Read only with four tools of that server: `notion-get-self`,
`notion-get-tool-access`, `notion-search` and `notion-fetch`.
With Code Mode off, discover the tools and match `<name>` exactly, including
case, against their raw `mcp.serverName`; require `mcp.operation: tool` and
one of those four raw `mcp.toolName` values. Invoke each tool using its
advertised invocation name, not a name constructed from `<name>`.
A callable prefix or `mcp.safeServerName` is not a connection identity:
`notion.work` and `notion-work` can become `notion-work` and
`notion-work-2`, so a matching prefix can belong to the wrong account.
A harness prefix does not establish identity either. If discovery does not
expose the raw server identity, stop before any Notion call or checkpoint
creation with
`Scribe status: failed — the raw Notion connection <name> could not be verified; check the Gateway's Notion connection and tool discovery, then run the scribe again (Run now, or Start again… for a once scribe)`.
With Code Mode the tools are not listed under those invocation names:
discovery shows each MCP server under an identifier (`MCP.<identifier>.<tool>`)
with its `serverName`. Match exactly `<name>` only among Gateway-backed
servers: use the MCP namespace list in the prompt, where node-backed server
identifiers are labeled `(node: …)`. Discovery's `serverName` and API headers
alone do not establish Gateway provenance: they omit the node metadata.
Exclude every node-backed server, even when its `serverName` is `<name>`.
Require one unambiguous Gateway-backed server before calling any Notion tool
or creating the checkpoint. If provenance is unavailable or the match is
ambiguous, stop with
`Scribe status: failed — the Gateway Notion connection <name> could not be distinguished from other connections; check the Gateway's Notion connection and run the scribe again (Run now, or Start again… for a once scribe)`.
Use only that server's tools whose MCP tool name is one of the four; never match by
the identifier, which can differ from the server name. Never accept a near
match of the raw server name or infer identity from an invocation prefix.
Never call another Notion tool. A Gateway can have several Notion servers: never read through
one the settings do not name, even when its tools are listed.

The prompt names which pages (`edited`: pages the owner edited; `created`:
pages the owner created) and how far back to start (today, or the last 7 or
30 days, in the owner's time zone).

**Working files.** The results hold the owner's pages. Before step 1, make a
private folder with `mktemp -d` and save every search and fetch result there.
`knowledge_attach_file` reads only inside the agent workspace, so sanitized
documents and the run's manifest go in a second folder made there with
`mktemp -d .knowledge-notion.XXXXXX`; first remove any `.knowledge-notion.*`
folder in the workspace that is more than two hours old (left by a run that
was killed). When the run ends, whether it finished, stopped early or failed,
remove both folders with `rm -rf`. Call this skill's `scripts/` by their full
path. In a sandboxed session `knowledge_attach_file` is refused: retain with
`knowledge_attach` instead ([sources](sources.md)).

**Saving a result.** Save each `notion-search` and `notion-fetch` result
exactly as returned, by the first of these that applies:

- With Code Mode, write it from the program: pass `JSON.stringify` of the
  tool's result to the file tool, without printing it.
- When the harness saved the result to a file instead of showing it, copy that
  file.
- Otherwise write the result's text unchanged, including its
  `structuredContent:` line and the complete outer Tool Search security frame, when present.
  The normalizer removes that transport frame, not the security boundary on the content.
  If output is cut, read the full spill file and save that complete text instead;
  a partial frame or omission notice is an incomplete copy, not a successful listing. When the call failed, write the error
  text you were shown the same way: the script reads it as Notion's answer.

Never shorten, summarize or reformat a result; the script refuses a page copy
that is cut short.

1. **Connection.** Tool search for the tools of the connection the prompt
   names. If no tool of that server is found (as above), or `notion-get-self`,
   `notion-search` or `notion-fetch` is not among them (a connection added by
   hand can have a tool filter that leaves one out), or a call says the
   account is not connected, stop with
   `Scribe status: failed — the Notion connection <name> is not connected or does not offer notion-get-self, notion-search and notion-fetch`.
   Call `notion-get-self` and note `workspace.id` and the ID of the signed-in
   Notion user it returns. If the connection does not
   offer `notion-get-tool-access`, skip the rest of this step: the plan is
   then checked by step 3 alone, from the search notices and the script.
   Otherwise call `notion-get-tool-access` with `{"tool_names": ["search"]}`.
   For `edited` pages, if `current_tool_access.search.restricted_parameters`
   has the key `filters.edited_by_user_ids` or
   `filters.last_edited_date_range`, stop with the plan status line of step 3.
   (Check the keys: the tool's `status` reads `available` on every plan.) A
   missing tool or entry is not a stop: step 3 checks again.
2. **Checkpoint.** Use `knowledge_scribe_checkpoint` with `scribe: "notion"`
   and the prompt's `timezone` on every call. Do not create or edit a Knowledge
   note for progress. Compute `connectionKey` once as the lowercase hexadecimal
   SHA-256 of the exact UTF-8 connection name from the prompt, without a newline
   or case folding. Use a program, not a model-written hash. For example, with
   the exact name in the shell variable `name`:

   ```bash
   node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1], "utf8").digest("hex"))' -- "$name"
   ```

   Use this digest, not the raw name, in every key and prefix below. This keeps
   names containing `/` or `~` separate and within the checkpoint key limits.
   Keep the actual connection name in metadata for identity and error messages:
   - `meta/<connectionKey>`: `{start, connection, workspace, user, coverage}`, plus
     `editedThrough`, `followedFrom` and `reportedDays` when known. `start`
     is the first run's start date, not a date recalculated on later runs.
     `followedFrom` applies only to `created` coverage; an absent `reportedDays`
     means its narrowed coverage has not been reported yet.
   - `page/<connectionKey>/<page id>`: `{edited, outcome}`, plus `tries` for a failure.
     `edited` is the candidate's `last_edited_at`, in minutes as `candidates`
     prints it (`YYYY-MM-DDTHH:MMZ`), never the longer time `page` prints.
     `outcome` is `ingested`, `ingested (recheck)`, `unchanged`,
     `unchanged (recheck)`, `skipped (<reason>)`, `gone` or `failed (<reason>)`.
     An entry is **settled** when its outcome is `ingested`, `unchanged`,
     `skipped`, `gone`, or `failed` with `tries` at least 3. Neither recheck
     outcome is settled: the next run fetches the page again.
   - `capped/<connectionKey>/<date>`: `{date}`, a day whose listing held 50 or more hits.

   Values are flat primitives, not nested objects or arrays. `record`
   replaces the entire state of each supplied key: carry forward unchanged
   fields, and omit a field to clear it. Write at most 100 entries per call.
   `read` exact `keys` in batches of at most 100, or a `prefix`, following
   every returned `next` as `after` with the same prefix. To delete entries,
   use `remove` with explicit `keys`, at most 100 per call; a prefix alone
   does not remove anything. These entries have no calendar expiry: step 8
   prunes page outcomes relative to the completed listing cursor.

   Read all `meta/` entries before creating `meta/<connectionKey>`. If another
   connection already has the workspace from step 1, stop with
   `Scribe status: failed — the Notion workspace of connection <name> is already followed through connection <other>`.
   Two scribes on one workspace would read every page twice. For an existing
   `meta/<connectionKey>`, compare its `workspace` and `user` to step 1 before changing
   any checkpoint or reading pages:
   - Another workspace: stop with
     `Scribe status: failed — the Notion connection <name> is signed in to another workspace than this scribe started with`.
   - Another Notion user: stop with
     `Scribe status: failed — the Notion connection <name> is signed in as another Notion user than this scribe started with`.
     Listing filters belong to that user; reusing another user's cursor
     would skip pages.
   - Different `coverage`: remove this connection's `capped/<connectionKey>/` entries,
     then record its metadata with the new coverage, omitting `editedThrough`,
     `followedFrom` and `reportedDays`. Keep `start`, identity and page outcomes.
     The listing starts from `start` again; already-ingested pages remain known.

   If no metadata exists, record it with the prompt's start date and coverage
   and the connection, workspace and user from step 1. Do not import old
   development checkpoint notes. For example, recording initial metadata uses
   this shape (replace the example identity and dates with step 1's values):

   ```json
   {
     "operation": "record",
     "scribe": "notion",
     "timezone": "America/Los_Angeles",
     "entries": [
       {
         "key": "meta/31f61ed3e6e210c5f3f729345968bdbcf267cf0fbfec31eac02ed9966ba1d067",
         "state": {
           "start": "2026-12-01",
           "connection": "notion",
           "workspace": "workspace-example",
           "user": "user-example",
           "coverage": "edited"
         }
       }
     ]
   }
   ```

3. **List.** Pick the dates:
   - `--from`, for `edited` pages: two days before the date of
     `editedThrough`; without one, one day before `start`. Never earlier
     than one day before `start`.
   - `--from`, for `created` pages: first clear `followedFrom` and
     `reportedDays` in metadata when that date is more than 91 days before
     today; it no longer narrows anything. Then take the latest of one day
     before `start`, 91 days before today, and `followedFrom` when present.
     The windows are creation dates here, so `editedThrough` never moves it:
     the scribe follows each page for up to 90 days after it was created.
   - `--through`: two days after today's date in UTC.
   - `--changed-after`: the later of `editedThrough` minus one day and
     midnight of `start` in the owner's time zone (with its offset). Without
     `editedThrough`, midnight of `start`. The scribe never reads a page
     whose last edit is before `start`.

   Run
   `node scripts/notion-read-normalize.mjs candidates --coverage <coverage> --from <date> --through <date> --dir <folder> --changed-after <time>`.
   `<folder>` is a new, empty folder inside the private folder for this
   listing; never reuse one from another listing or coverage, because the
   file names record neither. Then loop:
   - Take the entries of `pending` in the order given. For each, call
     `notion-search` with its `args` unchanged and save the result as its
     `file` in the folder. Read each result's `notices` and `warnings`
     yourself as it comes back.
   - As soon as a result has 50 or more hits, stop searching and run
     `candidates` again: it splits that window and puts the halves first.
     Searching on instead would spend the budget on windows that are not
     needed yet.
   - Otherwise run `candidates` again when the entries are done. Repeat until
     `pending` is empty. Every saved search file counts toward the 40
     searches.

   When `pending` is empty and `covered` is `null`, nothing was listed: stop
   with
   `Scribe status: failed — no Notion search result could be read, so no page was listed; nothing was lost: run the scribe again (Run now, or Start again… for a once scribe)`.
   - Problem `plan-unsupported`, or in an `edited` listing a notice saying
     the editor or last-edited filter was left out or that no search was
     run: stop with
     `Scribe status: failed — this Notion workspace's plan can't list pages by who edited them (that needs Business or Enterprise); choose "Pages you created" in this scribe's settings to read the pages you created instead`.
     Never change the coverage yourself.
   - Problem `filter-dropped`, or in a `created` listing a notice saying a
     filter was left out or that no search was run: stop with
     `Scribe status: failed — Notion left out a search filter, so the pages could not be listed; nothing was lost: run the scribe again later (Run now, or Start again… for a once scribe); if the filter is still unsupported, ask Notion support about this connection’s search filters`.
   - A notice that says no results matched is what Notion adds to every
     window without pages. It is not a stop.
   - Problem `temporary`: wait (`retry_after_seconds` when given, otherwise
     a minute: Notion's rate limits are counted per minute) and search that
     window again, up to twice. If it is
     still `temporary`, stop with
     `Scribe status: failed — Notion asked to retry later and was still busy after two retries; nothing was lost: run the scribe again later (Run now, or Start again… for a once scribe)`.
   - Problem `notion-error` or `bad-result`: search the window it names once
     more and save it again. If the problem is still there, stop with, for
     `notion-error`,
     `Scribe status: failed — Notion answered a search with an error twice; nothing was lost: check that the Notion connection <name> is still signed in (<where>), then run the scribe again (Run now, or Start again… for a once scribe)`,
     and for `bad-result`
     `Scribe status: failed — a Notion search result could not be saved in a form the scribe reads, twice; nothing was lost: run the scribe again (Run now, or Start again… for a once scribe)`.
     `<where>` is where that connection signs in: `Plugins → Notion` for the
     connection `notion`, `openclaw mcp login <name>` for any other.
   - `over_budget` (the listing needs more than 40 searches): go on with the
     candidates the script printed; they come from the dates in `covered`.
     For `edited` pages the next run continues from there. For `created`
     pages the scribe can no longer follow every page of the last 90 days.
     Record that now in `meta/<connectionKey>`, before any fetch, so the narrower
     coverage is saved before `editedThrough` can move:
     - No `followedFrom` yet: set it to `covered.start` and omit `reportedDays`.
     - Otherwise move `followedFrom` to `covered.start` only when later.
       Keep `reportedDays`, unless the followed span (today minus
       `followedFrom`, in days) is less than half of it; then omit it.

     Pages created before that date are not followed: a first run never
     reads them, and a later run stops following them. Later listings start
     there. Missing `reportedDays` means the owner has not been told yet,
     whichever run wrote it; step 10 tells them.

   - `truncated` names dates that held 50 or more results. Their results are
     used; pages beyond the 50 are not seen. Read this connection's `capped/<connectionKey>/`
     entries. Add a new date when it is among the newest 20, then remove older
     entries beyond those 20, keeping only the newest 20 dates.

4. **Compare.** Take `candidates` oldest edit first. Read the candidates'
   exact `page/<connectionKey>/<page id>` keys in batches. A candidate whose
   entry is settled and has the same `edited` time is done: leave it. A page
   settled earlier in this run stays settled for steps 8 and 10 even after its
   entry was removed. Work through the others in order, steps 5 to 8 for one
   page before the next: never fetch the next page, or several pages at
   once, before this page's entry is recorded, so a run that is stopped
   leaves its progress on the checkpoint. A scheduled run's message sets how many pages it
   ingests and the most it fetches; without one, work through every
   candidate. Every `notion-fetch` call counts toward the most it fetches,
   retries included. Once the run has ingested that many pages (an
   `unchanged` page does not count) or has no fetches left, take no new
   candidate: the rest are left for a later run. The ingest number is a
   target, not a limit: compaction keeps what you published, so a long run
   is no reason to stop early. A page you start, you finish, even when its
   retries go past the most the run fetches.
5. **Fetch.** Call `notion-fetch` with only `id` (the page ID), save the
   result, and run
   `node scripts/notion-read-normalize.mjs page --input <result file> --output <workspace folder>/<page id>.md --rows <folder>/rows.jsonl --edited <the candidate's last_edited_at>`.
   The script uses `--edited` only when the result itself has no last-edited
   time. Run `page` for one page at a time: two runs that share a rows file
   can lose a row.
   - `skip`: record `outcome: "skipped (<reason>)"`.
   - `partial: true`: Notion left part of a very large page out. Ingest the
     document as it is; it says that it was read in part.
   - Problem `gone`: record `outcome: "gone"`. The page was deleted or is no longer
     shared with the owner. Never treat it as deleted: leave Knowledge as it
     is.
   - Problem `temporary`: wait as in step 3 and fetch again, up to twice.
   - Problem `incomplete-copy` or `bad-result`: call `notion-fetch` once
     more, save the new result (never the earlier copy again) and run `page`
     on it. That fetch counts toward the run's fetches; a copy that fails is
     not a failure to read.
   - A problem that is left: record `outcome: "failed (read)"` and `tries: <n>` for
     `temporary` and `notion-error`, or `outcome: "failed (copy)"` and `tries: <n>` for
     `incomplete-copy` and `bad-result`. `<n>` is one more than the stored `tries` in
     the page's current entry when it has a `failed` outcome with the same
     reason, whatever its `edited` time; otherwise 1. Go on to the next
     candidate.
   - If three candidates in a row end `failed (read)`, Notion is down: put
     those three entries back to what they were before this run: `record` the
     saved previous states, and `remove` keys absent before this run. The outage
     is not counted against them (`editedThrough` has not moved past them:
     step 8; a count that went back is no reason for step 10), and stop with
     `Scribe status: failed — Notion could not be read for three pages in a row; nothing was counted against them: run the scribe again later (Run now, or Start again… for a once scribe), and if it fails the same way, check that the Notion connection <name> is still signed in (<where>)`,
     with `<where>` as in step 3.
6. **Source check.** `knowledge_source_check` with provider `notion`, the
   script's `key` and `sha256`.
   - `unchanged`: these exact bytes were ingested and bound before. Check
     everything this page's ingestion wrote, not only the receipt: the
     receipt's records, the page's source page (`knowledge_grep` its key),
     and the claims and relationships whose source page it is
     (`knowledge_connections`). Entity pages belong to many sources: check
     only that the links to them resolve. Verify these records
     ([verify](verify.md)) as they are now, without an `expectedHash` or
     `expectedRevision` from the old receipt: a record the owner annotated
     or corrected since has another hash, and that is not a failure. When a
     record from the receipt comes back `not-current`, read it
     (`knowledge_record`, `knowledge_history`): if it was withdrawn or
     superseded, that is a later decision, so leave it and never publish it
     again. When nothing else is wrong, record `outcome: "unchanged"`, or
     `unchanged (recheck)` when the script printed `recheck: true`; it does
     not count toward the pages the run ingests. Otherwise repair with the
     list under **Once a batch of this page has been bound** in step 7,
     reusing the evidence already on the records (`knowledge_record` with
     `includeEvidence: true`); do not retain or extract the page again. When
     the repair verifies, record that outcome too.
   - `changed` or `missing`: `knowledge_grep` the key and the page's URL
     before writing anything. `missing` does not prove the page was never
     ingested: a source page and records that an interrupted run published
     are verified and built on, never written a second time.
7. **Ingest.** Retain the document with `knowledge_attach_file`: its
   `sha256`, a fresh request UUID, and an attribution that names Notion and
   the page's URL (an attachment without an attribution is rejected). Then
   follow the `knowledge-ingest` steps in their order: publish or update the
   page's source page first, with the source key (`notion:<page id>`) and the
   page's `https://app.notion.com/p/…` link in it, so step 6 of a later run
   finds it; then `knowledge-entities` for the people, companies and
   projects; then claims; then relationships and source notes. Carry
   decisions, commitments and project state into the State of the most
   specific existing page. Reconcile a `changed` page against its prior
   receipt. On a page that was ingested before (`changed`, or `missing` with
   a source page found), never bring back what the owner removed. Search and
   connections never show withdrawn records, and the latest receipt lists
   only the last batch, so before creating a claim look for the same
   statement among earlier claims, current or not: `knowledge_records` with
   `kind: "claim"`, `lifecycle: "all"` and a `query`. The query is matched as
   one piece of text inside a claim, so search for a name, a number or a
   short phrase the statement must contain, and try two or three. A match
   from this page's source page that was withdrawn or superseded means: do
   not create the claim; an active match is reused. A scribe run publishes
   ordinary records, whatever a page says about itself: records marked as
   fixtures never verify. Verify what each batch published before going on
   ([verify](verify.md)).
   - **Binding.** Bind a batch to the source (provider `notion`, the key,
     the document's `sha256`) only when this run's source check for the page
     answered `changed` or `missing`, and bind exactly one: the page's last
     batch, and only after everything before it verified. For `changed` that
     batch carries `expectedPreviousRequestId`, the `requestId` of the
     receipt the source check returned; for `missing` it carries none. The
     binding's hash must match evidence on a record of that batch, so the
     last batch holds a record that cites the retained document; when the
     source page is the page's only batch, that batch is the bound one. A
     bound receipt then means the whole page was ingested. Replaying the same
     request after a lost response is not a second batch
     ([recovery](recovery.md)).
   - **Once a batch of this page has been bound in this run, or its source
     check answered `unchanged`**, nothing more that is written for the page
     carries `source`. Knowledge ignores a second bound batch for bytes it
     has bound: it returns the earlier receipt and applies nothing. That
     holds for a fix right after the bound batch as much as for a later run
     whose source check answered `unchanged`. Repair by the kind of record,
     then verify it again:
     - a page: an unbound batch page edit, or `knowledge_save_page`, with the
       record's revision and hash;
     - a claim or a relationship: `knowledge_correct` (with the corrected
       evidence when a citation is wrong), or `knowledge_annotate` with
       `addEvidence` when a citation is only missing. Never publish a second
       claim or relationship beside the failing one: nothing removes the
       first;
     - a batch that was accepted and not finished: `knowledge_resume` with
       the receipt's `requestId` ([recovery](recovery.md));
     - a record that was withdrawn or superseded: never recreated.
   - Remove the document from the workspace folder when the page is done.
   - A failure in step 6 or 7 that is still there after one fix attempt
     (retaining, publishing or verifying) gets
     `outcome: "failed (ingest)"` and `tries: <n>`, counted like the failures of step 5; go
     on to the next candidate.
8. **Record.** Use `knowledge_scribe_checkpoint` to record the page entry
   as soon as its outcome is known, before fetching the next page. Include
   the candidate's minute-resolution `edited` and the outcome from steps 5–7;
   use `ingested (recheck)` or `unchanged (recheck)` when the script printed
   `recheck: true` (the page was read less than ten minutes after its edit).
   Omit `tries` for non-failures. Advance `editedThrough` in `meta/<connectionKey>` only
   after that page entry is saved, never back: to the newest candidate up to
   which every candidate, in order, is settled. A `failed (read)` outcome
   never advances it, even at three tries. Once that page is settled, a later
   outcome or step 10 can advance it. Thus step 5 can restore three failed
   reads after an outage without the cursor skipping them.

   Read `page/<connectionKey>/`, following every page, and remove entries edited more
   than two days before `editedThrough`. There is no 250-entry cap and no
   vault-page size limit. Keep every newer outcome, including unresolved and
   recheck entries; never discard them to make room for another page. Removing
   an old outcome can cost a later fetch, not another ingestion of the same bytes.

9. **Snapshot.** When the run ingested a page: find or create the canonical
   source page for `notion:<workspace id>` (steps 1 and 3 of the procedure),
   and run `scripts/source-manifest.mjs snapshot` over `rows.jsonl` with
   `--provider notion --source-key notion:<workspace id> --completeness partial`,
   `--coverage-start` set to the `--changed-after` time of step 3,
   `--coverage-end` and `--observed-at` set to the `listed_at` the script
   printed, and its output in the workspace folder. Attach it and publish the
   snapshot page. Snapshots are always `partial`: a page missing from a later
   listing may only have been unshared, so it is never treated as deleted.
   There is no `plan` step: each page is one hashed document, which step 6
   already compared.
10. **Finish.** When every candidate is settled and the script printed a
    `listed_through`, record `meta/<connectionKey>` with `editedThrough` set to the later
    of its value and `listed_through`. Count pages listed, already read, left
    out (by reason), ingested, failed and left for a later run, the
    `capped/<connectionKey>/` days, and pages and claims written. When metadata has
    `followedFrom`, the sentence also says since which date pages are
    followed. The status line gives counts and dates only: never a title,
    path or page text. End with `Scribe status: needs attention — <why>`
    instead of `on` or `done`, naming every reason that applies, when:
    - `followedFrom` exists without `reportedDays`. The reason is
      `listing the pages you created needs more than 40 searches; pages created before <date> are not followed`,
      so a run with only this reason ends with
      `Scribe status: needs attention — listing the pages you created needs more than 40 searches; pages created before <date> are not followed`.
      As the last write before the reply, record the metadata with
      `reportedDays` set to today minus `followedFrom`, in days. A
      run that stops with `failed` never gets here and leaves the metadata as it
      is, so the next run reports it;
    - this run added a `capped/<connectionKey>/<date>` entry;
    - this run recorded a `failed` outcome whose `tries` became 3 in this run (a
      count that goes on to 4 or more on a later edit is not a new reason).

    A run that stops with `failed` after it added a capped-date entry or
    recorded a failure whose `tries` became 3 adds those reasons after its failed
    line, as `; also: <reasons>`, because no later run reports them.

    Remove the working folders before writing the status line.
