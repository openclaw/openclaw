---
summary: "One rolling conversation across all your channels: the personal-agent default"
read_when:
  - You want to understand where your agent "lives"
  - You expect the same context whether you write on Telegram, WhatsApp, or the web
  - You want your agent to know what happens in groups and side threads
title: "The main session"
---

By default, all your direct messages go to **one conversation**: the main session.
It does not matter whether you write from Telegram, WhatsApp, iMessage, Slack, or the
web app. Ask something on your phone, follow up on your laptop, and the agent has the
same context.

The main session has the key `agent:<agentId>:main`, for example `agent:main:main`.
Custom `session.mainKey` values are ignored.

## Home

In the web app, the main session is the **Home** page, the first entry in the sidebar.
Chats that branch off it follow your [sidebar grouping](/web/control-ui/sessions-and-sidebar).
**New Session** opens a separate chat.

### Talk to Home while working

Select **Talk to your Home agent** in the sidebar footer, or press
`Cmd/Ctrl+Shift+H`, to open Home beside your current page. It is the same conversation
as the Home page, and you can dock it on the right or bottom. It uses the agent
selected in the agent switcher.

Messages you send there tell the agent which page or session is open beside it,
including the session's title, workspace, and open file. The conversation doesn't show
this. To quote something, select text and use **Add to Home agent**. This does not give
the Home agent extra access.

For system setup and repair, open **Settings → Ask OpenClaw**.

## What flows into the main session

- **New sessions.** Home gets a short notice when you create another session, and sees
  it on its next turn in Home, including a scheduled turn that targets Home.
  Incognito, draft, and cron sessions are not included. Set
  `session.notifyOnCreate: false` to turn this off.
- **Group activity.** Groups have their own sessions
  (`session.groupScope: "per-group"`, the default), but Home gets short notices about
  activity in them. It sees these on its next turn in Home, including a scheduled
  turn that targets Home, not right away.
  It can read more with [session tools](/concepts/session-tool), which reach every
  session by default (`tools.sessions.visibility: "all"`). `tools.agentToAgent` controls
  access to other agents and is also on by default.
- **Background work.** Sub-agents report to the session that started them, so work
  started from Home reports back to Home.
- **Scheduled jobs.** [Automation jobs](/automation/cron-jobs) that run in the main
  session let the agent act on notices even when you have not written.

## Memory across resets and conversations

The agent keeps long-term facts in `MEMORY.md`, which every new session loads, and
daily notes in `memory/YYYY-MM-DD.md`. It saves lasting facts to the daily notes
before compaction. See [Memory](/concepts/memory).

It can also recall its other private conversations. This is on by default unless you
isolate DMs. See
[Remember across conversations](/concepts/active-memory/enabling#remember-across-conversations).

## A rolling session with durable history

- The main session does not reset on its own. Daily and idle resets are opt-in; see
  [Session management](/concepts/session).
- When it gets long, [compaction](/concepts/compaction) summarizes older messages. The
  full history stays saved.
- `/new` and `/reset` clear the active context and end public sharing. The end of the
  conversation is saved to the daily notes, and earlier history stays searchable.
- When an agent's sessions exceed `session.maintenance.maxDiskBytes` (default
  `10gb`), disk cleanup can permanently delete old history and eligible archived
  sessions. See
  [Session maintenance](/reference/session-management-compaction/maintenance).

## When you want isolation instead

The shared session suits an agent that only you talk to.

<Warning>
If several people can message your agent, isolate DMs. Otherwise they all share one
conversation and its context.
</Warning>

```json5
{
  session: {
    dmScope: "per-channel-peer",
  },
}
```

Each sender then gets their own session, and recall across conversations is off by
default. `openclaw security audit` recommends this when it finds several senders. See
[Session management](/concepts/session) for all scopes.

To bring a trusted group into the main conversation instead, set
`bindings[].session.groupScope: "main"` on its binding. Replies still go to the group.
See [Group and room routing](/concepts/session#group-and-room-routing).

## Related

- [Session management](/concepts/session) — routing, scopes, resets
- [Channel routing](/channels/channel-routing) — how agents and sessions are selected
- [Memory](/concepts/memory) — durable memory layers
- [Multi-agent](/concepts/multi-agent) — running several isolated agents
- [Session management deep dive](/reference/session-management-compaction) — the disk budget, archival, and compaction keys
