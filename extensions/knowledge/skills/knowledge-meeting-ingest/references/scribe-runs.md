# Scribe runs

The scribe's prompt checks access, sets up any automation and lists its
settings; this is only the work. Do not ask questions. Acquire with the Granola
plugin's tools ([source acquisition](source-acquisition.md)).

## Learn from Granola

The prompt names which meetings (the owner's, or every meeting the account can
read) and how far back to start (today, or the last 7 or 30 days, in the owner's
time zone).

1. **Plugin.** Tool search for `granola search_meetings`. If the Granola tools
   are missing or say the account is not connected, stop with
   `Scribe status: failed — the Granola plugin is not installed or connected`.
2. **Checkpoint.** Progress lives in `knowledge_scribe_checkpoint` under
   scribe `granola`, not in the vault. Dates are `YYYY-MM-DD`. Entries:
   - `meta`: `{start, newestDone}`: the start date the prompt set (record it
     on the first run) and the newest `done` meeting date.
   - `meeting/<id>`: `{date, updated, state, page?, reason?}`: the meeting
     date, its `updated_at` and its state: `done` (with the meeting page
     title), `no transcript`, `gone`, `insufficient evidence` (with the
     observed source version and a brief reason), `review` (with the existing
     page title and reason) or `pending` (with why, in a few words).
   - `pending/<id>`: `{date}`, kept while the meeting is `pending`; remove
     it once the meeting has another state.

   Entries record outcomes only: never resume notes, plans or instructions
   for a later run. When a `read` with prefix `meta` returns nothing and the
   vault has the note page `Knowledge scribe checkpoint · Learn from Granola`,
   import it once: `record` each of its lines as the entries above, 100 per
   call, then `meta` last, and leave the page unchanged.

3. **List.** `search_meetings` from the later of `start` and 7 days before
   `newestDone`, through today; never earlier than `start`. For the owner's
   meetings pass `attended_only: true`. Follow `next_cursor`, then `read`
   the listed meetings' entries by `keys`. Add every meeting under
   `pending/` by ID (read with `get_meetings`), whatever its date, until its
   outcome is known.
   A `pending` meeting that `get_meetings` reports
   as not found or inaccessible was deleted or unshared in Granola: record it
   `gone` and go on to the other meetings; it is not a run failure. Skip
   `done`, `no transcript`, `gone`, `insufficient evidence` and `review`
   meetings unless a later `updated_at` shows the note changed.
4. **Dedup.** Before acquiring, `knowledge_grep` the meeting ID, then the meeting
   title, and read candidate meeting pages with the same date (±1 day). A
   page is not proof of a complete ingestion: an earlier run may have stopped
   after publishing it. Before recording an existing page `done`, acquire and
   retain its current transcript and apply step 1's source-evidence gate. A
   recorder's available `no transcript` outcome stays `no transcript`; an
   incomplete or unavailable source stays `pending`. If a complete source is
   insufficient, record `review` with the existing page title and reason;
   preserve the page and dependent material without deleting or mass-rewriting
   it. Otherwise run the step-5 verification: record `done` only if it passes,
   or reconcile into that page ([speakers](speakers.md)) and finish steps 3–5;
   never create a second page.
5. **Ingest.** Oldest first, one meeting at a time, run steps 1–5 of this skill
   in full. A meeting you start, you finish: acquiring or digesting a meeting
   is not a stopping point. `pending` is only for reasons outside the run: the
   meeting is still being recorded, its transcript is not ready yet, or
   verification still fails after you tried to fix it. A complete retained
   transcript that fails the source-evidence gate is `insufficient evidence`,
   not pending: do not publish from it or retry it until `updated_at` changes.
   Record `no transcript` only for the recorder's available no-transcript
   outcome. Record `done` only after verification passes. `record` each
   meeting's entry as soon as its outcome is known, so an interrupted run
   resumes instead of redoing or losing it, and `meta` when a `done` meeting
   is newer than `newestDone`.
   Then start the next pending meeting. A scheduled run's message sets how many
   meetings it ingests; without one, ingest every pending meeting. That number
   is a target, not a limit: stop short only when no meeting is left that
   nothing outside the run holds back. Compaction keeps what you published, so
   a long run is no reason to stop.
6. Count meetings ingested, already in Knowledge, left pending, insufficient
   evidence, flagged for review and without a transcript, and pages and claims
   written. If meetings are left pending, none was ingested and nothing outside
   the run held them back, the run did not do its work: end with
   `Scribe status: needs attention — <why>` instead of `on`.
