---
summary: "Session keys, thread replies, reply tags, and Agent View DMs"
read_when:
  - Working out which OpenClaw session a Slack message lands on
  - Configuring reply threading or manual reply tags
  - Using Slack Agent View DMs
title: "Slack threads and sessions"
sidebarTitle: "Threads and sessions"
---

How Slack conversations map to OpenClaw sessions, and where replies land.

## Threading, sessions, and reply tags

- DMs route as `direct`; channels as `channel`; MPIMs as `group`.
- Slack route bindings accept raw peer IDs plus Slack target forms such as `channel:C12345678`, `user:U12345678`, and `<@U12345678>`.
- With default `session.dmScope=main`, ordinary Slack DMs collapse to the agent main session. Agent View roots and existing Assistant View threads remain isolated as `:thread:<threadTs>` sessions; see [Agent View DMs](/channels/slack/threads-and-sessions#agent-view-dms).
- Channel sessions: `agent:<agentId>:slack:channel:<channelId>`.
- Ordinary DM replies still load their Slack thread even when the shared DM session already exists. When core reuses that session, unchanged requests with a completed answer in its bounded transcript are omitted from the extra context; unseen or edited replies remain eligible. Reset turns retain the full selected Slack window. An already-answered window does not pull an older root back into context.
- Ordinary top-level channel messages stay on the per-channel session, even when `replyToMode` is non-`off`.
- Slack channel, MPIM, Agent View, and Assistant View thread replies use the parent Slack `thread_ts` for session suffixes (`:thread:<threadTs>`). Ordinary DM reply threads remain a UI affordance on the base DM session.
- In a channel or group DM, a reply under the original request stays with the running task, even with `replyToMode: "off"`. Channel replies still follow the configured mention policy. After the task finishes, new replies use the normal thread session.
- OpenClaw seeds an eligible top-level channel root into `agent:<agentId>:slack:channel:<channelId>:thread:<rootTs>` when that root is expected to start a visible Slack thread, so the root and later thread replies share one OpenClaw session. This applies to `app_mention` events, explicit bot or configured mention-pattern matches, and `requireMention: false` channels with non-`off` `replyToMode`.
- `channels.slack.thread.historyScope` default is `thread`; `thread.inheritParent` default is `false`.
- `channels.slack.thread.initialHistoryLimit` controls how many existing thread messages are fetched when a new thread session starts (default `20`; set `0` to disable). Room thread seeding is also bounded by `historyLimit`.
- Channel and group thread follow-ups retain permitted root text as thread context, so the original subject remains available after transcript eviction or compaction. When OpenClaw receives a root edit, the next follow-up reads the updated root even if `historyLimit` is `0`.
- When you forward a message, OpenClaw keeps your note and the quote in the thread context. It labels the quote with the original author's name when Slack provides it.
- `channels.slack.implicitMentions.replyToBot` controls whether a reply to the bot's own message bypasses mention gating (default `true`).
- `channels.slack.implicitMentions.threadParticipation` controls whether follow-ups in a thread where the bot has replied, or was explicitly mentioned, bypass mention gating (default `true`). A mention counts as soon as its turn starts, so a plain reply while that turn is still running (or after it failed) reaches the agent. Set it to `false` to require a new explicit mention in those follow-ups. `openclaw doctor --fix` migrates the former `channels.slack.thread.requireExplicitMention` key to this positive flag.
- Account overrides live at `channels.slack.accounts.<id>.implicitMentions`; shared defaults live at `channels.defaults.implicitMentions`.
- `requireMentionInBotThreads` overrides mention gating in threads started by this bot: `false` allows unmentioned replies; `true` requires a mention regardless of implicit reply or participation signals. Configure it at the Slack root, account, or channel scope. Omit it to retain the implicit-mention behavior above. Threads started by other people keep their normal policy. See [bot-created thread setup](/channels/slack/access-control#bot-created-threads).

Reply threading controls:

- `channels.slack.channels.<id>.replyToMode`: per-channel override for Slack channel/private-channel messages
- `channels.slack.replyToMode`: `off|first|all|batched` (default `off`)
- `channels.slack.replyToModeByChatType`: per `direct|group|channel`
- legacy fallback for direct chats: `channels.slack.dm.replyToMode`

Manual reply tags are supported:

- `[[reply_to_current]]`
- `[[reply_to:<id>]]`

When reply threading is enabled, streaming replies honor the final answer's explicit target. If that target differs from the preview's thread, OpenClaw sends the final answer separately rather than editing or appending it in the old thread.

To send a thread reply from the CLI, use the parent message's [Slack timestamp](https://docs.slack.dev/reference/methods/chat.postMessage/) as a string. Keep its fractional digits, including trailing zeros.

```bash
openclaw message thread reply --channel slack --target channel:C123 --thread-id 1712345678.000100 --message "Build passed"
```

Use `--reply-to` for the same parent if you already have its timestamp. When you pass `--thread-id`, a conflicting inline reply tag stops the command. An explicit `--reply-to` takes precedence over an inline tag. Both flags must name the same parent.

For explicit Slack thread replies from the `message` tool, set `replyBroadcast: true` with `action: "send"` and `threadId` or `replyTo` to ask Slack to also broadcast the thread reply to the parent channel. This maps to Slack's `chat.postMessage` `reply_broadcast` flag and is only supported for text or Block Kit sends, not media uploads.
The flag also applies when the tool explicitly targets a channel such as
`channel:C123`; ordinary thread replies without it remain thread-only.

When a `message` tool call runs inside a Slack thread and targets the same channel, OpenClaw normally inherits the current Slack thread according to the effective account, chat-type, or per-channel `replyToMode`. Automatic replies and same-channel `send` or `upload-file` calls use the same per-channel override. Set `topLevel: true` on `action: "send"` or `action: "upload-file"` to force a new parent-channel message instead. `threadId: null` is accepted as the same top-level opt-out.

<Note>
`replyToMode="off"` disables optional outbound Slack reply threading, including explicit `[[reply_to_*]]` tags. Agent View and Assistant View are Slack-managed threaded experiences, so their replies and status remain on the visible root regardless of this setting. It does not flatten other inbound Slack thread sessions. This differs from Telegram, where explicit tags are still honored in `"off"` mode. Slack threads hide messages from the channel while Telegram replies stay visible inline.
</Note>

Delayed `sessions_send` completions and visible `sessions_spawn` completions retain the request's admitted destination. With `replyToMode: "off"`, a top-level request stays top-level; the triggering message timestamp is only a reply anchor, not a thread root. Requests made inside a genuine Slack thread retain that thread.

### Agent View DMs

Slack Agent View (`features.agent_view`) is Slack's messaging experience for AI apps. Slack marks the app as an agent, and in the app's **Messages** tab each message typed in the top-level composer starts a new root that Slack threads on its own; follow-ups belong inside that root's thread. OpenClaw treats every root as a separate conversation:

- Each root gets a `:thread:<rootTs>` suffix on top of whatever base session `session.dmScope` selects, so roots stay isolated even under the default `main` scope. With `per-channel-peer` a root looks like `agent:main:slack:direct:U12345678:thread:1777244748.777299`; with `main` it looks like `agent:main:main:thread:1777244748.777299`.
- Follow-ups inside the root's thread stay on that root's session. A new top-level composer message starts a new session.
- Replies and thread status stay on the visible root regardless of `replyToMode`, because Slack owns the threading.
- Slack's active-view entities (`app_context`) reach the agent only as structured untrusted context in Slack's relevance order; a DM without `app_context` clears the entities for that turn rather than reusing stale ones.

Slack never states which experience an app uses, so OpenClaw records Agent View from the first of these signals it sees: an `app_context_changed` event, a DM that carries `app_context`, or the threadless `assistant.threads.setSuggestedPrompts` call OpenClaw makes when a member opens the **Messages** tab. Slack answers that call with `ok` or `internal_error` for Agent View apps and with `not_agent_app` for Assistant View apps, so both `ok` and `internal_error` count as evidence; transport failures stay inconclusive and are retried on the next open. A DM whose `thread_ts` equals its own `ts` is recognized as a Slack-managed root on its own. Until one of these signals has been seen, a plain DM root follows ordinary DM routing.

The marker is durable and keyed by account, workspace, and Slack app ID, so Agent View survives Gateway restarts once the app ID is known. Socket Mode reads the app ID from the app token at startup. HTTP mode learns it from the first signed event after startup and logs `slack app id <id> learned from signed event` once. Relay mode has no app ID source, so its marker lives only in the running process. Existing apps on `features.assistant_view` keep Assistant View threads instead; see [Additional manifest settings](/channels/slack/manifest-and-scopes#additional-manifest-settings).

## Recent room history

Admitted channel and group turns fetch a recent window from Slack, including after
a Gateway restart. `channels.slack.historyLimit` bounds the window (default `50`,
with `messages.groupChat.historyLimit` as a fallback). Account overrides apply.
Automatic observed-message windows are capped at 200 messages; the JSON integer
maximum (`9007199254740991`) selects the 50-message default.

For observed DM context, `dmHistoryLimit` and `dms.<userId>.historyLimit` use a
default of `0` (disabled) and a maximum of 200 messages. The JSON integer maximum
selects that disabled default, including for a per-DM override.

These saved fields also control embedded session transcript trimming in user
turns, where `0` means no trimming and the existing eviction cushion still
applies. Doctor preserves the configured values; the observed-message ceiling
does not impose a new transcript-turn ceiling.
With `requireMention: true`, messages that do not satisfy the configured mention
or implicit-mention gates do not start agent turns or automatic history reads.

Slack remains authoritative: edits, deletions, retention, token scopes, and
availability govern retrieval. There is no separate OpenClaw message archive.
Recovery does not rewrite prior agent transcripts.
New recent windows respect the active session boundary; initial thread seeding
keeps its existing `thread.initialHistoryLimit` behavior. The current message,
debounced source messages, and later messages are excluded from the recent window.
Initial thread history uses its existing rendering path once. With
`thread.historyScope: "channel"`, the recent window uses the channel timeline
while initial thread seeding remains separate.

When the bounded session transcript confirms a completed answer, unchanged
requests with matching message IDs are not quoted again. Edits, unseen discussion,
unfinished requests, and attachments remain eligible; reply targets stay separate.

Thread-scoped history reads only that thread. Slack returns thread replies oldest
first, so automatic thread recovery stops after three pages. If that cannot reach
the recent end, OpenClaw logs an omission rather than presenting an old prefix as
recent. Filtering and Slack page limits can also produce a shorter window. A read
failure omits automatic history but does not discard the addressed message.
Recent-window media recovery attempts at most four image attachments, including
failed attempts. Current-message and explicit-reply media keep their separate limits.
With thread-scoped history, the first mention in an existing thread also recovers
images from permitted earlier replies within the initial history window, using the
same image limits. Root media keeps its separate one-time inheritance behavior.

Set `historyLimit: 0` to disable automatic room history, including initial room
thread history. Explicit reply and thread-starter context remain separate.
On the first reply in a room thread the bot started, the assistant receives its
full opening message as its own words, even if `historyLimit` or
`thread.initialHistoryLimit` is `0`.
The existing `message(action="read")` tool can page through older Slack messages
after restarts or session resets, subject to Slack access and retention.
