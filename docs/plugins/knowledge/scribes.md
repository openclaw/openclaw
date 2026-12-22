---
summary: "Knowledge scribes: sessions Knowledge starts for you that keep a store up to date, once or on a schedule"
read_when:
  - You want Knowledge to learn from your chat history or from Memory without asking each time
  - You are turning on the scheduled consolidation of unlinked claims
  - You want Granola meetings ingested into Knowledge automatically
  - You want Knowledge to learn from your Notion pages
  - You want Knowledge to learn from your Slack channels
  - You want Knowledge to learn from your Gmail through Composio
  - A scribe shows Failing or Session not found on the Scribes tab
  - A scribe shows New run instructions after you update OpenClaw
  - A scheduled Learn from Slack run fails because the automation has no recorded creator origin
title: "Knowledge scribes"
sidebarTitle: "Scribes"
---

A scribe is a session you own that Knowledge starts for you. It follows a
skill that ships with Knowledge, once or on a schedule, and saves what it finds
to the viewed agent's store. Part of the [Knowledge plugin](/plugins/knowledge)
guide.

Open **Knowledge** in the Control UI and select the **Scribes** tab.
**Suggested** lists scribes you can start for connected plugins if no agent
sharing this store has set them up. Select **Set up…** to review the defaults.
**Available** lists the remaining new scribes and completed one-time runs you
can start again.
All other scribes appear under **On**, including **Learn from Memory** imports
marked **Importing**, **Waiting for a reply**, or **Stopped**.

Before starting Learn from Memory, Learn from chat history, or Knowledge
Consolidation, the page checks the viewed agent's tool policy. If a required
tool is excluded, setup names the missing tools and starts nothing. Choose an
agent with the required tools, or ask an administrator to review its tool
policy. Private writable Knowledge access alone does not make those tools
available.

## Automatic weekly review

When an administrator connects to the Control UI, Knowledge schedules
**Knowledge Consolidation** for the default agent, on that administrator’s
model account, Sundays at 3:45 a.m. in their time zone. The first run waits for
the schedule; choose **Run now** to review sooner. Setup needs a writable store
and the agent’s review tools. An existing consolidation schedule on another
agent sharing the store is left in place, even when paused. A removed automation
isn't recreated while the agent keeps the scribe session under its original
title. If setup stopped before scheduling, choose **Turn on** next to
**Knowledge Consolidation**. Other scribes start only when you choose them.

## The scribes

| Scribe                  | Runs            | Options                                                                          | Skill                           |
| ----------------------- | --------------- | -------------------------------------------------------------------------------- | ------------------------------- |
| Knowledge Consolidation | Ongoing         | Weekly or nightly                                                                | `knowledge-claim-consolidation` |
| Learn from chat history | Once or ongoing | Active only, or active and archived; starting 30 days, 90 days, all, or today    | `knowledge-ingest`              |
| Learn from Granola      | Once or ongoing | Your meetings, or every meeting you can read; starting 7 days, 30 days, or today | `knowledge-meeting-ingest`      |
| Learn from Mail         | Once or ongoing | Starting 7 days, 30 days, or today; threads you wrote in                         | `knowledge-source-ingest`       |
| Learn from Memory       | Once            | `MEMORY.md`, configured memory notes, and saved memories                         | `knowledge-ingest`              |
| Learn from Notion       | Once or ongoing | Pages you edited, or pages you created; starting 7 days, 30 days, or today       | `knowledge-source-ingest`       |
| Learn from Slack        | Once or ongoing | Starting 7 days, 30 days, or today; Slack user token; direct messages            | `knowledge-source-ingest`       |

- **Knowledge Consolidation** files claims that
  [maintenance](/plugins/knowledge/maintenance) left unlinked, creates pages for
  subjects that deserve one, supersedes status snapshots by their outcome,
  records outcomes in page State, retires written Timelines, and reviews pages
  so each reads as a current explanation. It runs weekly on Sundays at 3:45 AM
  in your time zone by default, or nightly at 3:45 AM. A weekly run works
  toward retiring 15 written Timelines and reviewing 6 pages; a nightly run, 10
  and 5. Nightly uses more tokens. Maintenance never starts it.
- **Learn from chat history** saves the decisions, preferences, commitments,
  and lessons from sessions of the agent running the scribe, even when session
  tools allow cross-agent reads. Ongoing runs check for newly finished sessions
  daily at 4:00 AM in your time zone and skip sessions already learned from. A
  conversation that cannot be read completely stays pending and the run reports
  **Needs attention** with the count; a later run retries it. Defaults are
  active sessions from the last 30 days.
- **Learn from Granola** turns each Granola meeting into a meeting page, updates
  the people, companies, and projects it discusses, and saves its decisions and
  commitments, through the [Granola plugin](#the-granola-plugin). Ongoing runs
  check for finished meetings on weekdays at 10 AM, 2 PM, and 6 PM in your time
  zone. Meetings already in Knowledge are skipped, and a meeting still being
  recorded waits for a later run. An interrupted run resumes from
  [scribe progress](#scribe-progress). Defaults are your meetings (recorded by
  you or with you invited) from the last 7 days.
- **Learn from Mail** reads Gmail, read-only, through the
  [Composio CLI](#composio-and-gmail), picks the threads worth remembering, and
  saves their decisions, commitments in both directions, and news, updating the
  people, companies, and projects involved. Ongoing runs check for new mail on
  weekdays at 8 AM, 12 PM, and 4 PM in your time zone. A thread is read again
  only when it gets new mail ([scribe progress](#scribe-progress)). Defaults
  are the last 7 days, including threads you wrote in.
- **Learn from Memory** brings `memory-core` notes into Knowledge once and
  saves progress as each file finishes. Your original Memory files stay intact.
  **Memory notes** includes notes under `memory/` and configured extra paths,
  including notes saved by `/new` and `/reset`. Search can be off, and file
  exclusions still apply. After a Gateway restart,
  [restart recovery](/gateway/restart-recovery#automatic-resume)
  continues eligible runs in the same session. Starting again with the same
  files skips unchanged files it already finished; the reply reports what this
  run processed. A daily note's filename dates the note, not its facts, unless
  the text says so; relative expressions resolve against the note's date, not
  the import date. Explicit event dates take precedence, and undated facts stay
  undated. Occurrence dates can stay at year or month precision, a deadline
  without a known day stays in the claim's words, and a file with an
  unresolved proposed date stays pending for the next import. **This agent’s
  saved memories and MEMORY.md** also works when the file is missing; if
  prompted, install or update the
  [Memory LanceDB plugin](/plugins/memory-lancedb). The import copies the
  original text into private Knowledge without sending it to the Scribe. The
  saved time identifies the source, not the date of the event. **Start again**
  keeps the previous selection; after a file-only import, select **Include this
  agent’s saved memories** to copy them too. If a table has no agent
  assignments, run `openclaw doctor --fix` and restart OpenClaw before
  retrying.
- **Learn from Notion** reads Notion pages, read-only, through the
  [Notion plugin](#the-notion-plugin) and saves the decisions, commitments, and
  project state in them, updating the people, companies, and projects involved.
  Ongoing runs check for new and edited pages daily at 6:00 AM in your time
  zone. Pages already in Knowledge are read again only when they change
  ([scribe progress](#scribe-progress)). Defaults are the pages you edited in
  the last 7 days.
- **Learn from Slack** reads Slack channels through the
  [Slack plugin](#the-slack-plugin) and saves the decisions, commitments, and
  project news discussed there, updating the people, companies, and projects
  involved. Ongoing runs check for new messages on weekdays at 9:30 AM,
  1:30 PM, and 5:30 PM in your time zone. Messages already in Knowledge are
  skipped ([scribe progress](#scribe-progress)). Defaults are every channel the Slack bot is a member of, from the last 7
  days, without the user token or direct messages.

### Scribe progress

Learn from Slack, Mail, Granola and Notion, and Knowledge Consolidation, save
their progress with `knowledge_scribe_checkpoint`: one small entry per channel,
thread, meeting or reviewed page, kept in the private store per agent, not on
vault pages. Entries don't count against page budgets, don't appear in Browse,
and are backed up, restored and removed with the store. Slack and Mail thread
entries are dropped 90 days after the thread's newest message.

An older `Knowledge scribe checkpoint · <scribe>` note page is imported once
by the first run; you can archive it afterwards.

### The Granola plugin

Learn from Granola reads meetings with the tools of the Granola plugin, which
connects to your Granola account through Granola's MCP server. The Scribes tab
checks the plugin and shows one of:

| Shown                                    | Control              |
| ---------------------------------------- | -------------------- |
| Needs the Granola plugin, not installed  | **Install Granola…** |
| Needs the Granola plugin, turned off     | **Turn on Granola…** |
| Installed, not connected to your account | **Connect Granola…** |
| Granola connected                        | None                 |

Each control opens the plugin's page under **Plugins**. **Set up…** stays
disabled until Granola is connected. If the page cannot read the plugin's state
(for example, without `operator.read`), it lets you start; a run without the
plugin stops with `Scribe status: failed`.

The meeting page keeps the Granola ID (the UUID in its `notes.granola.ai/d/…`
link). The meeting notes and the full transcript are retained as originals; a
meeting without a transcript is not ingested.

### Composio and Gmail

Learn from Mail reads Gmail through the [Composio CLI](https://docs.composio.dev/docs/cli)
on the Gateway host. Set it up there before starting the scribe:

1. Install the Composio plugin (`openclaw plugins install @composio/composio`)
   and turn it on. It adds `openclaw composio setup`, `status` and `doctor`.
2. Install the CLI so `composio` is on the Gateway's `PATH`, then run
   `composio login` and `composio link gmail`.

The Scribes tab checks that the Composio plugin is installed and on:

| Shown                                    | Control               |
| ---------------------------------------- | --------------------- |
| Needs the Composio plugin, not installed | **Install Composio…** |
| Needs the Composio plugin, turned off    | **Turn on Composio…** |
| Composio plugin on                       | None                  |

Every run checks the CLI first and stops with `Scribe status: failed` if it is
missing, signed out, or has no Gmail linked; the tab shows **Failing** with the
reason. When several Gmail accounts are linked, give one the `default` alias in
Composio.

The scribe reads Gmail only with the skill's `gmail-read.mjs` script, which runs
three read-only Composio tools: `GMAIL_GET_PROFILE`, `GMAIL_LIST_THREADS` and
`GMAIL_FETCH_MESSAGE_BY_THREAD_ID`. It never sends, drafts, labels, archives, or
deletes mail.

Each run decides which threads to ingest in two steps:

1. **Prefilter.** Listing leaves out Gmail's promotions, social, and forums
   categories, chats, and drafts. Threads whose received mail is all mailing
   lists (`List-Unsubscribe`, `List-Id` or bulk `Precedence`), automated
   senders (such as `no-reply` addresses), calendar notices, or bulk categories
   are skipped. A thread you wrote in is never skipped this way. Updates mail is
   kept, since contracts and document requests arrive there.
2. **Triage.** For each remaining thread, the scribe asks the agent's
   [decision model](/concepts/decision-models) whether it holds something worth
   remembering (a decision, a commitment or request in either direction, news
   about people or projects you work with, an introduction) or is routine. The
   request holds the subject, senders, and short excerpts of the newest
   messages. Without a decision model, or when its answer is unavailable, the
   scribe's own model decides.

Each ingested thread is one source in Knowledge, keyed
`gmail:<address>/<thread id>`, with retained snapshot manifests and the
thread's Gmail link. Senders and recipients are matched to person pages by
their `email:<address>` alias; addresses are never written in page prose.
**Also threads you wrote in** (on by default) also lists threads with mail you
sent, so your own requests and promises are read before anyone replies.

### The Notion plugin

Learn from Notion reads pages with the tools of the Notion plugin
(`@openclaw/notion` from ClawHub), which signs in to Notion's hosted MCP server.
**The connection belongs to the Gateway:** every agent on the Gateway reads
Notion as the person who signed in, and "you" in the options below means that
Notion account. The scribe saves only to the store of the agent it runs for.
The Scribes tab checks the plugin and shows one of:

| Shown                                    | Control             |
| ---------------------------------------- | ------------------- |
| Needs the Notion plugin, not installed   | **Install Notion…** |
| Needs the Notion plugin, turned off      | **Turn on Notion…** |
| Installed, not connected to your account | **Connect Notion…** |
| Notion connected                         | None                |

Each control opens the plugin's page under **Plugins**. **Set up…** stays
disabled until Notion is connected. The tab checks only the Notion plugin's
sign-in, not a connection you added by hand. If the page cannot read the
plugin's state, it lets you start; a run without the plugin stops with
`Scribe status: failed`.

**Which account a scribe reads.** There is one Learn from Notion scribe per
agent. Its prompt names the connection (the MCP server `notion`), and a run
uses only that connection's tools, even when other Notion MCP servers are
available to the agent.

To read another connection, change the `Notion connection:` line in the
**Prompt** before starting, or in the run message on the Automations page. The
scribe keeps a separate checkpoint per connection. An ongoing scribe then shows
`Run message edited by hand, so its settings can't be read` and offers
**Reset…** instead of **Change…**; Reset restores the generated message for the
default settings (the Notion plugin's connection and pages you edited). The
start date does not change.

**Adding another Notion connection.** Add a second MCP server for the same
Notion server and sign in to it:

```bash
openclaw mcp add <name> --url https://mcp.notion.com/mcp --transport streamable-http --auth oauth --include 'notion-get-self,notion-get-tool-access,notion-search,notion-fetch'
openclaw mcp login <name>
```

The tool filter keeps Notion's other tools (about 90) out of every agent's
catalog. Use letters, digits, `-` and `_`, starting with a letter, at most 30
characters, unique among your MCP server names in any letter case; OpenClaw
cuts longer names and adds `-2` to a clash, and the scribe then no longer finds
its tools. **Settings → MCP** can do the same (see
[MCP](/tools/mcp#add-a-server-from-settings)). If a filter leaves out
`notion-get-self`, `notion-search` or `notion-fetch`, a run stops and says the
connection does not offer them. Without `notion-get-tool-access`, the run works
out the plan from its search results.

**One workspace, one scribe per store.** If two connections are signed in to the
same workspace, the second scribe's first run stops and names the connection
that already follows it.

The scribe is told to only call `notion-get-self`, `notion-get-tool-access`,
`notion-search`, and `notion-fetch`, and never to change anything in Notion.
That is an instruction, not a tool restriction: a scribe's automation can use
every tool the agent has.

The start dialog offers:

- **Pages you edited** (default): pages you edited since the start date. Needs a
  Notion Business or Enterprise plan; on another plan a run stops with
  `Scribe status: failed` and tells you to choose the other option.
- **Pages you created**: works on every plan. Reads pages you created since the
  start date and follows each for up to 90 days after you created it. It misses
  pages someone else created that you only edited.
- **Starting from**: the last 7 days (default), the last 30 days, or today.

The scribe reads ordinary pages; database rows, databases, and Notion AI
meeting notes are left out. Each page is one source keyed `notion:<page id>`,
under the workspace source `notion:<workspace id>`. A page missing from a later
listing is never treated as deleted. Signed file, cover, and icon links are
removed before saving; the saved document keeps the page's stable Notion link.

A page that fails three times is left until it changes again, and that run
reports `needs attention`.

When Notion keeps failing (repeated search errors or three unreadable pages in
a row), the run stops with `Scribe status: failed`, says nothing was lost, and
tells you to run it again later (**Run now**, or **Start again…** for a once
scribe) and to check the connection's sign-in (**Plugins → Notion**, or
`openclaw mcp login <name>`).

A scribe stays with one workspace and one Notion user. If its connection is
later signed in to another workspace or person, runs stop and say so. Sign the
original account in again, or follow the new one:

1. Turn the scribe off (**Remove automation…**) and wait until any active run
   has stopped.
2. Ask the agent to reset only that connection's progress with
   `knowledge_scribe_checkpoint` (`scribe: "notion"`). `connectionKey` is the
   lowercase hexadecimal SHA-256 of the exact UTF-8 connection name. Read
   `page/<connectionKey>/` and `capped/<connectionKey>/`, following every
   `next` cursor, remove their keys in batches of at most 100, then remove
   `meta/<connectionKey>`.
3. Start the scribe again.

Other connections' progress and learned Knowledge remain intact; withdrawing a
Knowledge page does not reset this checkpoint.

### The Slack plugin

Learn from Slack reads with the bundled Slack channel plugin's `message`
actions (`channel-list` and `read`). It never posts, reacts, or changes
anything in Slack, and needs no separate Slack token. The Scribes tab checks
that the plugin is installed and on, and that its default Slack account is
configured and running:

| Shown                                 | Control            |
| ------------------------------------- | ------------------ |
| Needs the Slack plugin, not installed | **Install Slack…** |
| Needs the Slack plugin, turned off    | **Turn on Slack…** |
| Installed, no running Slack account   | **Connect Slack…** |
| Slack connected                       | None               |

**Connect Slack…** opens **Settings → Channels**. **Set up…** stays disabled
until the account is running.

The start dialog offers:

- **Starting from**: the last 7 days (default), the last 30 days, or today.
- **Also channels your user token can access** (off by default): also reads
  every channel the account's user token can access, beyond the channels the
  bot is in. Disabled when the account has no user token. An account without a
  bot token can only be read as the user: **Start** stays disabled until you
  turn this on, and a run without it stops with `Scribe status: failed`.
- **Direct messages and group DMs** (off by default): also reads the direct
  messages and group DMs the token can read.

Archived channels are skipped. Each channel is one source keyed
`slack:<team>/<channel>`; a message missing from a later read is never treated
as deleted. Each run re-reads the last 3 days of a channel, so older edits are
not reconciled. Threads with a reply in the last 90 days are re-read in turn; a
reply to a thread quiet for longer is missed. A newly joined channel is read on
the next run.

## Start a scribe

Select **Set up…**, **Copy memories…**, or **Turn on…**, choose options, and
start. Running a scribe once needs `operator.write`. An ongoing scribe is an
automation, so starting or changing one needs `operator.admin`; without it, the
dialog only offers **Once**.

The dialog's **Prompt** area shows the text the scribe gets: the full message
for a once run, or the run message of every scheduled run. Expand it to read or
edit it. After a hand edit, changing a choice no longer regenerates it; **Use
generated prompt** or switching between once and ongoing discards your edits.

1. Knowledge creates a session titled `Scribe · <title>` for the viewed agent,
   or reuses the scribe's session (restoring it if archived).
2. A once scribe gets the prompt in that session, does its work, and reports
   back. No vault content is included.
3. For an ongoing scribe, the page creates an automation named
   `Knowledge scribe · <title>` with your administrator access and requests its
   first run. Because the automation is yours rather than one an agent created,
   its scheduled runs can read channel plugins such as Slack.

On a shared Gateway, viewing a scribe does not transfer its ownership or
private access. Each run of an ongoing scribe starts in a new session under the
scribe's session: it keeps that session's private access, workspace and model
settings, but not earlier runs' history. Open a run from **Recent runs** to read
what it did. Ongoing scribes also appear on the Automations page.

<a id="example-prompt" />

### Example run message

Turning on **Knowledge Consolidation** with the weekly default creates an
automation on cron `45 3 * * 0` in your time zone whose run message is:

```text
Scheduled run of the Knowledge scribe "Knowledge Consolidation". Don't ask questions: nobody is watching this turn.

Settings:
- Each run: retire 15 written Timelines and review 6 pages.

Steps:
1. Call knowledge_status. Go on when the scope is private and writes are enabled; a never-written store reports "unprovisioned" and is created by your first Knowledge call. Otherwise stop: ...
2. Follow every step of the "Scribe runs" section of the knowledge-claim-consolidation skill: link and retire unlinked claims, retire written Timelines, and review pages. Do each step even when no claim is left to link. ...
3. End your reply with one line: `Scribe status: on — <one sentence with counts: claims examined, linked, superseded, withdrawn and left; Timelines retired and left; pages reviewed, changed and left unchanged>`.
...
```

Use **Change…** next to **Schedule** to change when it runs. Learn from chat
history and the source scribes (Granola, Mail, Notion, Slack) also have
**Change…** next to **Settings** to change what they read. Edit the
run message on the Automations page to change anything else.

## After updating OpenClaw

A newer Knowledge can generate a different run message. Automations that an
agent created run with that turn's account authority, which cannot read channel
plugins such as Slack on a schedule.

### Upgrade an earlier automation

A scribe on an automation an agent created shows **Upgrade available** and
offers **Upgrade automation…**. Confirming replaces it with one you own in the
same session, keeping the schedule, run message, on or off state and saved
options. Runs then use the model account of the administrator who upgraded it,
and **Recent runs** starts over. **Repair** on such a scribe upgrades it the
same way and turns it on.

### Updates the page makes on its own

When an administrator opens the Scribes tab, each ongoing scribe on an
administrator's automation is brought up to date in place: duplicate
automations are reduced to one, later runs start in fresh sessions, and an
unchanged run message from an earlier Knowledge is replaced with the new one.
The schedule and disabled state are kept. A failed update is shown once per
automation revision.

A run message that differs from what this version generates is never replaced
on its own. When it carries wording the installed Knowledge has replaced, the
scribe shows **New run instructions** and offers **Replace with new…**, which
lists the changed lines before saving.

<a id="review-earlier-conversation-learning" />

### Review earlier chat history imports

If an earlier run learned from another agent's sessions, later runs ignore
those checkpoint entries but do not remove the claims. Use the affected
agent's `Knowledge scribe checkpoint · Learn from conversations` note and claim
citations to find them, then withdraw or correct them. See
[Corrections](/plugins/knowledge/corrections).

## States

Choose **Stop** on the **Learn from Memory** card (or in the **Waiting for a
reply** notice) to cancel an import. With several imports active, **Stop**
appears only when session history identifies the running one. **Stop** cancels
only the import; if it was waiting behind a question, you see "Import stopped."
and the question continues. To retry, choose
**Start again…** with the same sources. If OpenClaw can't confirm the import
stopped, open the session to check.

| State             | Meaning                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Available         | No scribe session, a session that never received its prompt, or an ongoing scribe that was turned off.                                      |
| Starting          | A once scribe's session received its prompt but has not reported its status yet.                                                            |
| On                | Its automation is enabled and the last run did not fail.                                                                                    |
| Needs attention   | Its last run reported `needs attention`: it finished without doing its work, and nothing outside the run held it back.                      |
| Disabled          | Its automation is disabled.                                                                                                                 |
| Stopped           | A running Memory import was canceled before it reported a result, and no other import is active. Choose **Start again…** to retry.          |
| Failing           | A run failed, the scheduler disabled the automation after repeated failures, or a one-time run was interrupted before reporting its result. |
| Done              | A once scribe finished.                                                                                                                     |
| Session not found | The automation exists but its session was archived or deleted. Repair restores an archived one or starts a new one.                         |

Each scribe turn ends its reply with a status line, such as
`Scribe status: done — read 3 files, saved 12 items`, with state `on`, `done`,
`failed`, or `needs attention`. The tab combines it with the automation's
state. **Done** counts the records the scribe saved that are still visible in
the selected store.

Per-run targets:

| Scribe             | Scheduled run                                         | One-time run          |
| ------------------ | ----------------------------------------------------- | --------------------- |
| Learn from Granola | 4 meetings                                            | Every pending meeting |
| Learn from Mail    | 10 threads, oldest change first; triages at most 80   | Every listed thread   |
| Learn from Notion  | 8 pages, oldest edit first; fetches at most 40        | Every listed page     |
| Learn from Slack   | 6 channels with new messages, oldest checkpoint first | Every channel         |

A listing uses at most 40 Notion searches. In **Pages you edited** a longer
listing continues on the next run. In **Pages you created** the scribe then
follows only the pages it could list and names the date (`followedFrom`) in
each run's result.

A Learn from Granola run reports `needs attention` when it left meetings pending
and ingested none. A meeting stays pending while it is still being recorded,
its transcript is not ready, or verification still fails.

A Learn from Notion run reports `needs attention` when a day held 50 or more
results, when a page failed for the third time, or when the created listing
needs more than 40 searches. A failed run appends such reasons to its status
line as `; also: <reasons>`.

## Controls

Open a scribe for its schedule, settings, next and last run, model, failure
alert, and recent runs. Source scribes also show their plugin's state; for
Slack, whether the account has a bot token and a user token.

| Control            | Effect                                                                                                                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run now            | Requests a run. It can wait for scheduler capacity and does not start a second run while one is in progress.                                                                                                                                                                                                    |
| Disable / Enable   | Disables or enables scheduled runs. **Stop and disable** also requests cancellation of a running run. Enable does not resume a cancelled run.                                                                                                                                                                   |
| Change…            | Next to **Schedule**: picks an offered or custom schedule (every day, weekdays or once a week, at one time) and a time zone. Keeps the run message, except that an unedited Knowledge Consolidation message takes the run amounts of the new schedule. Not shown until an agent-created automation is upgraded. |
| Change… (Settings) | For source scribes and Learn from chat history: changes what later runs read and regenerates the run message. Changing which Notion pages restarts the listing from the start date. After a hand edit, **Reset…** replaces the message with the default one, after listing the changed lines.                   |
| Remove automation… | Removes the automation and requests cancellation of any active run. The session is kept.                                                                                                                                                                                                                        |
| Open session       | Opens the scribe's session.                                                                                                                                                                                                                                                                                     |
| Open run           | In **Recent runs**: opens a run on the Automations page.                                                                                                                                                                                                                                                        |
| Replace with new…  | Lists the changed lines and saves the new run message when you confirm.                                                                                                                                                                                                                                         |
| Repair             | Restores an archived session and turns the automation on, or declares the automation again as yours (in a new session if the old one was deleted), keeping its schedule, run message and options. For an agent-created automation it asks for the same confirmation as **Upgrade automation…**.                 |
| Start again…       | Opens the start dialog for a stopped import or a failing scribe without an automation, in the same session.                                                                                                                                                                                                     |

Controls that change an automation need a Gateway administrator. A write is
rejected if the automation changed since the page read it; reopen the scribe to
see its current state.

## Limits

- The Scribes tab rereads scribe state about every 30 seconds while visible.
- Conversation counts and the `MEMORY.md` size come from Gateway reads; a count
  the Gateway cannot provide is left out.
- The tab reads status lines from the session's last 100 messages, and for an
  ongoing scribe from the last 20 messages of its latest run.
- Renaming an ongoing scribe's session is safe. A scribe without an automation
  is found by its `Scribe · <title>` name; renaming that session starts a new
  one next time.
- Notion's search returns at most 50 results without saying when it left some
  out. The scribe narrows its date windows to a single day; pages beyond 50 in
  one day (for example after a bulk edit or database import) are not read until
  they change again.
- **Pages you created** follows a page for up to 90 days, fewer when listing 90
  days needs more than 40 searches. No setting changes this.
- An edit that Notion's search shows more than a day late can be missed until
  the page is edited again.
- A very large Notion page can come back in part; text beyond 400,000 bytes is
  cut, and the saved document says so.
- After you withdraw or correct a claim from a Notion page, a later edit of the
  page does not save it again unless the edit reworded it heavily. Withdrawn
  relationships can come back after an edit.
- One Learn from Notion scribe per agent, on the Notion plugin's account.
- The start date is fixed when a source scribe first runs.

## Related

- [Ingestion workflows](/plugins/knowledge/ingestion)
- [Maintenance](/plugins/knowledge/maintenance)
- [Control UI](/plugins/knowledge/control-ui)
