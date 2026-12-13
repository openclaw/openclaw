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
  - You are writing a plugin that offers a scribe on the Scribes tab
title: "Knowledge scribes"
sidebarTitle: "Scribes"
---

A scribe is a session you own that Knowledge starts for you. It follows a
skill that ships with Knowledge, once or on a schedule, and saves what it finds
to the viewed agent's store. Part of the [Knowledge plugin](/plugins/knowledge)
guide.

Open **Knowledge** in the Control UI and select the **Scribes** tab. Scribes
that are starting, on, disabled, failing, or whose session is not found are listed under
**On**. Scribes for plugins and skills you installed are under **Suggested for
what you installed** (see [Suggested scribes](#suggested-scribes)). The rest are
under **Available**, including a once scribe that is done, which can be started
again.

Before starting Learn from Memory, Learn from chat history, or Knowledge
Consolidation, the page checks the viewed agent's configured tool policy against
the tools that scribe requires. If a required tool is excluded, setup stays open,
names the missing tools, and starts no session or automation. Choose an agent
with the required tools, or ask an administrator to review its tool policy.
Private writable Knowledge access alone does not make those tools available.
This check does not grant tools or replace the run's session, sandbox, and access
checks.

## The scribes

| Scribe                  | Runs            | Options                                                                          | Skill                           |
| ----------------------- | --------------- | -------------------------------------------------------------------------------- | ------------------------------- |
| Knowledge Consolidation | Ongoing         | Weekly or nightly                                                                | `knowledge-claim-consolidation` |
| Learn from chat history | Once or ongoing | Active only, or active and archived; starting 30 days, 90 days, all, or today    | `knowledge-ingest`              |
| Learn from Granola      | Once or ongoing | Your meetings, or every meeting you can read; starting 7 days, 30 days, or today | `knowledge-meeting-ingest`      |
| Learn from Mail         | Once or ongoing | Starting 7 days, 30 days, or today; threads you wrote in                         | `knowledge-source-ingest`       |
| Learn from Memory       | Once            | `MEMORY.md`, daily notes, and the Dreaming diary (`DREAMS.md`)                   | `knowledge-ingest`              |
| Learn from Notion       | Once or ongoing | Pages you edited, or pages you created; starting 7 days, 30 days, or today       | `knowledge-source-ingest`       |
| Learn from Slack        | Once or ongoing | Starting 7 days, 30 days, or today; Slack user token; direct messages            | `knowledge-source-ingest`       |

- **Knowledge Consolidation** files claims that
  [maintenance](/plugins/knowledge/maintenance) left unlinked, creates pages for
  subjects that deserve one, supersedes status snapshots by their outcome,
  records outcomes in page State, retires written Timelines, and reviews pages
  so each reads as a current explanation. It runs on its own schedule: weekly
  on Sundays at 3:45 AM in your time zone by default, or nightly at 3:45 AM,
  after maintenance links what it can. A weekly run works toward retiring 15
  written Timelines and reviewing 6 pages; a nightly run, 10 and 5. Each run is
  one agent reply that reviews every unlinked claim, so nightly uses more tokens.
  Maintenance itself never starts it.
- **Learn from chat history** saves the decisions, preferences, commitments,
  and lessons from sessions belonging to the agent running the scribe.
  This applies even when session tools normally allow cross-agent reads.
  Ongoing runs check for newly finished
  sessions daily at 4:00 AM in your time zone. Sessions already learned from
  are skipped. If a listed session disappears before its history can be read,
  the scribe skips it without advancing its checkpoint and continues with the
  remaining sessions. A page narrowed to the history tool's byte budget is
  continued with its returned offset. Clipped text gets one same-offset retry
  with a one-message window and the supported larger text cap. If it is still
  incomplete, that conversation stays pending with its checkpoint unchanged;
  the scribe processes the other conversations and reports **Needs attention**,
  including how many remain incomplete. A later run can retry them. Only a
  completely read window publishes its lessons and checkpoint together. The
  checkpoint records the last message read and the activity time
  from the session list. An unchanged listing is already covered. Replaying a
  published window returns its original receipt and adds zero claims. When only
  the activity time changes, a reread refreshes that time on the checkpoint.
  Existing Markdown checkpoints retain their cursor, and incremental reads stop
  at the last learned message. Defaults
  are active sessions from the last 30 days.
- **Learn from Granola** turns each Granola meeting into a meeting page, updates
  the people, companies, and projects it discusses, and saves its decisions and
  commitments, through the [Granola plugin](#the-granola-plugin). Ongoing runs
  check for finished meetings on weekdays at 10 AM, 2 PM, and 6 PM in your time
  zone. Meetings already in Knowledge are skipped, and a meeting still being
  recorded waits for a later run. It saves each meeting's outcome as it goes
  (see [Scribe progress](#scribe-progress)), so an interrupted run resumes. Defaults are your meetings (recorded by you or with you invited)
  from the last 7 days.
- **Learn from Mail** reads Gmail, read-only, through the
  [Composio CLI](#composio-and-gmail), picks the threads worth remembering, and
  saves their decisions, commitments in both directions, and news, updating the
  people, companies, and projects involved. Ongoing runs check for new mail on
  weekdays at 8 AM, 12 PM, and 4 PM in your time zone. It saves each thread it
  triaged and its outcome as [scribe progress](#scribe-progress), so a thread
  is read again only when it gets new mail. Defaults are the last 7 days, including threads you wrote in.
- **Learn from Memory** brings `memory-core` notes into Knowledge once and
  saves progress as each file finishes. **Daily notes** includes notes saved by
  `/new` and `/reset`. After a Gateway restart,
  [restart recovery](/gateway/restart-recovery#automatic-resume) continues
  eligible runs in the same session. The import skips unchanged files
  it already finished and checks any unfinished or changed files. You can also
  start it again with the same files selected. In an OpenClaw model session, the
  reply reports what this run checked and processed, not earlier import counts.
  Your original Memory files stay intact.
  The import checks private write access before reading the workspace. It saves facts cited
  from a selected file before marking that file complete.
- **Learn from Notion** reads Notion pages, read-only, through the
  [Notion plugin](#the-notion-plugin) and saves the decisions, commitments, and
  project state in them, updating the people, companies, and projects involved.
  Ongoing runs check for new and edited pages daily at 6:00 AM in your time
  zone. Pages already in Knowledge are read again only when they change. It
  saves each page's outcome as [scribe progress](#scribe-progress), so a run
  continues where the last one stopped without growing a vault note. Defaults are the pages you edited in the last 7 days.
- **Learn from Slack** reads Slack channels through the
  [Slack plugin](#the-slack-plugin) and saves the decisions, commitments, and
  project news discussed there, updating the people, companies, and projects
  involved. Ongoing runs check for new messages on weekdays at 9:30 AM,
  1:30 PM, and 5:30 PM in your time zone. Messages already in Knowledge are
  skipped. It saves the newest message ingested in each channel and thread as
  [scribe progress](#scribe-progress), so a run continues where the last one
  stopped.
  Defaults are every channel the Slack bot is a member of, from the last 7
  days, without the user token or direct messages.

### Scribe progress

Learn from Slack, Mail, Granola and Notion, and Knowledge Consolidation, save their
progress with `knowledge_scribe_checkpoint`: one small entry per channel,
thread, meeting or reviewed page. The entries live in the private store's
`state.sqlite`, separately for each agent, not on vault pages, so they never
count against a page's body budget and don't appear in Browse. They are backed
up, restored and removed with the store. Slack and Mail thread entries are
dropped 90 days after the thread's newest message. Date-only expiry lasts through
the named day in the `timezone` passed to checkpoint reads and records (an IANA
zone; UTC when omitted). Scribes pass the owner's configured time zone.

Earlier versions of Slack, Mail, Granola and Knowledge Consolidation kept this progress on a vault note page,
`Knowledge scribe checkpoint · <scribe>`. The first run after an update imports
that page once and then leaves it unchanged; you can archive it afterwards.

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

Each control opens the plugin's page under **Plugins**, where you install it,
turn it on, or sign in. **Set up…** stays disabled until Granola is connected.
If the page cannot read the plugin's state (for example, without
`operator.read`), it shows nothing and lets you start; a run without the plugin
stops with `Scribe status: failed` and says the plugin is not connected.

The scribe keeps the meeting's Granola ID (the UUID in its
`notes.granola.ai/d/…` link) on the meeting page. It retains the meeting notes
and the full transcript as originals; a meeting without a transcript is not
ingested.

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

The page can't see the CLI's sign-in or which accounts are linked, so every run
checks them first and stops with `Scribe status: failed`, saying whether the
CLI is missing, signed out, or has no Gmail linked. The tab shows that as
**Failing** with the reason. When several Gmail accounts are linked, give one
the `default` alias in Composio.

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
   about people or projects you work with, an introduction) or is routine, and
   what kind of mail it is. The request holds the subject, senders, and short
   excerpts of the newest messages, and goes to the decision provider the agent
   uses. Without a decision model, or when its answer is unavailable, the
   scribe's own model applies the same criteria.

Each ingested thread is one source in Knowledge, keyed
`gmail:<address>/<thread id>`, with retained snapshot manifests and the
thread's Gmail link. Senders and recipients are matched to person pages by
their `email:<address>` alias. Email addresses are never written in page
prose. **Also threads you wrote in** (on by default) also lists threads with
mail you sent, so your own requests and promises are read even before anyone
replies; your replies in threads you received are read either way.

### The Notion plugin

Learn from Notion reads pages with the tools of the Notion plugin
(`@openclaw/notion` from ClawHub), which signs in to Notion's hosted MCP server.
**The connection belongs to the Gateway:** every agent on the Gateway reads
Notion as the person who signed in. It is not a separate credential per person,
and "you" in the options below means that Notion account. The scribe saves only
to the store of the agent it runs for. The Scribes tab checks the plugin and
shows one of:

| Shown                                    | Control             |
| ---------------------------------------- | ------------------- |
| Needs the Notion plugin, not installed   | **Install Notion…** |
| Needs the Notion plugin, turned off      | **Turn on Notion…** |
| Installed, not connected to your account | **Connect Notion…** |
| Notion connected                         | None                |

Each control opens the plugin's page under **Plugins**, where you install it,
turn it on, or sign in. **Set up…** stays disabled until Notion is connected.
The tab checks only the Notion plugin's sign-in, not a connection you added by
hand. If the page cannot read the plugin's state, it shows nothing and lets you
start; a run without the plugin stops with `Scribe status: failed` and says the
Notion connection is not connected.

**Which account a scribe reads.** There is one Learn from Notion scribe per
agent, and it reads the Notion plugin's account. Its prompt names that
connection (the MCP server `notion`), and a run uses only that connection's
tools. If the Gateway has other Notion MCP servers, the scribe does not read
them, even though their tools are available to the agent.

**The connection is the one the prompt names.** The prompt can be edited. If you
change the `Notion connection:` line in the **Prompt** before starting, or in
the run message on the Automations page, to name another Notion MCP server,
that scribe reads the named server from then on and keeps a separate checkpoint
for it in the store's SQLite database. For an
ongoing scribe the Scribes tab then shows `Run message edited by hand, so its
settings can't be read`, offers no **Change…** next to **Settings**, and offers
**Reset…**, which replaces the whole message with the one Knowledge generates
for the default settings. That puts the connection back to the Notion plugin's,
and also puts which pages it reads back to the pages you edited. The start date
does not change: it was fixed when the scribe first ran.

**Adding another Notion connection.** Add a second MCP server for the same
Notion server and sign in to it:

```bash
openclaw mcp add <name> --url https://mcp.notion.com/mcp --transport streamable-http --auth oauth --include 'notion-get-self,notion-get-tool-access,notion-search,notion-fetch'
openclaw mcp login <name>
```

The tool filter keeps Notion's other tools (about 90) out of every agent's
catalog. Choose a simple name: letters, digits, `-` and `_`, starting with a
letter, at most 30 characters, and different from your other MCP server names
even in another letter case. OpenClaw cuts longer names and adds `-2` to a name
that clashes, and the scribe then no longer finds the tools its prompt names.
**Settings → MCP** can do the same in two steps: add the server, then set its
tool filter and turn on OAuth in its editor, and sign in (see [MCP](/tools/mcp#add-a-server-from-settings)).
If a filter leaves out `notion-get-self`, `notion-search` or `notion-fetch`, a
run stops and says the connection does not offer them. Without
`notion-get-tool-access`, the run works out the plan from its search results.

**One workspace, one scribe per store.** Two connections signed in to the same
workspace cannot both be followed into one store: the second scribe's first run
stops and names the connection that already follows it.

The scribe calls four tools of its connection: `notion-get-self`,
`notion-get-tool-access`, `notion-search`, and `notion-fetch`. It never
creates, edits, moves, comments on, or deletes anything in Notion. That is what
the run is told, not a tool restriction: a scribe's automation can use every
tool the agent has. A run matches the server name
exactly, so `notion-2__…` is another server. A runtime can show the tools behind
its own prefix (the `claude-cli` runtime lists `mcp__openclaw__notion__notion-search`);
the run accepts that. With Code Mode it matches the MCP server name that tool
discovery reports.

The start dialog offers:

- **Pages you edited** (default): pages you edited since the start date. Needs a
  Notion Business or Enterprise plan, because only those plans let search filter
  by editor and by edit date. On another plan a run stops with
  `Scribe status: failed` and tells you to choose the other option. It never
  changes what it reads on its own.
- **Pages you created**: works on every plan. Reads pages you created since the
  start date and follows each for up to 90 days after you created it. It misses
  pages someone else created that you only edited, and edits to a page more than
  90 days after you created it.
- **Starting from**: the last 7 days (default), the last 30 days, or today.

The scribe reads ordinary pages. Database rows, databases, and Notion AI meeting
notes are left out. Each page is one source in Knowledge, keyed
`notion:<page id>`. The workspace is the canonical source
`notion:<workspace id>`, with one retained snapshot manifest per run that
ingested a page. Snapshots are always partial: a page missing from a later
listing may only have been unshared, so it is never treated as deleted. Signed
file, cover, and icon links are removed before anything is saved, and the saved
document keeps the page's stable Notion link.

The checkpoint metadata records the connection, the workspace and the Notion
user the scribe started with (the first run reads them from the connection;
you never enter an ID), coverage and listing progress. Each page outcome and
partially listed day has its own entry. A page that fails three times is left
until it changes again, and that run reports `needs attention`. After each
later change it is read once more. Recent outcomes are not limited to 250 pages;
outcomes older than two days before the completed listing cursor are removed.

When Notion keeps failing (a search still asks to retry later after two
retries or fails twice, or three pages in a row can't be read), the run stops
with `Scribe status: failed`, says what failed and that nothing was lost, and
says what to do: run the scribe again later (**Run now**, or **Start again…**
for a once scribe), and, when Notion answered with errors, check that the
connection is still signed in (**Plugins → Notion**, or
`openclaw mcp login <name>` for a connection you added by hand). The three
pages of such an outage are not counted as failed.

A scribe stays with one workspace and one Notion user. If its connection is
later signed in to another workspace, or as another person, runs stop and say
so. Either sign the original account in again, or, to follow the new one: turn the scribe off (**Remove automation…**),
wait until any active run has stopped, then ask the agent to reset only that
connection's progress with `knowledge_scribe_checkpoint` (`scribe: "notion"`).
Compute `connectionKey` as the lowercase hexadecimal SHA-256 of the exact
UTF-8 connection name (without a newline or case folding).
Read `page/<connectionKey>/` and `capped/<connectionKey>/`, following every `next` cursor, and
remove their explicit keys in batches of at most 100; remove `meta/<connectionKey>`
last. Then start the scribe again. Other connections' progress and the Knowledge
already learned remain intact; withdrawing a Knowledge page does not reset this
checkpoint.

### The Slack plugin

Learn from Slack reads with the bundled Slack channel plugin's `message`
actions: `channel-list` to find channels and `read` for their messages and
threads. It never posts, reacts, or changes anything in Slack, and needs no
separate Slack token. The Scribes tab checks that the plugin is installed and
on, and that its default Slack account is configured and running:

| Shown                                 | Control            |
| ------------------------------------- | ------------------ |
| Needs the Slack plugin, not installed | **Install Slack…** |
| Needs the Slack plugin, turned off    | **Turn on Slack…** |
| Installed, no running Slack account   | **Connect Slack…** |
| Slack connected                       | None               |

**Connect Slack…** opens **Settings → Channels**, where you add or start the
Slack account. **Set up…** stays disabled until the account is running.

The start dialog offers:

- **Starting from**: the last 7 days (default), the last 30 days, or today.
- **Also channels your user token can access** (off by default): also reads
  every channel the Slack account's user token can access, beyond the channels
  the bot is a member of. The option is disabled when the account has no user
  token. Without it, the scribe reads only channels the bot is in. An account
  without a bot token (one that posts as the user) can only be read as the
  user: the dialog says so and **Start** stays disabled until you turn this
  option on. A run of such a scribe without the option stops with
  `Scribe status: failed` and asks for it.
- **Direct messages and group DMs** (off by default): also reads the direct
  messages and group DMs the token can read.

The scribe always names the token it reads with (the actions' `readAs`): the
bot token for channels the bot is in, and the user token only for channels
found through it when that option is on. A direct message is read with the
token whose listing returned it. Archived channels are skipped. Each channel is
one source in Knowledge, keyed `slack:<team>/<channel>`, with retained snapshot manifests, so later runs
reconcile edited messages instead of saving them twice. Every snapshot
is recorded as partial, because Slack reads can't prove that every thread reply
was seen, so a message missing from a later read is never treated as deleted.

Each run re-reads the last 3 days of a channel, so edits within that window
are reconciled; older edits are not. Slack doesn't resurface an old thread when
it gets a new reply, so the checkpoint keeps threads with a reply in the last 90
days and the scribe re-reads them in turn. A reply to a thread quiet for longer
than that is missed. A channel's checkpoint advances only after its ingestion
is verified, and a newly joined channel is read on the next run.

## Start a scribe

Select **Set up…**, **Import…**, or **Turn on…**, choose options, and start.
Running a scribe once needs a connection with write access (`operator.write`).
An ongoing scribe is an automation, so starting or changing one needs a Gateway
administrator (`operator.admin`). Without it, the dialog only offers **Once**,
and the Scribes tab says so.

The dialog's **Prompt** area shows the text the scribe gets: the full message for
a once run, or the run message every scheduled run of an ongoing scribe receives.
It is generated from your choices; expand it to read or edit it before starting.
Once you edit it by hand, changing a choice no longer regenerates it (the dialog
says which it is), and **Use generated prompt** discards your edits. Switching
between once and ongoing also discards them. Start uses the text shown.

1. Knowledge creates a conversation for the viewed agent or reuses the
   scribe's conversation, restoring it if archived. Built-in scribes use
   `Scribe · <title>`. Supplied and drafted scribes include their qualified
   recipe ID so that matching titles cannot share a conversation.
2. A once scribe gets the prompt in that session, does its work, and
   reports back. Nothing is scheduled. No vault content is included.
3. For an ongoing scribe, the page creates its automation, named
   `Knowledge scribe · <title>`, with your administrator access, and requests
   its first run. The request can wait for scheduler capacity. Because the
   automation is yours rather than one an agent created, its scheduled runs can read
   channel plugins such as Slack.

On a shared Gateway, visible scribes may belong to another person. Viewing a
scribe does not transfer its ownership or private access. Each run of an
ongoing scribe starts in a new session under the scribe’s session (the automation's
`current` session target): it keeps the scribe session’s private access,
workspace and model settings, but not earlier runs' history, so it reads the
skills that ship with the installed Knowledge rather than copies from earlier
runs. Open a run from **Recent runs** to read what it did. Ongoing scribes also
appear on the Automations page.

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

To change when it runs, use **Change…** next to **Schedule** in the scribe's
detail. Learn from chat history, Learn from Granola, Learn from Mail, Learn from
Notion and Learn from Slack also have **Change…** next to **Settings**, which
changes what they read. To change
anything else later runs do, edit the run message on the Automations page.

## After updating OpenClaw

A newer Knowledge can generate a different run message. Earlier versions also
let the agent create its own automation; such an
automation runs with that turn's account authority, which cannot read channel
plugins such as Slack on a schedule.

### Upgrade an earlier automation

A scribe still on an automation an agent created shows **Upgrade
available**, and its detail explains why and offers **Upgrade automation…**.
The page never upgrades one on its own: the replacement can't carry over the
model account recorded on the old automation, so after an upgrade, runs use the
model account of the administrator who upgraded it. Confirming removes the old
automation and creates one you own in the same session, keeping its
schedule, run message (an unchanged earlier message becomes the new one), on or
off state and saved options: a model or thinking override, an explicit tool
list, active hours, pacing, idle-only, a trigger, delivery and the failure
alert. The new automation has a new ID, so **Recent runs** starts over; the
earlier runs stay on the Automations page until they age out. If the
replacement is rejected, the page shows the error and the scribe can be set up
again. **Repair** on such a scribe upgrades it the same way and turns it on.

### Updates the page makes on its own

When an administrator opens the Scribes tab, the page brings each ongoing scribe
that already runs on an administrator's automation up to date, in place:

- More than one automation of this agent with the scribe's declaration key is
  reduced to one.
- An automation that runs in the scribe’s session moves to the
  `current` session target, so later runs start fresh.
- A run message that an earlier Knowledge generated, unchanged, is replaced
  with the new one for the same settings.
- The schedule is kept, and a disabled automation stays disabled.
- Only this agent's automations are touched, and an automation changed to
  another payload kind, such as a script, is left as it is.

Each update is tried once per automation revision: if one fails, the tab says
so and doesn't repeat it on every refresh. A scribe that is running or whose
session is not found is updated on a later load. Without an administrator,
the page changes nothing.

A saved run message that differs from what this version generates is never
replaced on its own; the page can't tell who changed it. When it still carries
wording the installed Knowledge has replaced, the scribe shows **New run
instructions**, and its detail offers **Replace with new…**. The confirmation
lists the lines that change, for the settings the saved message names, and
confirming saves the new message on the automation. A differing message that
carries no replaced wording shows nothing.

<a id="review-earlier-conversation-learning" />

### Review earlier chat history imports

If an earlier run learned from another agent's sessions, later runs ignore
those checkpoint entries. Open the affected agent's vault and use the
`Knowledge scribe checkpoint · Learn from conversations` note and claim citations to
identify records that need review. Withdraw out-of-scope claims or correct
mixed-source claims and their page State after reviewing the evidence. The
upgrade does not automatically remove checkpoint entries, claims, or evidence.
See [Corrections](/plugins/knowledge/corrections) for what withdrawal retains.

## Suggested scribes

Each time the Scribes tab loads, Knowledge looks at what the viewed agent can
read from what you installed: enabled plugins that don't ship with OpenClaw and
bring skills this agent can use, and skills installed from ClawHub, in the
workspace or the shared skills folder. Skills you wrote yourself in the shared
folder, and skills that are off, blocked, or hidden for this agent, get no
suggestion. Each suggestion starts from **Set up…**, which shows its schedule
and the prompt its runs get before anything is saved or run.

- A plugin that [offers its own scribe](#scribes-from-other-plugins) is
  suggested with that scribe.
- Any other plugin or skill gets a scribe Knowledge drafts for it, named
  **Learn from** and the plugin's or skill's name. Its **Set up…** first reads
  that source's skills and asks the agent's model, in a fresh turn with no
  tools, whether they hold anything worth learning. If not, the row says
  **Nothing to learn from** the source and why, and nothing is created. If so,
  the model writes what each run reads and what it saves, and the start dialog
  shows that before you start it. Its runs open that source's
  skills and read the files in their skill folders. Each run checks the
  source against the versions it has already processed. It saves new facts
  with their evidence and records progress for an item only after verifying
  the result. Incomplete items stay pending for the next run.
  A ClawHub skill keeps its progress across updates. If you replace it with a
  skill from a different registry or with a different slug, the new scribe
  starts fresh even when the two skills have the same name.
  Its automation allows only
  `skills_read` for the approved skills and files in their folders, the source's
  MCP tools marked read-only by the server, and Knowledge's tools other than
  `knowledge_attach_file`. OpenClaw checks the server's declaration. The server
  controls what each tool actually does. Review the listed tools before starting.
  It runs daily at 7:00 AM.
  Its detail shows it follows `knowledge-source-ingest` from Knowledge.
- Knowledge uses the installed reader's owner to match skills and connections.
  A same-named workspace skill or a server you configured separately cannot
  stand in for a plugin's reader. Connections without a verified plugin owner
  do not appear as suggestions. A connection-only draft gets no skill access.
  Switching agents during setup discards the assessment.
- A plugin's MCP server tools count when the server marks them read-only
  (MCP `readOnlyHint`). The drafted scribe's automation allows those tools and
  none of the server's other tools, so a plugin that offers only MCP servers
  gets a drafted scribe when at least one of its tools is marked read-only, and
  none otherwise. Knowledge reads this from the tools the agent's main session
  has, which list a server's tools only after that session has connected to it.
- For a large source, **Set up…** considers the first eight eligible skills and
  64 read-only tools in discovery order. It uses up to 65,536 characters per
  skill file and 4,000 per tool description. If the combined assessment
  would exceed 256 KiB after JSON encoding, Knowledge shortens the excerpts
  and descriptions together. It keeps all selected names and tool IDs.
  Skill names must fit 64 characters
  and tool IDs must fit 128. The setup dialog lists the tools that the draft
  will request. Extra tools stay outside its grant.
- Plugins a built-in scribe reads (Granola, Composio, Notion, Slack) get no
  extra suggestion.
- Each source gets its own automation, also when two names differ only in
  punctuation. A plugin or skill whose name is longer than a drafted scribe's id
  allows gets no suggestion.
- Setup skips skills stored on remote workspaces that it cannot read. Before
  saving, it checks that the agent can use the required Knowledge tools and,
  for a skill source, the skill reader. Skill drafts need access to files inside
  their approved skill folders. A sandboxed scribe cannot open those files,
  so setup stops before saving the schedule. Connection-only drafts do not
  require skill files. Setup checks the approved connection tools and the
  required Knowledge tools against the scribe's own conversation before
  saving. It checks the connection's current owner and read-only declaration
  again. If the new conversation has not connected to its server yet, setup
  checks the agent's main catalog again for that configured server. The
  scribe's own tool restrictions still apply. If a check fails, you can
  retry setup in the same conversation after the tools become available. **Repair** and
  **Enable** check the saved readers in the destination conversation. If a
  required tool is unavailable, the existing schedule stays unchanged.
- When removal or replacement is confirmed, or the plugin starts supplying its
  own scribe, the next administrator to open Scribes pauses the draft. An
  incomplete skill inventory leaves the automation unchanged. If a pause
  fails, the page says the scribe is still on. Past runs stay available.

## Scribes from other plugins

An enabled plugin can offer its own scribe. Knowledge suggests it on the
Scribes tab next to the built-in ones, starts it as an ongoing scribe on the plugin's
schedule, and manages its automation the same way: Run now, Disable, Change
schedule, Change settings, and Turn off. Its detail names the plugin whose
skill it follows.

A plugin offers a scribe as a [plugin recipe](/plugins/manifest#recipes) of
kind `knowledge.scribe`, version 1, in its `openclaw.plugin.json`. Each time the
Scribes tab loads, the page calls `plugins.recipes` with
`{ "kind": "knowledge.scribe" }` and reads each recipe's `spec`. The plugin's
code doesn't run for this, and the plugin name shown is the manifest `name`.

```json
{
  "id": "gbrain-scribe",
  "name": "GBrain",
  "recipes": [
    {
      "kind": "knowledge.scribe",
      "version": 1,
      "id": "gbrain",
      "spec": {
        "title": "Learn from GBrain",
        "skill": "knowledge-gbrain-ingest",
        "blurb": "Brings the people, projects and decisions in your GBrain pages into Knowledge.",
        "work": "Follow \"Learn from GBrain\" in the knowledge-gbrain-ingest skill, for the pages in the settings.",
        "counts": "pages read, imported and left pending",
        "schedule": "0 * * * *",
        "tools": ["exec", "knowledge_record"],
        "settings": [
          {
            "id": "since",
            "label": "Starting from",
            "line": "GBrain pages",
            "default": "30d",
            "choices": [
              {
                "value": "30d",
                "label": "The last 30 days",
                "words": "changed in the last 30 days"
              },
              {
                "value": "all",
                "label": "Every page",
                "words": "every page, whenever it last changed"
              }
            ]
          }
        ]
      }
    }
  ]
}
```

- A scribe is known by the id of the plugin whose manifest offers it and the
  recipe `id`: a scribe `gbrain` from the plugin `gbrain-scribe` has the
  declaration key `knowledge:scribe:gbrain-scribe:gbrain`. Two plugins can use
  the same `id` or `title` without sharing an automation or a conversation, and
  a supplied scribe never takes over a built-in one.
- `id`, `skill` and setting ids are lowercase letters, digits and dashes, and
  can't be a built-in object name such as `constructor`.
- Knowledge writes the prompt around the plugin's text: the access check,
  `work`, the settings as `<line>: <words>.` bullets, the closing status line
  that names `counts`, and the failure rule. The plugin's skill does the work
  and must end with Knowledge's `Scribe status:` line.
- `schedule` is required. It is a cron expression the page can put in words:
  every hour at a minute (`M * * * *`), daily (`M H * * *`), one day a week
  (`M H * * D`), or weekdays at one or more hours (`M H,H * * 1-5`).
- `settings` is optional. A scribe has at most 4 settings with 2 to 6 choices
  each, and at most 64 combinations. Choices in a setting need their own
  `value` and their own `words`.
- `tools` is optional: up to 16 exact tool names the skill needs beyond
  `knowledge_status` and `skills_read`, such as `exec` and the Knowledge tools
  the skill writes with, such as `knowledge_record`. Tool groups and `*` are
  not allowed, and each name admits only the tool with that exact name, never
  a plugin's tools or a related tool such as `apply_patch` for `write`.
- A scribe with a field Knowledge can't read, `null` included, is left out
  whole, and a recipe that is not version 1 is ignored.
- Discovering a scribe grants nothing. **Set up** shows the plugin, the exact
  tools the scribe can use (**Can use**) and the full run instructions before
  **Start**. A supplied scribe's automation is limited to exactly
  `knowledge_status` (the run's access check), `skills_read` (so the run can
  load its skill) and the recipe's `tools`, and the agent's own tool policy
  still applies. A built-in scribe's automation
  records the all-tools cap.

The run message and tool list an automation saves are what later runs follow,
so the automation is kept when the plugin changes or goes away, though its runs
still need the plugin:

- When the saved run message or tool list differs from what the plugin's
  current recipe generates, for any reason, Knowledge keeps them. The scribe's
  detail shows its saved tools under **Can use**, and **New run instructions
  available** with **Replace with new…**, whose confirmation lists the new
  tools. When the saved tools match but were changed outside Knowledge so runs
  may use more than they list, the same notice says so, and replacing them
  limits runs to the listed tools again. The run message and tools change only when an administrator chooses
  it; changing the schedule or settings keeps the saved tools.
- When the plugin is turned off or removed, its scribe's
  automation stays and keeps its schedule and run message. The scribe is listed
  as unavailable, its detail still names its skill and plugin from the
  automation's description, and it can still be disabled or turned off. Its
  runs need the plugin to work. When the plugin is back, the scribe is shown
  and managed as before.
- Knowledge keeps nothing else about supplied scribes: reloading Knowledge or
  the plugin, or restarting the Gateway, changes nothing until the page asks
  again.

## States

| State             | Meaning                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Available         | No scribe session, a session that never received its prompt, or an ongoing scribe that was turned off.                                      |
| Starting          | A once scribe's session received its prompt but has not reported its status yet.                                                            |
| On                | Its automation is enabled and the last run did not fail.                                                                                    |
| Needs attention   | Its last run reported `needs attention`: it finished without doing its work, and nothing outside the run held it back.                      |
| Disabled          | Its automation is disabled.                                                                                                                 |
| Failing           | The last run failed, the scheduler disabled it after repeated failures, a turn reported a failure, or a once turn stopped without a status. |
| Done              | A once scribe finished.                                                                                                                     |
| Session not found | The automation exists but its session was archived or deleted. Repair restores an archived one or starts a new one.                         |

The Scribes tab derives an ongoing scribe's state from its automation: whether
it exists and targets the scribe's session, whether it is enabled, and its
last run. Each scribe turn also ends its reply with a plain status line, such as
`Scribe status: done — read 3 files, saved 12 items`. The states are `on`,
`done`, `failed`, and `needs attention`. The tab uses that line where the
automation cannot tell: whether a once scribe is Done or Failing, and whether a
run needs attention. **Done** means the run finished. Its result counts the
records the scribe saved that are still visible in the selected store. Each record
counts once, even if the scribe edited it twice. If they're all claims, the
page shows the claim count. If it can't check what was saved, it says so.
Open the run details to read the scribe's own report.

A scheduled Learn from Granola run works toward ingesting 4 meetings; a
one-time run ingests every pending meeting. Each amount is a target: a run
stops short only when nothing is left that something outside the run holds
back.

A scheduled Learn from Notion run works toward ingesting 8 pages, oldest edit
first, and fetches at most 40; a one-time run reads every listed page. A listing
uses at most 40 saved searches. In **Pages you edited** a longer listing
continues on the next run; a one-time run stops at the dates it listed, and can
be started again. In **Pages you created** the scribe then follows only the
pages it could list, newest first: it writes the date on the checkpoint
(`followedFrom`), does not follow pages created before it, and names the date
in each run's result. That date only moves later.

A scheduled Learn from Slack run works toward ingesting 6 channels with new
messages, oldest checkpoint first, so every channel gets its turn; a one-time
run ingests every channel. Channels without new messages don't count.

A scheduled Learn from Mail run works toward ingesting 10 threads, oldest
change first, and triages at most 80; a one-time run triages and ingests every
listed thread. Threads left for later are listed again on the next run.

A Learn from Granola run reports `needs attention` when it left meetings pending,
ingested none, and nothing outside the run held them back. A meeting stays
pending only while it is still being recorded, its transcript is not ready, or
verification still fails after a fix attempt.

A Learn from Notion run reports `needs attention` when a day held 50 or more
results (the first time that day is seen), when a page failed for the third
time, when the created listing first needs more than 40 searches and again when
a later listing is over the limit and the days it can still follow have fallen
by half. A run that stops with
`Scribe status: failed` after it recorded a partially listed day or after a page
failed for the third time adds those reasons to its failed line as
`; also: <reasons>`, because no later run reports them.

## Controls

Open a scribe for its schedule, settings, next and last run, model, failure
alert, and recent runs. Learn from Granola, Learn from Mail, Learn from Notion and Learn from Slack also show their plugin's
state as their source; for Slack, it also says whether the account has a bot token and a user token.

| Control            | Effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run now            | Requests a run of the automation. It can wait for scheduler capacity; acceptance is not a running-state report. If a run is already in progress, it does not start another.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Disable / Enable   | Disables or enables scheduled runs. While an enabled automation is running, **Stop and disable** also requests cancellation. Enable schedules future runs; it does not resume a cancelled run. **Run now** remains an explicit override.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Change…            | Next to **Schedule**: picks a schedule the start dialog offers, or a custom one (every day, weekdays or once a week, at one time), and a time zone. Saving changes the automation's schedule. It keeps the run message and other saved options, except that an unedited Knowledge Consolidation message takes the run amounts of the new schedule. A scribe still on an automation the agent created shows no **Change…** until it is upgraded.                                                                                                                                                                                                                          |
| Change… (Settings) | Next to **Settings**, for Learn from chat history, Learn from Granola, Learn from Mail, Learn from Notion and Learn from Slack: changes which sessions, meetings, mail, Notion pages or Slack channels and direct messages later runs read. Saving generates the run message from the new settings on the same automation. Changing which Notion pages starts the listing again from the start date; pages already in Knowledge are recognized as unchanged, at most 40 a run. When the run message was edited by hand, its settings can't be read: **Reset…** instead replaces it with the generated one for the default settings, after listing the lines that change. |
| Remove automation… | Removes the automation and requests cancellation of any active run. The session is kept.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Open session       | Opens the scribe's session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Open run           | In **Recent runs**: opens a run of an ongoing scribe on the Automations page, which keeps its chat history.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Replace with new…  | For a scribe whose saved run message differs and carries replaced wording: lists the lines that change and saves the new message on the automation when you confirm.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Repair             | Gets the automation running again. For an archived session it restores the session and turns the automation back on. Otherwise it declares the automation again as yours in the scribe's session (a new one when the old one was deleted), keeping its schedule, run message (an unchanged earlier message becomes the new one) and options, and turns it on. Repairing an automation the agent created replaces it, so **Repair…** first asks for the same confirmation as **Upgrade automation…**.                                                                                                                                                                     |
| Start again…       | For a failing scribe without an automation: opens the start dialog and sends a new prompt in the same session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Controls that change an automation need a Gateway administrator. Writes are
rejected if the automation changed since the page read it; the page shows the
error, and reopening the scribe shows its current state.

## Limits

- The Scribes tab rereads scribe state about every 30 seconds while it is visible,
  so a once result or a finished run can take that long to appear.
- Conversation counts and the `MEMORY.md` size come from Gateway reads. A count
  the Gateway cannot provide is left out rather than estimated.
- The tab reads status lines from the session's last 100 messages, and
  for an ongoing scribe from the last 20 messages of its latest run’s chat history.
- An ongoing scribe's session is the one its automation belongs to (the
  `current` job's session key, or the session an earlier `session:<key>` job
  targets), read by session key, so renaming it is safe. A built-in scribe without an automation is found by
  its `Scribe · <title>` name; renaming that session means the scribe starts a
  new one next time.
- Notion's search returns at most 50 results and does not say when it left some
  out. The Learn from Notion scribe narrows its date windows down to a single
  day. A day that still holds 50 (for example after a bulk edit or import of
  database rows, which count toward the 50) is read in part and recorded on the
  checkpoint as a separate capped-date entry. Pages beyond the 50 are not read until they
  change again.
- **Pages you created** follows a page for up to 90 days, and for fewer in a
  workspace where listing 90 days of pages you created (database rows included)
  needs more than 40 searches. The checkpoint's `followedFrom` field names the
  date, and you are told when it first applies and again when a later listing
  is over the limit and the days it covers have fallen by half. The date only
  moves later, and the field is cleared once its date is more than 91 days old.
  No setting changes this.
- An edit that Notion's search shows more than a day late can be missed until
  the page is edited again.
- Notion's search time is to the minute, so a page read within ten minutes of an
  edit is read once more on the next run.
- On a runtime with Code Mode the run saves each Notion result from a program,
  exactly. Otherwise it writes each result to a file itself. A page copy that is
  cut short is refused and tried again. A copy that drops text from the middle
  of a long page, or a hit from a search result, is not detected.
- A very large page can come back from Notion in part; the saved document says
  how many blocks were left out. Page text beyond 400,000 bytes is cut, and the
  saved document says so.
- When you withdraw or correct a claim that came from a Notion page and the page
  is edited later, the scribe looks for the earlier claim before it saves that
  statement again, and leaves it out. It finds the earlier claim by searching
  the text of claims, so a statement that the edit reworded heavily can be saved
  again. A withdrawn relationship (such as a source note) is not looked up, so
  it can come back after an edit.
- One Learn from Notion scribe per agent, on the Notion plugin's account.
  Learning from a second workspace on the same agent is not offered in this
  version.
- The start date is fixed when the scribe first runs, as for the other source
  scribes.

## Related

- [Ingestion workflows](/plugins/knowledge/ingestion)
- [Maintenance](/plugins/knowledge/maintenance)
- [Control UI](/plugins/knowledge/control-ui)
