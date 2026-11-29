# Scribe runs

The scribe's prompt checks access, sets up any automation and lists its
settings; this is only the work. Do not ask questions. Read Slack only through
the Slack plugin's `message` tool actions `channel-list` and `read`. Never send,
react, edit, pin or change anything in Slack. Read Gmail only through
`scripts/gmail-read.mjs`, and Google Calendar only through
`scripts/gcal-read.mjs`. Never run `composio` yourself; never send, draft,
label, archive or delete mail; and never create, change, answer or delete a
calendar event.

## Learn from Slack

The token, opt-in and coverage rules below follow the owner's decision that the
scribe reads with the bot token by default, and with the user token or in
direct messages only when the owner opts in
([#202411](https://github.com/openclaw/openclaw/pull/202411)). Omitting
`readAs` reads with the user token whenever one is configured, so every call
names its token ([#202410](https://github.com/openclaw/openclaw/pull/202410)).
The re-read window, thread revisits, always-partial snapshots and names taken
only from `read` results address review of the first version of this scribe
([#202411](https://github.com/openclaw/openclaw/pull/202411)).

The prompt names how far back to start (today, or the last 7 or 30 days, in the
owner's time zone), whether the Slack user token may be used, and whether
direct messages and group DMs are included.

1. **Plugin.** Tool search for the `message` tool and check that the Slack
   channel offers the `read` and `channel-list` actions. If `read` is missing,
   or Slack says no account is configured or running, stop with
   `Scribe status: failed — the Slack plugin has no connected account`. If
   only `channel-list` is missing, stop with
   `Scribe status: failed — Slack channel listing is off (the channels.slack.actions.channelInfo setting)`.
2. **Checkpoint.** `knowledge_lookup` the note page
   `Knowledge scribe checkpoint · Learn from Slack`. Its first line is
   `Start: YYYY-MM-DD`, the start date the prompt set when the page was
   created. Then one line per channel: channel ID, name, the date the channel
   was last finished, and the newest message `ts` ingested; under it, one line
   per thread whose newest reply is less than 90 days old: root `ts`, newest
   reply `ts` ingested and the date the thread was last read. Drop a thread
   line once its newest reply is 90 days old. Lines record outcomes only: never
   write resume notes, plans or instructions for a later run on the page.
   Create the page with `knowledge_save_page` (type `note`) on the first run,
   writing the prompt's start date.
3. **Channels.** Every `channel-list` and `read` call passes `readAs`
   explicitly; never omit it, since the default reads with the user token
   whenever one is configured. Call `channel-list` with `limit: 200` and, while
   a result has `nextPageToken`, again with it as `pageToken`. A page can be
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
     returned it. Otherwise keep the default types (channels only).

   Each listing's top-level `teamId` is the workspace of its channel IDs; the
   source key is `slack:<teamId>/<channel id>`.

4. **Order.** A channel without a checkpoint line counts as the oldest, so a
   newly joined channel goes first; then channels by the date they were last
   finished, oldest first. Every channel gets its turn across runs.
5. **Read.** Pass the channel's `readAs` from step 3 on every call.
   - **History.** `read` with `after` set to 3 days before the channel's newest
     ingested `ts` (never before `Start`), or for a new channel to midnight of
     `Start` in the owner's time zone (ISO 8601 with its offset). The 3-day
     overlap re-reads recent messages so edits are reconciled; an edit to a
     message older than that is not. A page holds the newest messages first:
     while `hasMore` is true, `read` again with `before` set to the oldest `ts`
     received.
   - **Threads.** Slack history does not show an old root again when it gets a
     new reply, so threads are read by root. Read every thread whose root is in
     the history read and has `reply_count` above 0; every checkpointed thread
     whose newest reply is less than 14 days old; and up to 10 more
     checkpointed threads, those read longest ago. `read` with `threadId` set
     to the root `ts` and `after` set to 3 days before its newest ingested
     reply (or the root `ts` for a new thread). Replies come oldest first: while
     `hasMore` is true, `read` again with `after` set to the newest reply
     received. A reply to a thread that has no checkpoint line (quiet for 90
     days, or older than `Start`) is not seen.

   Save every result as JSON. A channel whose reads hold nothing newer than its
   checkpoint gets its finished date and does not count toward the run's
   channels.

6. **Normalize.** Run `scripts/slack-read-normalize.mjs` over the saved
   results of the channel, with `--team` set to the listing's `teamId` and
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
   interval read (`--completeness partial`), and `plan` it against
   overlapping prior manifests. Learn from Slack snapshots are always
   `partial`: thread reads start at different points than the history read,
   and replies under roots without a checkpoint line are never read, so Slack
   reads can't prove a message is gone. A missing message is never treated as
   deleted.
8. **Ingest.** Run step 5 of the procedure: ingest the substantive
   discussions (decisions, commitments, plans, project news, introductions)
   through `knowledge-ingest`, with `knowledge-entities` for the people,
   companies, projects and concepts in them. Greetings, reactions, bot noise
   and chatter carry nothing to save. Publish and verify (steps 6 and 7) before
   the channel counts as done.
9. **Record.** Only after the channel's ingestion is published and verified,
   write its checkpoint line with `knowledge_edit_body`: today's date, the
   newest `ts` and the thread lines read. A channel that failed keeps its old
   line, so the next run reads it again. A channel you start, you finish:
   reading or digesting it is not a stopping point. A scheduled run's message
   sets how many channels with new messages it ingests; without one, ingest
   every channel. That number is a target, not a limit: compaction keeps what
   you published, so a long run is no reason to stop early.
10. Count channels read and left for a later run, messages read, discussions
    ingested, and pages and claims written. The status line gives counts only:
    never a channel name, author or message text.

## Learn from Calendar

The owner decided that this scribe reads Google Calendar through Composio, that
a decision model decides which events get a meeting page, and that a meeting
another source already has a page for (a Granola recording) gets the calendar
details instead of a second page. Its extraction follows gbrain's
calendar-to-brain: one meeting page per meeting, the people in it as
relationship history, and context for the meetings ahead.

The prompt names how far back to start (today, or the last 7 or 30 days, in the
owner's time zone), whether upcoming meetings are prepared (the next 2 days),
and whether the other calendars shown in Google Calendar are read too.

1. **Work folder.** The working files below hold the owner's calendar. Make a
   private folder for this run with `mktemp -d` and run every command of the
   run from inside it, so `<folder>` paths and the Composio CLI's own saved
   answers land there. Call this skill's `scripts/` by their full path from
   the skill's directory. When the run ends, whether it finished, stopped
   early or failed, remove the folder with `rm -rf`. Never leave copies of
   calendar data anywhere else.
2. **Connection.** Run `node scripts/gcal-read.mjs check`. It prints
   `{"ok": true, "account": "<address>", "timezone": "<zone>"}`, or
   `{"ok": false, "problem", "detail"}`. Stop on a failure, with the status
   line its problem names:
   - `cli-missing`: `Scribe status: failed — the Composio CLI is not installed on the Gateway host`
   - `signed-out`: `Scribe status: failed — the Composio CLI is not signed in (composio login)`
   - `calendar-not-linked`: `Scribe status: failed — Google Calendar is not linked in Composio (composio link googlecalendar)`
   - `temporary` or `calendar-error`: `Scribe status: failed — Google Calendar could not be read through Composio`

   Run every `gcal-read.mjs` command the same way, and stop the same way when
   one fails. When several Google Calendar accounts are linked, Composio asks
   for one: that is a `calendar-error` to report, not one to choose for the
   owner.

3. **Checkpoint.** `knowledge_lookup` the note page
   `Knowledge scribe checkpoint · Learn from Calendar`. Its first lines are
   `Start: YYYY-MM-DD` (the start date the prompt set when the page was
   created), `Account: <address>` and `Listed through: <RFC 3339 time>`. Then
   one line per event:
   `<event id> · <primary or other> calendar · digest <digest> · starts <YYYY-MM-DD> · <phase> · <outcome>`,
   where the phase is `upcoming`, `held` or `cancelled` and the outcome is
   `page (<page title>)`, `merged (<page title>)`, `review (<page titles>)`
   or `skipped (<reason>)`. Drop a line once its event started 90 days ago.
   Lines record outcomes only: never write resume notes, plans or instructions
   for a later run on the page. Create the page with `knowledge_save_page`
   (type `note`) on the first run, writing the prompt's start date, the checked
   account and no `Listed through` line. If `Account` names another address
   than the check printed, stop with
   `Scribe status: failed — the Google Calendar account linked in Composio changed`.
4. **List.** Note the time as `now`, then run
   `node scripts/gcal-read.mjs events --from <time> --to <time> [--others] --output <folder>/events.json`,
   with `--others` when the settings read the other calendars. `--from` is
   one day before `Listed through`, or midnight of `Start` in the owner's
   time zone when there is none; never before `Start`. `--to` is `now` plus 2
   days when upcoming meetings are prepared, otherwise `now`. Then run
   `node scripts/gcal-normalize.mjs triage --account <address> --input <folder>/events.json --now <now> --output <folder>/triage.jsonl`.
   Its rows come oldest start first, each event once even when it is on
   several calendars.
5. **Compare.** Take each row against its checkpoint line:
   - The same digest and phase: nothing changed. Leave it.
   - The same digest, a line phase of `upcoming` and a row phase of `held`:
     the meeting took place. A `page` or `merged` event gets step 9's after
     the meeting update; any other line only gets its new phase.
   - A row phase of `cancelled`: a `page` or `merged` event gets step 9's
     cancellation update. Any other cancelled event is left, with no new line.
   - A row phase of `upcoming` when the settings don't prepare upcoming
     meetings (the meeting is under way): leave it for the next run, with no
     line.
   - No line, or another digest (the time, title, place, description, people
     or their answers changed): prefilter and triage it (steps 6 and 7). A
     `page` or `merged` event whose digest changed is updated whatever the
     triage says, so its page shows the change: a `page` event through step
     8.4, a `merged` one through step 8.5. Then, if its phase changed too,
     apply step 9.

   Work in that order in batches of up to 20 rows: compare, prefilter and
   triage a batch, ingest what it picked, then take the next batch.

6. **Prefilter.** A row with a `prefilter` reason (`cancelled`,
   `event-type` for focus time, out of office, working location and birthdays,
   `from-gmail` for bookings Gmail added, `declined`, `solo` for an event
   with nobody else invited, `all-day-notice` or `large-event`) is skipped
   with that reason, without reading it further.
7. **Triage.** For each remaining row, call `decision_evaluate` with the
   row's `decision` object unchanged. Its `ingest` answer decides: an
   explicit `answer` of `true`, or a `probabilityTrue` of at least 0.5
   without one, means keep a page; otherwise skip with the `kind` choice as
   the reason (for example `skipped (routine)`). When the agent has no
   `decision_evaluate` tool, or the result is unavailable, an error or an
   abstention (`null`), decide yourself from the same state and criteria, and
   write the reason as `skipped (rubric: <kind>)`. Never send the event
   anywhere else to decide. Write each skipped event's line as soon as it is
   decided.
8. **Ingest.** Oldest first, one event at a time:
   1. Run
      `node scripts/gcal-normalize.mjs event --account <address> --input <folder>/events.json --id <event id> --output <folder>/<event id>.txt`
      (with `--calendar <calendar id>` when it asks for one). It prints the
      source key `gcal:<calendar id>/<event id>`, the event's Google Calendar
      link and the file's sha256. The file is a redacted record of the event:
      passcodes, PINs and link query strings are removed. Check it with
      `knowledge_source_check` (provider `gcal`) and retain it with
      `knowledge_attach_file`, labeled as a redacted copy of the Google
      Calendar event, unless an unchanged receipt is reusable.
   2. **Find its page.** `knowledge_grep` the source key (an earlier run's
      page names it in Source Context). Then `knowledge_grep` meeting pages
      around the event's day (one day either side) and its title. Write what
      each candidate shows to `<folder>/candidates.json` as
      `{id, title, occurred_at, attendees, source_keys}` (attendees as the
      names on its Attendees line, source keys from its Source Context), and run
      `node scripts/gcal-normalize.mjs match --account <address> --input <folder>/events.json --id <event id> --candidates <folder>/candidates.json`.
      A page fits when its time falls within the event (from 30 minutes before
      its start to just before its end; a page that starts as the event ends
      is the next meeting's) and it has the event's title or one of its other
      attendees, or when it names the source key; a page with only a date
      needs that day and the title, and a page that names another `gcal:`
      source key is never this event's. The best fit is the `match`: the
      event's page. When it is the page this scribe made for the event (its
      line says `page`), go on with step 8.4; any other match is merged in
      step 8.5. An `ambiguous` result means two pages fit equally: write
      neither, and record `review (<both titles>)`. With no match, the event
      gets a new page in step 8.3.
   3. **New page.** `knowledge_save_page` a `meeting` titled
      `<event title> · <Month D, YYYY>` (the event's local date), with
      `fields.occurred_at` set to the event's start as the calendar gives it
      (a date alone for an all-day event), and this body:

      ```markdown
      # {Event title} · {Month D, YYYY}

      **Attendees:** {who accepted or organized, as links}. Also invited: {the others, plain names}.
      **Date:** {local date and time, with the time zone}
      **Duration:** {minutes, unless all day}
      **Location:** {the place, or "Video call"}
      **Calendar:** {primary, or the calendar's name} · [Google Calendar event]({link})
      **Status:** {Scheduled, Held or Cancelled}

      ## Agenda

      {What the invitation says the meeting is for, cited, or: _No agenda in the invitation._}

      ## Before the meeting

      {Only while Scheduled: for each attendee with a page, their role, when
      they last met the owner and what is open between them, from their pages,
      linked. Or: _Nothing in Knowledge yet about the people in this meeting._}

      ## Source Context

      {The event ID, the calendar, the organizer, and whether it is one
      occurrence of a recurring meeting.}
      ```

      A calendar event records who was invited and why, not what was said: do
      not add Summary, Key Decisions or Action Items sections. When Granola or
      another source records the meeting later, its ingestion fills them in on
      this page.

   4. **Changed page.** The page of a `page` event belongs to this scribe:
      when the event changed, rewrite it from the new record. Update its
      header lines (attendees, date, duration, location, status), its
      Agenda and, while it is Scheduled, its `Before the meeting` section;
      when the event moved to another day, update the title's date and
      `occurred_at` too. Run step 8.6 for anyone newly invited. Keep any
      sections another source added (a Granola recording's Summary, Key
      Decisions and the rest) and their citations.
   5. **Merged page.** On a matched page (a Granola meeting, or one a source
      already described), add only what the calendar knows: a
      `**Calendar:**` line with the event link, a `**Location:**` line when
      it has none, invitees missing from it after `Also invited:`, and the
      source key in its Source Context. Keep its title, `occurred_at`,
      sections and citations; when its time and the event's differ, the
      recording's stands. When a `merged` event changes, refresh only those
      lines.
   6. **People.** Resolve every other attendee who matters by the
      `email:<address>` alias first ([identity](identity.md)); add the alias
      to a person page you create or confirm. The account address is the owner.
      A room or group address is no person. Create a person page only for
      someone who accepted or organized a held meeting of at most 6 people, or
      who is in 3 or more of the scribe's meetings; anyone else stays a plain
      name. Never write an email address in page prose.
   7. **Relationship history.** Once a meeting is held, give each attendee with
      a page who accepted or organized it an `attended` relationship to the
      meeting page, with a source note on what the meeting was about
      ([source notes](source-notes.md)). Those rows are the person's meeting
      history: who the owner meets, and how often. When this meeting changes
      what a person page's State says about meeting the owner (a first
      meeting, or a cadence that is now visible, such as a weekly one-on-one),
      rewrite that sentence in place. Being invited to an upcoming meeting is
      no `attended` relationship.
   8. Save only what the event itself establishes, such as a meeting agreed
      for a date about a project or deal, as an `event` claim on the most
      specific page. An agenda is not a commitment or a decision.
   9. Publish and verify (steps 6 and 7 of the procedure) before the event
      counts as done, then write its line `page` or `merged`.

   An event you start, you finish: reading or matching it is not a stopping
   point. An event whose ingestion fails keeps its old line (or none), so the
   next run reads it again. A scheduled run's message sets how many events it
   ingests or merges and the most it triages; without one, triage and ingest
   every listed event. The ingest number is a target, not a limit: compaction
   keeps what you published, so a long run is no reason to stop early.

9. **After the meeting, and cancellations.** When a `page` event is held,
   set its Status to Held and remove its `Before the meeting` section (what it
   said lives on the people's pages). For a `page` or `merged` event, run
   step 8.6 again, since a held meeting can now earn someone a person page,
   then add step 8.7's relationships. When a `page` event is
   cancelled before it was held, set its Status to Cancelled and remove its
   `Before the meeting` section; keep the page, which records that the
   meeting was planned, and add no relationships. A held meeting deleted from
   the calendar later is observed source state, not a reason to change its
   page. Publish and verify as in step 8.9, then update the event's line.
10. **Record.** When every listed row has its line or was left as step 5 says,
    set `Listed through` to `now` with `knowledge_edit_body`. A run that
    left events for later keeps the old value, so the next run lists them
    again. Then remove the work folder with `rm -rf`.
11. Count events listed, left out by the prefilter, triaged, skipped, ingested
    (new pages), merged into existing meeting pages and left for a later run,
    and pages and claims written. The status line gives counts only: never a
    title, attendee, address or description.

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

2. **Checkpoint.** `knowledge_lookup` the note page
   `Knowledge scribe checkpoint · Learn from Mail`. Its first lines are
   `Start: YYYY-MM-DD` (the start date the prompt set when the page was
   created), `Account: <address>` and `Listed through: <RFC 3339 time>`. Then
   one line per thread:
   `<thread id> · history <history id> · messages <messages digest> · newest <YYYY-MM-DD> · <outcome>`,
   where the outcome is `ingested` or `skipped (<reason>)`. Drop a thread line
   once its newest message is 90 days old. Lines record outcomes only: never
   write resume notes, plans or instructions for a later run on the page.
   Create the page with `knowledge_save_page` (type `note`) on the first run,
   writing the prompt's start date, the checked account and no
   `Listed through` line. If `Account` names another address than the check
   printed, stop with
   `Scribe status: failed — the Gmail account linked in Composio changed`.
3. **List.** Note the time, then run
   `node scripts/gmail-read.mjs list --after <epoch seconds> [--sent] --output list.json`,
   with `--sent` when the settings list sent mail. Start one day before
   `Listed through`, or at midnight of `Start` in the owner's time zone when
   there is none; never before `Start`. The script leaves out promotions,
   social and forums mail, chats and drafts, and returns threads oldest change
   first. A thread whose checkpoint line has the same history ID is unchanged:
   leave it.
4. **Fetch.** Work through the other threads in that order, in batches of up
   to 20: fetch, prefilter and triage a batch (steps 4 to 6), ingest the
   threads it picked (step 7), then take the next batch. Fetch with
   `node scripts/gmail-read.mjs threads --id <thread id> ... --output-dir threads`. Then run
   `node scripts/gmail-normalize.mjs triage --account <address> --input threads/<id>.json ...`.
   A thread whose `messages_digest` is the one on its checkpoint line holds the
   same messages and only changed labels (it was read, starred or archived):
   update its history ID and keep its outcome. Any other digest means a message
   was added or deleted: triage it again, and ingest an `ingested` thread again
   whatever the triage says, so the manifest plan reconciles the change.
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
   Write each skipped thread's line as soon as it is decided.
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
      write its line `ingested`.

   A thread you start, you finish: reading or digesting it is not a stopping
   point. A thread whose ingestion fails keeps its old line (or none), so the
   next run reads it again. A scheduled run's message sets how many threads it
   ingests and the most it triages; without one, triage and ingest every
   listed thread. The ingest number is a target, not a limit: compaction keeps
   what you published, so a long run is no reason to stop early.

8. **Record.** When every listed thread has a line, set `Listed through` to
   the time noted in step 3 with `knowledge_edit_body`. A run that left
   threads for later keeps the old value, so the next run lists them again.
9. Count threads listed, left out by the prefilter, triaged, skipped, ingested
   and left for a later run, and pages and claims written. The status line
   gives counts only: never a subject, sender, address or message text.
   Remove the run's working folder before writing it.
