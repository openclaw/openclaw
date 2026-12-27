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
bundled skill, once or on a schedule, and saves what it finds to the viewed
agent's store. Part of the [Knowledge plugin](/plugins/knowledge) guide.

Open **Knowledge** in the Control UI and select the **Scribes** tab.
**Available** lists scribes you can start. **On** lists the rest.

If the agent's tool policy excludes a tool the scribe needs, setup names the
missing tools and starts nothing. Choose another agent, or ask an administrator to
review the tool policy.

## Automatic weekly review

When an administrator connects to the Control UI, Knowledge schedules
**Knowledge Consolidation** for the default agent. It uses that administrator's
model account and runs on Sundays at 3:45 a.m. in their time zone. Choose **Run
now** to review sooner.

Setup needs a writable store and the agent's review tools. If you remove the
automation, it stays removed while the agent keeps the scribe session under its
original title. If setup stopped before scheduling, choose **Turn on** next to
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
  [maintenance](/plugins/knowledge/maintenance) left unlinked, creates missing
  pages, replaces outdated status claims, and reviews pages. A weekly run aims to
  retire 15 written Timelines and review 6 pages; a nightly run, 10 and 5.
  Both start at 3:45 AM. Nightly uses more tokens.
- **Learn from chat history** saves decisions, preferences, commitments, and
  lessons. Defaults: this agent’s active chats from the last 30 days, daily at
  4 AM. See **Recent runs** for remaining chats. Later runs skip unchanged chats
  and retry incomplete reads.
- **Learn from Granola** turns each meeting into a meeting page and saves its
  decisions and commitments. It needs the [Granola plugin](#the-granola-plugin).
  Ongoing runs check on weekdays at 10 AM, 2 PM, and 6 PM. Defaults are meetings
  you recorded or were invited to, from the last 7 days.
- **Learn from Mail** reads Gmail through the
  [Composio CLI](#composio-and-gmail) and saves decisions, commitments, and news.
  Ongoing runs check on weekdays at 8 AM, 12 PM, and 4 PM. Defaults are the last
  7 days, including threads you wrote in.
- **Learn from Memory** copies `memory-core` notes into Knowledge once. See
  [Learn from Memory](#learn-from-memory).
- **Learn from Notion** reads pages through the
  [Notion plugin](#the-notion-plugin) and saves decisions, commitments, and
  project state. Ongoing runs check daily at 6:00 AM. Defaults are pages you
  edited in the last 7 days.
- **Learn from Slack** reads channels through the
  [Slack plugin](#the-slack-plugin) and saves decisions, commitments, and project
  news. Ongoing runs check on weekdays at 9:30 AM, 1:30 PM, and 5:30 PM. Defaults
  are every channel the bot is in, from the last 7 days.

Times are in your time zone. Source scribes also update the people, companies,
and projects involved.

### Learn from Memory

Your original Memory files stay intact. **Memory notes** includes notes under
`memory/` and configured extra paths. File exclusions still apply.

**This agent's saved memories and MEMORY.md** also works when the file is missing.
If prompted, install or update the
[Memory LanceDB plugin](/plugins/memory-lancedb). If a table has no agent
assignments, run `openclaw doctor --fix` and restart OpenClaw before retrying.
This option copies the text into private Knowledge without sending it to the
scribe.

A daily note's filename dates the note, not its facts, unless the text says so.
Undated facts stay undated.

**Start again** skips unchanged files that already finished and keeps the previous
selection. After a file-only import, select **Include this agent's saved
memories** to copy them too.

### Scribe progress

Scribes remember what they have read, so later runs skip it. A mail thread
or Notion page is read again only when it changes.
Keep the original and numbered **Learn from conversations** checkpoint notes
active. Archiving them can make chat history appear unread again.

Other scribes that import an older checkpoint note into private store progress
no longer need that note after import.

### The Granola plugin

Learn from Granola reads meetings with the tools of the Granola plugin. The
Scribes tab shows one of:

| Shown                                    | Control              |
| ---------------------------------------- | -------------------- |
| Needs the Granola plugin, not installed  | **Install Granola…** |
| Needs the Granola plugin, turned off     | **Turn on Granola…** |
| Installed, not connected to your account | **Connect Granola…** |
| Granola connected                        | None                 |

Each control opens the plugin's page under **Plugins**. **Set up…** stays
disabled until Granola is connected.

The meeting notes and the full transcript are kept as originals. A meeting without
a transcript is not ingested.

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

The scribe only reads Gmail. It never sends, drafts, labels, archives, or deletes
mail.

Each run chooses threads in two steps:

1. **Prefilter.** It skips Gmail's promotions, social, and forums categories,
   chats, drafts, mailing lists, automated senders, and calendar notices. A thread
   you wrote in is never skipped this way.
2. **Triage.** The agent's [decision model](/concepts/decision-models) decides
   whether each remaining thread is worth remembering. It receives the subject,
   senders, and short excerpts of the newest messages. Without a decision model,
   the scribe's own model decides.

**Also threads you wrote in** (on by default) includes threads with mail you sent,
so your own requests and promises are read before anyone replies.

### The Notion plugin

Learn from Notion reads pages with the tools of the Notion plugin
(`@openclaw/notion` from ClawHub). **The connection belongs to the Gateway:**
every agent on the Gateway reads Notion as the person who signed in, and "you" in
the options below means that Notion account. The scribe saves only to the store of
the agent it runs for. The Scribes tab shows one of:

| Shown                                    | Control             |
| ---------------------------------------- | ------------------- |
| Needs the Notion plugin, not installed   | **Install Notion…** |
| Needs the Notion plugin, turned off      | **Turn on Notion…** |
| Installed, not connected to your account | **Connect Notion…** |
| Notion connected                         | None                |

Each control opens the plugin's page under **Plugins**. **Set up…** stays
disabled until Notion is connected.

There is one Learn from Notion scribe per agent. It uses only the connection named
in its prompt, by default the MCP server `notion`.

The scribe is told to only call `notion-get-self`, `notion-get-tool-access`,
`notion-search`, and `notion-fetch`, and never to change anything in Notion.
That is an instruction, not a tool restriction: a scribe's automation can use
every tool the agent has.

**Read another Notion connection.** Add a second MCP server and sign in to it:

```bash
openclaw mcp add <name> --url https://mcp.notion.com/mcp --transport streamable-http --auth oauth --include 'notion-get-self,notion-get-tool-access,notion-search,notion-fetch'
openclaw mcp login <name>
```

The filter keeps Notion's other tools out of every agent's catalog. The name must
start with a letter, use only letters, digits, `-`, and `_`, have at most 30
characters, and be unique among your MCP servers in any letter case. You can also
add the server in **Settings → MCP** (see
[MCP](/tools/mcp#add-a-server-from-settings)).

Then change the `Notion connection:` line in the **Prompt** before starting, or in
the run message on the Automations page. An ongoing scribe then shows
`Run message edited by hand, so its settings can't be read` and offers
**Reset…**, which restores the default settings.

If two connections are signed in to the same workspace, the second scribe's first
run stops and names the connection that already follows it.

The start dialog offers:

- **Pages you edited** (default): pages you edited since the start date. Needs a
  Notion Business or Enterprise plan; on another plan a run stops with
  `Scribe status: failed` and tells you to choose the other option.
- **Pages you created**: works on every plan. Reads pages you created since the
  start date and follows each for up to 90 days after you created it. It misses
  pages someone else created that you only edited.
- **Starting from**: the last 7 days (default), the last 30 days, or today.

The scribe reads ordinary pages. Database rows, databases, and Notion AI meeting
notes are left out. A page missing from a later listing is never treated as
deleted.

A page that fails three times is left until it changes again. When Notion keeps
failing, the run stops with `Scribe status: failed`; nothing is lost. Check the
sign-in under **Plugins → Notion** or with `openclaw mcp login <name>`, then
choose **Run now** or **Start again…**.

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

What the scribe already learned stays in Knowledge.

### The Slack plugin

Learn from Slack reads with the bundled Slack channel plugin and needs no separate
Slack token. It never posts, reacts, or changes anything in Slack. The default
Slack account must be configured and running. The Scribes tab shows one of:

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

Archived channels are skipped. A message missing from a later read is never
treated as deleted. Each run re-reads the last 3 days of a channel, so later edits
to older messages are missed. Replies to a thread that was quiet for more than 90
days are missed too.

## Start a scribe

Choose **Set up…**, **Copy memories…**, or **Turn on…**. **Once** requires
`operator.write` and reports in `Scribe · <title>`. Starting or changing an
ongoing automation requires `operator.admin`. Viewing it grants no ownership or
private access.

Editing **Prompt** stops option changes from updating it. **Use generated
prompt** or switching modes discards edits.

Starting `Knowledge scribe · <title>` requests its first run. Each run opens a
fresh session under **Recent runs**. Manage the job in **Automations**.

### Keep caught up

Choose **The beginning** for ongoing chat learning that continues in batches, then wakes on activity.
The schedule checks for missed work. Existing jobs keep their instructions and
schedule until you choose **Keep caught up**. Review the replacement first.

Each batch bills your model without a daily cap. The scribe estimates remaining
work from recent runs. **Disable** pauses learning.

Automatic recovery requires an HTTP 429 with OpenAI-style `rate_limit_exceeded`
code, `tokens` or `requests` type, and a valid `Retry-After` or `retry-after-ms`
header. A wait alone is not enough. A provider refusal to retry or conflicting
failures pause learning. Otherwise, the scribe waits at least as long as the
provider asks and retries from saved progress. Repeated limits
increase the wait up to an hour, or longer if the provider requires it.
Learning pauses after three consecutive throttled batches that save no chats.
Saving a chat resets that count, but not the retry delay. Check whether a
single request exceeds the provider limit before choosing **Enable**.
Billing, quota and unclear limits pause learning immediately. Other failures
pause learning if they bring the normal failure streak to three or more.

<a id="example-prompt" />

### Example run message

Turning on **Knowledge Consolidation** with the weekly default creates an
automation on cron `45 3 * * 0` in your time zone whose run message is:

```text
Scheduled run of the Knowledge scribe "Knowledge Consolidation". Don't ask questions: nobody is watching this turn.

Settings:
- Each run: retire 15 written Timelines and review 6 pages.

Steps:
1. Call knowledge_status. ...
2. Follow every step of the "Scribe runs" section of the knowledge-claim-consolidation skill ...
3. End your reply with one line: `Scribe status: on — ...`.
...
```

Use **Change…** beside **Schedule** for timing or **Settings** for sources
(chat history, Granola, Mail, Notion, Slack). Edit other instructions in **Automations**.

<a id="updates-the-page-makes-on-its-own" />

## After updating OpenClaw

Opening **Scribes** as an administrator updates unedited instructions without
changing schedules, enabling jobs, or opting into **Keep caught up**.

A run message you edited is never replaced on its own. If it uses outdated
wording, the scribe shows **New run instructions** and offers **Replace with
new…**, which lists the changed lines before saving.

### Upgrade an earlier automation

An automation that an agent created cannot read channel plugins such as Slack on a
schedule. The scribe shows **Upgrade available** and offers **Upgrade
automation…**, which replaces it with one you own. The schedule, run message, on
or off state, and options are kept. Later runs use your model account, and
**Recent runs** starts over.

<a id="review-earlier-conversation-learning" />

### Review earlier chat history imports

If an earlier run learned from another agent's sessions, those claims stay in
Knowledge. Use the affected agent's `Knowledge scribe checkpoint · Learn from
conversations` note and claim citations to find them, then withdraw or correct
them. See [Corrections](/plugins/knowledge/corrections).

## States

| State             | Meaning                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Available         | Not started, or an ongoing scribe that was turned off.                                                                  |
| Starting          | A once scribe is running and has not reported its status yet.                                                           |
| On                | Its automation is enabled and the last run did not fail.                                                                |
| Needs attention   | Its last run finished without doing its work. Open the run to see why.                                                  |
| Disabled          | Its automation is disabled.                                                                                             |
| Stopped           | A Memory import was canceled before it reported a result. Choose **Start again…** to retry.                             |
| Failing           | A run failed, repeated failures disabled the automation, or a one-time run was interrupted.                             |
| Done              | A once scribe finished.                                                                                                 |
| Session not found | The automation exists but its session was archived or deleted. **Repair** restores an archived one or starts a new one. |

To cancel a Memory import, choose **Stop** on the **Learn from Memory** card. If
OpenClaw can't confirm that the import stopped, open the session to check.

Each run ends its reply with a status line, such as
`Scribe status: done — read 3 files, saved 12 items`.

Per-run targets:

| Scribe                  | Scheduled run                                                 | One-time run          |
| ----------------------- | ------------------------------------------------------------- | --------------------- |
| Learn from chat history | The beginning with inventory support: up to 8 chats per batch | Every pending chat    |
| Learn from Granola      | 4 meetings                                                    | Every pending meeting |
| Learn from Mail         | 10 threads, oldest change first; triages at most 80           | Every listed thread   |
| Learn from Notion       | 8 pages, oldest edit first; fetches at most 40                | Every listed page     |
| Learn from Slack        | 6 channels with new messages, oldest checkpoint first         | Every channel         |

A Granola run reports `needs attention` when it left meetings pending and ingested
none. A meeting stays pending while it is being recorded or its transcript is not
ready.

A Notion run reports `needs attention` when a day held 50 or more results, when a
page failed for the third time, or when the listing of created pages needs more
than 40 searches.

## Controls

Open a scribe for its schedule, settings, next and last run, model, failure
alert, and recent runs.

| Control            | Effect                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run now            | Requests a run. It does not start a second run while one is in progress.                                                                                                                 |
| Disable / Enable   | Disables or enables scheduled runs. **Stop and disable** also cancels a running run.                                                                                                     |
| Change…            | Next to **Schedule**: picks a schedule and time zone. Next to **Settings**: changes what later runs read. Changing which Notion pages it reads restarts the listing from the start date. |
| Reset…             | Replaces a run message you edited with the default one, after listing the changed lines.                                                                                                 |
| Remove automation… | Removes the automation and cancels any active run. The session is kept.                                                                                                                  |
| Open session       | Opens the scribe's session.                                                                                                                                                              |
| Open run           | In **Recent runs**: opens a run on the Automations page.                                                                                                                                 |
| Replace with new…  | Lists the changed lines and saves the new run message when you confirm.                                                                                                                  |
| Repair             | Restores the session, or starts a new one, and turns the automation on. Keeps its schedule, run message, and options.                                                                    |
| Start again…       | Opens the start dialog for a stopped import or a failing once scribe.                                                                                                                    |

Controls that change an automation need `operator.admin`. If the automation
changed since the page read it, the change is rejected; reopen the scribe.

## Limits

- The start date is fixed when a source scribe first runs.
- Renaming a once scribe's session makes the next start create a new one.
- Notion returns at most 50 results per search. Pages beyond 50 changed in one day,
  for example after a bulk edit, are not read until they change again.
- An edit that Notion's search shows more than a day late can be missed until the
  page is edited again.
- Notion page text beyond 400,000 bytes is cut, and the saved document says so.
- A claim you withdrew or corrected does not come back after a later Notion edit
  unless the edit reworded it heavily. Withdrawn relationships can come back.

## Related

- [Ingestion workflows](/plugins/knowledge/ingestion)
- [Maintenance](/plugins/knowledge/maintenance)
- [Control UI](/plugins/knowledge/control-ui)
