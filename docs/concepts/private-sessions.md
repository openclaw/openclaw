---
summary: "What /private does in a direct message, what stays out of memory and other sessions, and its limits"
read_when:
  - You want a DM conversation kept out of memory and other sessions
  - You are writing a plugin that saves cross-session state
title: "Private sessions"
---

In a direct message, `/private on` starts a fresh private session and routes the DM to it. The agent still reads and uses existing memory, but OpenClaw's memory writers do not save anything from the private session, and other sessions cannot find or read it. `/private off` seals the private session for good and returns the DM to a fresh normal session, or, if the DM was bound to another session before `/private on`, back to that session as it was. `/private status` (or `/private` with no argument) reports the current state, and `/status` marks a private session.

- `/private on` leaves the normal session as it was, and `/private off` resets it the way `/new` does before the DM returns to it. A session the DM was bound to before is restored without a reset, and keeps its original deadline (its max age, or the expiry set when it was bound); if that deadline passed while the DM was private, the DM goes back to its usual session instead. If a switch fails, the DM stays where it was and the reply says so. If OpenClaw can't confirm whether the DM left the private session, the reply says that too, and OpenClaw still resets the normal session, or tells you if it could not.
- `/new` and `/reset` inside a private session keep it private.
- The private flag is set when the session is created and is never cleared, by any command, RPC, or Doctor repair.
- The DM stays in the private session until `/private off`, unless you turn on expiry: the binding starts with no idle or max-age expiry on channels that support per-binding lifetimes (Telegram, Discord, Matrix). `/session unbind` leaves it the same way `/private off` does, and `/acp spawn ... --bind here` refuses until you leave. `/private` refuses on channels whose DM bindings don't survive a Gateway restart, such as Feishu, so a restart never ends private mode.
- `/session idle <duration>` and `/session max-age <duration>` turn on expiry for a private DM, and the reply warns you. At that deadline the DM goes back to its usual session, and OpenClaw can save new messages to memory again. Some channels, such as Telegram, send no message when this happens. What was said in the private session stays private. Send `/session idle off` and `/session max-age off` to remove the deadline.
- `/private` needs a DM routed to its own session. Set `session.dmScope` to `per-channel-peer` (or another non-`main` scope), globally or on the route binding; when the DM shares the main or global session, `/private` refuses. `session.dmScope` does not move a DM whose route or binding names a shared session: give that DM its own session there instead.
- The transcript is still stored like any session. Your channel keeps its own copy of the messages.
- Other sessions cannot list, search, read, message, inspect or change a private session: it is left out of `sessions_list` and `sessions_search`, and `sessions_history`, `sessions_send`, `session_status` and the `sessions` tool's actions (such as reset, patch and delete) refuse it as not visible. Sessions and sub-agents it starts, message-level forks of it, and thread sessions forked from it are private too; the private session and the ones it starts can still see each other.
- A private session sends no new-session notice to the main session, gets no activity summary, records no mentions or Inbox items, and never gets a title taken from message text, including its forks.
- Memory tools and file edits, including the Claude CLI's native Write and Edit, refuse to change or delete memory files from a private session, but a shell command run through `exec` can still write a memory file directly. On the Codex runtime, a private session uses OpenClaw's file tools instead of Codex's native file editing, so the same refusal applies, and Codex native memories are off for its threads. A `/btw` side question there answers from the conversation without tools.
- Gemini CLI, Muse, and [ACP agents](/tools/acp-agents) edit files with their own tools, which OpenClaw does not check, so on those runtimes the agent can still write a memory file from a private session. Use another runtime when that matters.
- Only memory files are refused. Other files the agent writes stay ordinary files: a Markdown file written into a folder listed in `memory.search.extraPaths` is still indexed, and other sessions can find it.
- A private session never leaves a transcript archive: deleting or resetting it, or one of its subagents or forks, keeps no archive, and disk-budget cleanup does not move its history into one. Cold storage still applies: a transcript it already moved to a file stays there after you delete the session.
- Like Incognito, a private session is left out of plugin observers of model input and output (`llm_input`, `llm_output`, and the messages in `agent_end`), the Web App session observer's headlines, and the opt-in raw-stream, cache-trace and Anthropic payload logs.
- Notifications about a private session never include its reply text or a summary of it: **Detailed** notifications use the **Names only** wording instead.
- Not covered yet: scheduler jobs created in another session can still target the private session.

## Before you downgrade

OpenClaw versions without `/private` leave the private transcripts you already have out of the memory index, even after they delete the session. They ignore the other limits: in a DM that is still private they can save new messages to memory, and other sessions can read any private session. Sub-agents, forks and transcripts that the older version starts itself are not protected. If you already downgraded, upgrade again first, then follow these steps.

Before you install an older version, while the Gateway still runs the newer one:

1. Send `/private off` in each private DM.
2. Find every session marked `"privateSession": true`. This includes sub-agents, forks and other sessions started from a private one, whose keys look like any other.

```bash
openclaw sessions --all-agents --limit all --json
```

3. Delete each one. If a private session was inactive for 30 days, [cold storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) may have moved its transcript to a compressed file. Deleting the session leaves that file on disk, but memory indexing does not read it.

```bash
openclaw sessions delete "<session-key>"
```

## Plugin authors

`toolContext.privateSession` is `true` when the turn runs in a private session
started with `/private on`, or in one of its sub-agents or forks. The
`owner-private` memory audience carries the same fact as `privateSession: true`,
and the agent, compaction, reset, `session_start`, and `session_end` hook
contexts expose it as `privateSession`. The host never clears it
for a session.

The field is a fact, not enforcement. OpenClaw's bundled memory plugins
(`memory-core`, `memory-lancedb`, `memory-wiki`, and `knowledge`) refuse
durable writes when it is set and keep reading memory as usual. A plugin that
saves cross-session state should do the same: refuse the write and return a
visible message rather than dropping it silently. A memory provider's `store()`
needs no check of its own: for a private audience, OpenClaw returns
`{ status: "rejected", reason }` without calling it. A plugin that ignores the field
keeps its current behavior, which `/private` does not cover. For plugin callers,
`resolveSessionTranscriptMemoryHitKeyToSessionKeys` from
`openclaw/plugin-sdk/session-transcript-hit` returns no session keys for a private session's transcript,
so its hits cannot be traced back to the conversation.
