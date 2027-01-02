---
summary: "Every internal event key, its trigger and wait behavior, and the context each producer supplies"
read_when:
  - You are choosing which event key a handler should subscribe to
  - You need the trigger and wait behavior of a specific event
  - You need the context fields a producer supplies to your handler
title: "Hook event types and context"
---

Every internal event key, when it fires, and the context fields it supplies. Part of the [Hooks](/automation/hooks) guide.

## Event types

Subscribe to an exact key below or a bare family (`command`, `session`, `agent`,
`gateway`, `message`). Family subscriptions receive all actions in that family.
Do not subscribe the same handler to both `command` and `command:new` unless you
want it called twice for a new command. `session:compact` is not a family or a
wildcard; subscribe to the two exact compaction keys.

"Awaited" means OpenClaw waits for your handler. "Notification" means it does not.

| Event                    | Trigger and wait behavior                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `command:new`            | An authorized `/new`, or a Gateway session operation that requests new-command hooks; awaited.                                     |
| `command:reset`          | An authorized `/reset` or Gateway session reset; awaited.                                                                          |
| `command:stop`           | An authorized `/stop`, `chat.abort`, `sessions.abort`, Talk voice cancellation, or `/acp cancel`; awaited, with no reply delivery. |
| `session:auto-reset`     | A session is replaced by the daily/idle policy; notification.                                                                      |
| `session:compact:before` | Before compaction; awaited.                                                                                                        |
| `session:compact:after`  | After successful compaction; awaited.                                                                                              |
| `session:patch`          | A Gateway session patch or a model selection is applied; notification.                                                             |
| `agent:bootstrap`        | Before workspace bootstrap files are added to context; awaited.                                                                    |
| `gateway:startup`        | After hooks and channels start; does not delay the Gateway from accepting connections.                                             |
| `gateway:shutdown`       | Shutdown begins, before channels and plugins stop; waits up to 1 second.                                                           |
| `gateway:pre-restart`    | An expected restart begins; waits up to 1 more second.                                                                             |
| `message:received`       | An inbound message is accepted; notification.                                                                                      |
| `message:transcribed`    | An audio transcript is ready; notification.                                                                                        |
| `message:preprocessed`   | Media and link preprocessing completed or was skipped; notification.                                                               |
| `message:sent`           | A send succeeded or failed; notification. Inspect `context.success`.                                                               |

After that wait, the Gateway continues shutting down and can exit before your handler
finishes. Keep shutdown handlers short.

Message events are observation points, not a complete audit and not a way to block
messages. Duplicate or suppressed messages, messages without a session key, and
fast native commands can skip them. Compaction can fail after its before event.

An unknown key such as `command:nwe` is still registered, but the loader warns and
`hooks info` reports it. OpenClaw never emits it.

`command:stop` does not fire for interrupts, restarts, or the watchdog. To act when
an agent finishes, use `before_agent_finalize` in [Plugin hooks](/plugins/hooks).

### Event context highlights

Values marked optional may be absent.

**`command:new` and `command:reset`:** `agentId`, `sessionEntry`,
`previousSessionEntry`, `commandSource`, `senderId`, `workspaceDir`, `storePath`,
and `cfg` on the chat command path. Gateway reset uses
`commandSource: "gateway:sessions.reset"`, Gateway agent reset uses
`gateway:agent`, and session creation can use `webchat`. Gateway callers omit
`senderId`. Use `previousSessionEntry` for the session being replaced. A
`sessionFile` value can be a transcript identifier rather than a readable file path.

**`command:stop`:** optional `sessionEntry`, `sessionId`, `commandSource`, and
`senderId`.

**`session:auto-reset`:** `cfg`, `agentId`, `workspaceDir`, `storePath`,
`sessionEntry` identifying the ended `sessionId` and optional `sessionFile`,
`reason` (`daily` or `idle`), and optional `transcriptArchived`, `nextSessionId`,
and `nextSessionKey`.

**`agent:bootstrap`:** `workspaceDir`, mutable `bootstrapFiles`, and optional
`cfg`, `sessionKey`, `sessionId`, `agentId`, and `connection`. When present,
`connection` contains the authenticated ingress plugin `source` and its opaque
connection `id` (for MCP Relay, `source: "mcp-relay"` and the grant ID). These
run-scoped facts come from host admission, not message or tool arguments. They
identify a connection, not the person currently using it, and confer no
authority. Direct web chat has no connection. Hooks run when the harness
resolves bootstrap; this does not refresh an already retained native-session
instruction snapshot or erase prior conversation context.

Each bootstrap record has `name`,
`path`, `missing`, and optional `content`. A handler can replace or extend the
array; duplicate paths, privacy filters, and context limits still apply.

**`session:patch`:** `sessionEntry` after the change, the submitted `patch`, and
`cfg`. The patch holds submitted settings, not a list of changed fields, and the
event can fire when a value did not change. It also fires for `/model`, the model
picker, and model changes through `session_status`, but not for every session write.

**Compaction:** both phases include `sessionId`, `missingSessionKey`,
`messageCount`, and optional `tokenCount`. Before also includes
`messageCountOriginal` and optional `tokenCountOriginal`. After includes
`compactedCount` and optional `summaryLength`, `tokensBefore`, `tokensAfter`, and
`firstKeptEntryId`. A missing token count does not mean zero.

**`gateway:startup`:** `cfg`, `deps`, and `workspaceDir`. **Shutdown and
pre-restart:** `reason` and `restartExpectedMs` (null when no restart is expected
on shutdown). Queued agent work and message delivery may not finish before shutdown.

#### Message context

`message:received` contains `from`, `content`, `channelId`, and optional
`timestamp`, `accountId`, `conversationId`, `messageId`, `media`, `originalMedia`,
`mediaStagingPending`, and `metadata`. Content prefers a nonblank command body,
then raw body, then generic body.

Received `metadata` can contain `to`, `provider`, `surface`, `threadId`,
`senderId`, `senderName`, `senderUsername`, `senderE164`, `guildId`, `channelName`,
and `topicName`. Legacy attachment aliases are `mediaPath`, `mediaUrl`,
`mediaType`, `mediaPaths`, `mediaUrls`, and `mediaTypes`; remote-staging metadata
can also include `mediaRemoteHost`, `mediaStagingPending`, and corresponding
`originalMediaPath`, `originalMediaUrl`, `originalMediaType`, `originalMediaPaths`,
`originalMediaUrls`, and `originalMediaTypes`. Prefer the structured media arrays.

`message:transcribed` and `message:preprocessed` contain `channelId`, `cfg`, and
optional `from`, `to`, `body`, `bodyForAgent`, `timestamp`, `conversationId`,
`messageId`, `senderId`, `senderName`, `senderUsername`, `provider`, `surface`,
and the structured media fields. Transcribed adds required `transcript` text;
preprocessed adds optional `transcript`, `isGroup`, and `groupId`.
`bodyForAgent` is the enriched body prepared for the agent. `mediaPath` and
`mediaType` are deprecated first-attachment aliases. These contexts have no
`accountId` or `metadata`.

Each structured media fact can contain `path`, `url`, `contentType`, `kind`,
`transcribed`, `messageId`, `source`, and `workspaceDir`. Facts preserve source
order. Attachments from a quoted or replied-to message carry `source: "quote"`;
attachments sent with the current message omit it.
When `mediaStagingPending` is true, `media` is withheld and `originalMedia`
describes the original attachments; do not treat remote paths as local files.

`message:sent` contains `to`, `content`, `success`, `channelId`, and optional
`error`, `accountId`, `conversationId`, `messageId`, `isGroup`, and `groupId`.
A missing event proves neither success nor failure. Outbound delivery can report one
outcome per message rather than per text chunk, and a partial failure can include a
message ID for a part already sent. Do not blindly resend on failure: you can
duplicate a delivered part.
