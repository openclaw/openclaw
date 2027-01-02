---
summary: "How OpenClaw adjusts chat history for each provider before a model request"
read_when:
  - You are debugging provider request rejections tied to transcript shape
  - You see omitted-content markers or synthetic tool results in model context
  - You are investigating tool-call id mismatches across providers
title: "Transcript hygiene"
---

Providers have different rules for chat history. Before each model request, OpenClaw adjusts a copy of the history to meet those rules. The saved transcript does not change.

For storage details, see [Session management deep dive](/reference/session-management-compaction).

<Warning>
Secrets are not masked in model context or saved transcripts. Tool arguments, tool results, and conversation text keep their content, including the text of `.env` files the agent reads. Only logs and diagnostic exports mask secrets.
</Warning>

## What the model sees

<a id="delivered-command-exchanges" />
<a id="delivered-automation-results" />

### Commands and automation results

- **Slash commands and their replies** stay in the conversation, so the model sees them later. This includes command menus and buttons on Discord, Telegram, Slack, and Mattermost. Login codes, pairing codes, login URLs, and sensitive `/config set` or `/debug set` values are redacted first. `/btw` and `/side` are not kept.
- **Automation results** appear to the model as a labelled message that starts with `[OpenClaw background result]`. The label says the text came from a separate background run and is not a new request.
- **Spoken replies** with no text appear to the model as the text that was spoken.

<a id="failed-attempts-and-recovery" />

### Failed attempts

Failed attempts stay in the saved transcript with their error and usage. The model does not see empty failed turns or failed tool calls without a result. If a failed turn finished some tool calls, the model sees those.

<a id="global-rule-runtime-context-is-not-user-transcript" />

### Hidden runtime context

OpenClaw can add system context to a turn. That text goes to the model. It does not appear as your message in chat history, and compaction summaries and saved notes leave it out.

<a id="global-rule-inter-session-input-provenance" />

### Messages between sessions

When an agent sends a prompt to another session with `sessions_send`, the message starts with an `[Inter-session message] ... isUser=false` marker. The marker names the source session, channel, and tool when known. The saved message has `role: "user"` and `message.provenance.kind = "inter_session"`, so your code can tell it apart from a person's message.

<a id="where-this-runs" />
<a id="historical-behavior-pre-2026-1-22" />

## Rules for every provider

<a id="global-rule-image-sanitization" />

### Images

Oversized images are scaled down and recompressed. The largest side is set by `agents.defaults.imageMaxDimensionPx` (default `1200`). A lower value uses fewer tokens; a higher value keeps more detail.

A corrupt image is replaced with an `omitted image payload` note. The rest of the message is kept.

<a id="global-rule-malformed-tool-calls" />
<a id="global-rule-oversized-saved-tool-arguments" />
<a id="global-rule-tool-result-pairing" />

### Tool calls

- A tool call with no `input` and no `arguments` is dropped.
- Each tool call must have one result. OpenClaw moves a misplaced result next to its call. It drops results it cannot match and adds an error result where one is missing.
- A result that was added this way means the outcome is **unknown**. The tool may have run. Check the current state before you repeat an action with side effects. On OpenAI Responses models, this result says `aborted`.
- Arguments over 1,048,576 characters are replaced with `[Saved tool arguments omitted ...]`. You can continue the chat. The full arguments stay in saved history.
- Past calls to a tool that is now disabled or removed stay in history. They do not make the tool available again.

<a id="global-rule-incomplete-or-silent-reasoning-only-turns" />

### Empty and reasoning-only turns

- Blank text blocks are removed, unless the provider needs them to verify reasoning.
- A user message that becomes empty gets a placeholder that says content was omitted.
- A turn with only reasoning is dropped when the output limit cut it off, or when its only text was `NO_REPLY`.

<a id="provider-matrix-current-behavior" />

## Rules by provider

| Provider                                     | Adjustments                                                                                                                                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI and Codex (Responses)                 | Keeps encrypted reasoning items with the output they belong to. Drops them when you switch models. Normalizes malformed call IDs. Does not reorder turns.                                                |
| OpenAI-compatible Chat Completions           | Removes reasoning from earlier turns, except for some custom models. See [Reasoning on compatible endpoints](#reasoning-on-compatible-endpoints). Sends past calls to unavailable tools as text.         |
| Google (Gemini API, Gemini CLI, Antigravity) | Uses alphanumeric tool call IDs. Alternates turns, and adds a short user message if history starts with the assistant. Antigravity Claude drops unsigned thinking blocks.                                |
| Anthropic and MiniMax                        | Merges consecutive turns, except on newer Claude models. Drops thinking from before a compaction, and thinking without a valid signature. Removes a trailing assistant message when thinking is enabled. |
| Amazon Bedrock (Converse)                    | Merges consecutive turns. Drops empty failed turns, thinking from before a compaction, and thinking without a valid signature.                                                                           |
| Mistral                                      | Uses nine-character alphanumeric tool call IDs.                                                                                                                                                          |
| OpenRouter Gemini                            | Removes thought signatures that are not base64.                                                                                                                                                          |
| OpenRouter Anthropic                         | Removes a trailing assistant message when reasoning is enabled.                                                                                                                                          |
| Other providers                              | Only the rules for every provider above.                                                                                                                                                                 |

When a whole assistant turn would become empty because its thinking was removed, OpenClaw keeps a short note that reasoning was omitted.

### Reasoning on compatible endpoints

For custom and self-hosted Chat Completions models, `reasoning` on the model entry decides whether earlier reasoning is sent back:

| `reasoning` | Behavior                                                      |
| ----------- | ------------------------------------------------------------- |
| `true`      | Sends reasoning from earlier turns.                           |
| unset       | Sends streamed reasoning back to the same provider and model. |
| `false`     | Removes reasoning from earlier turns.                         |

Reasoning always stays with its tool call until that tool call is finished.

## Related

- [Session management](/concepts/session)
- [Session pruning](/concepts/session-pruning)
- [Compaction](/concepts/compaction)
