---
summary: "Native and Control UI WebChat usage over the Gateway WebSocket"
read_when:
  - Debugging or configuring WebChat access
  - Understanding human mention delivery and retry behavior
title: "WebChat"
---

WebChat is the built-in chat with your agents. You can use it in the macOS and iOS apps or in the [Control UI](/web/control-ui/chat). It connects directly to the Gateway and uses the same sessions as your other channels. Replies always return to WebChat.

## Quick start

1. Start the Gateway.
2. Open the chat in the macOS or iOS app, or the Control UI.
3. Sign in to the Gateway. See [Auth basics](/web/dashboard#auth-basics-local-vs-remote).

For a remote Gateway, connect over [SSH or Tailscale](/gateway/remote). You do not need a separate WebChat server.

## Sending messages

- If the connection drops, see [Offline and reconnect](/web/control-ui/offline-and-reconnect) for queued messages and retries.
- If another person rewinds or switches the conversation before your message is sent, the Control UI holds it for review.
- After a graceful Gateway restart, a running conversation resumes by itself. After a crash, send a message to continue. See [Restart recovery](/gateway/restart-recovery).
- To reply to a specific message, right-click it and choose **Reply**. Replying to an attachment does not send the file again.
- A stopped reply can stay in the conversation as partial text.

### Attachments

- Text of more than 1,000 characters that you paste into a non-empty message becomes an attachment. Choose **Show in text field** to undo that.
- PNG images that are too large are resized in the browser, up to 25 megapixels. Animated PNGs and other file types are not resized.
- If a file is rejected, your text and other files stay. Choose a smaller file, or attach it again after a read error.
- If video compression fails, choose **Retry compression** or remove the video.
- **Download image** saves the original. See [Image viewing](/web/control-ui/chat#image-viewing).
- If the agent cannot send a file type, use [Files](/web/control-ui/chat#files) to download it, or ask for a ZIP.

### History

- Scroll up to load older messages.
- Signed-in readers of this session can see messages the agent sends with the message tool, even during a private subagent completion. For another chat, WebChat shows the recipient when known, the channel, the sent text, and file names, not the files themselves. Public session links omit sends to other chats.
- Very long messages load shortened first, then in full. `[chat.history omitted: message too large]` marks a message that is too large to show.
- Compaction appears as a divider. Earlier messages stay readable.
- Select the time on a finished reply to see its statistics. Generation speed (`tok/s`) appears only for supported local models.

## Speech

| Feature                         | Setup                                                                                                                                              |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Read aloud**                  | Configure `tts`. Run `openclaw doctor --fix` to move an older `messages.tts` config.                                                               |
| Dictation (hold the mic)        | Configure an audio model in `tools.media.models`, a Talk transcription provider, a matching `agents.defaults.voiceModel`, or Voice Call streaming. |
| Talk with your chat's agent     | Set `talk.realtime.mode: "stt-tts"`, and configure both transcription and speech output. Speech uses `talk.provider`, or else `tts`.               |
| Speech endpoint on your network | Set `models.providers.<id>.request.allowPrivateNetwork: true`.                                                                                     |

- The microphone needs HTTPS or localhost, and browser permission.
- File-based transcription shows text only after you stop.
- Guests can dictate in sessions they can write to. They cannot change the provider or start Talk.
- With `stt-tts`, **Stop** ends the call and its active reply. If an answer takes more than two minutes, the call ends and the answer appears in the chat.
- With `tools.media.audio.echoTranscript` enabled, the transcript of your voice note is saved in your message.

## Human mention delivery

Pick a person from the `@` list to [mention them](/concepts/multi-user#mentioning-people). Typing or copying `@name` as text does not notify anyone, and agents cannot mention people.

- A message that starts with a person and does not address the agent goes only to people. The agent does not run, but sees the message on its next turn.
- Other messages can still start the agent, for example `Thanks @Bob, those stickers look good.`
- The mention appears in **Notifications → Mentions** once the message is saved in the conversation. A message that is still queued does not notify.
- A resend does not notify twice. A new message does, even with the same text.
- Delivery is best-effort. See [mention retention](/concepts/multi-user#temporary-mentions-inbox) and [notification settings](/web/notifications#receive-human-mention-alerts).

### Mention API

`chat.send`, `sessions.create` (initial message), and `sessions.send` accept `mentions`: up to ten `{ profileId, start, end }` items. `start` is inclusive and `end` is exclusive, in UTF-16 code units.

These methods act for the authenticated profile. They need `operator.sessions.read` or broader read access.

| Method or event     | Contract                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users.mentionable` | Search with `{ sessionKey, agentId?, query? }`, or `{ agentId, visibility?, query? }` before a session exists. Optional `profileId` selects one person. Returns `{ users, truncated }` with only people you can mention. |
| `mentions.list`     | Call with `{}`. Returns `{ gatewayInstanceId, revision, items }`.                                                                                                                                                        |
| `mentions.dismiss`  | Pass `{ ids }` with up to 100 distinct entry ids. Returns the same shape. Unknown ids are ignored.                                                                                                                       |
| `mentions.changed`  | Event `{ gatewayInstanceId, revision }`. Call `mentions.list` again.                                                                                                                                                     |

On `UNAVAILABLE`, wait for the returned retry delay before you try again.

## Control UI agents tools panel

**Agent settings → Tools** has a **Tool preview** for the current session. It shows core, plugin, channel, and already-discovered MCP tools, using saved settings.

- A tool that is missing from the preview is not always disabled. Some tools appear only when a run starts.
- The panel shows a notice when MCP servers have not been connected or have changed. The preview does not start them.
- Clients can use `tools.effective(sessionKey=...)` for the preview and `tools.catalog` for the full catalog.

## Client developers

Clients use `chat.history`, `chat.startup`, `chat.send`, `chat.inject`, and `chat.message.get`. See [Chat history](/gateway/protocol/rpc-session-control#chat-history) for paging, cursors, and truncated messages.

| Parameter             | Methods                        | Effect                                                        |
| --------------------- | ------------------------------ | ------------------------------------------------------------- |
| `maxChars`            | `chat.history`, `chat.startup` | Text limit for one call.                                      |
| `toolResultMaxChars`  | `chat.history`, `chat.startup` | Shorter tool-result previews. Repeat it on each page request. |
| `maxBytes`            | `chat.history`, `chat.startup` | Page size target. Default 512 KiB, at most 6 MiB.             |
| `replyToId`           | `chat.send`                    | Transcript id of the message you reply to.                    |
| `expectedLeafEntryId` | `chat.send`                    | Reject the message if the conversation branch has changed.    |

`chat.send` needs an `idempotencyKey`. Reusing a key with the same content does not start a second run. Reusing it with different mentions is rejected. A `status: "started"` reply does not mean that the message is saved yet.

If assistant text appears during a run but disappears after a reload, compare the saved transcript with the `chat.history` result to see whether display filtering removed it.

## Configuration reference (WebChat)

WebChat has no config section of its own. If you still have `channels.webchat` or `gateway.webchat`, run `openclaw doctor --fix` to remove them.

These settings affect it. See [Configuration](/gateway/configuration) for details.

| Key                                                                     | Effect                                                                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `gateway.port`, `gateway.bind`                                          | WebSocket host and port                                                                |
| `gateway.auth.mode`, `gateway.auth.token`, `gateway.auth.password`      | Shared-secret sign-in                                                                  |
| `gateway.auth.allowTailscale`                                           | Tailscale Serve identity sign-in for the Control UI                                    |
| `gateway.auth.mode: "trusted-proxy"`                                    | Sign-in through a **non-loopback** [identity-aware proxy](/gateway/trusted-proxy-auth) |
| `gateway.remote.url`, `gateway.remote.token`, `gateway.remote.password` | Remote Gateway to connect to                                                           |
| `session.*`                                                             | Session routing and storage                                                            |

## Related

- [Control UI](/web/control-ui)
- [Dashboard](/web/dashboard)
- [Notifications](/web/notifications)
