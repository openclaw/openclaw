---
summary: "The channel message adapter: live preview capabilities, progress visibility, commentary delivery, and native TTS voice delivery"
read_when:
  - You are declaring `message` adapter capabilities for a channel
  - You need progress, quiet-progress, or commentary delivery rules
  - You are wiring native voice-note delivery for a channel
title: "Channel message adapter"
sidebarTitle: "Message adapter"
---

Declare the `message` adapter that OpenClaw uses to send through your channel. Part of the
[Building channel plugins](/plugins/sdk-channel-plugins) guide.

## Message adapter

Create the adapter with `defineChannelMessageAdapter` from
`openclaw/plugin-sdk/channel-outbound`. If you already have a complete `outbound` adapter, use
`createChannelMessageAdapterFromOutbound(...)`. Declare only what your transport really
supports. See [Channel outbound API](/plugins/sdk-channel-outbound) for the full contract.

Sends return `MessageReceipt` values. To get message IDs from one, use
`listMessageReceiptPlatformIds(...)` or `resolveMessageReceiptPrimaryId(...)`.

When one reply needs several sends, combine the results:

- `createAcceptedChannelDeliveryResult(...)` from `openclaw/plugin-sdk/channel-inbound` merges
  native `results` and `deliveryResults` into one receipt with `visibleReplySent: true`.
- `createChannelDeliveryAccumulator({ kind?, replyToId? })` from
  `openclaw/plugin-sdk/channel-outbound` collects sends as they happen. Call
  `add(source, acceptedText?)` only after a send succeeds, then `result()`. On failure, throw
  `partialError(error)` to keep the sends that worked.

Declare preview capabilities precisely:

| Surface                               | Values                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `message.live.capabilities`           | `draftPreview`, `previewFinalization`, `progressUpdates`, `nativeStreaming`, `quietFinalization` |
| `message.live.finalizer.capabilities` | `finalEdit`, `normalFallback`, `discardPending`, `previewReceipt`, `retainOnAmbiguousFailure`    |

For previews, use
[`createLivePreviewLifecycle(...)`](/plugins/sdk-channel-outbound#progress-and-preview-delivery-ownership).
Test your declarations with `verifyChannelMessageLiveCapabilityAdapterProofs(...)` and
`verifyChannelMessageLiveFinalizerProofs(...)`.

If your channel delays platform acknowledgements, declare `message.receive.defaultAckPolicy` and
`supportedAckPolicies`. Test them with `verifyChannelMessageReceiveAckPolicyAdapterProofs(...)`.

### Progress visibility acceptance

Progress callbacks report what the user can see. Return `true` after visible progress was
accepted, and `false` when nothing was visible or delivery is still pending. `void` counts as
visible.

### Quiet progress presentation

When tool rows are turned off, still show approval requests, authored progress text, and plan
rows. Hide intermediate tool failures and nonzero command exits. Final task errors use normal
error delivery.

- `resolveChannelStreamingPreviewToolProgress(entry, defaultValue?, mode?)` defaults to `true`.
  To match bundled channels, pass `mode !== "progress"` and the streaming mode, so `progress`
  drafts hide tool rows by default.
- Pass `preparedItems: true` to the progress compositor when you feed it prepared agent items
  through `pushItemEvent`. Omit it if you use the raw tool callbacks.
- Pass `showWorkStatus: true` to show one current-operation status and subagent status rows while
  `toolProgress` is unset. Setting `toolProgress: false` hides them too. Telegram uses this.
- Pass `progressRequiresReply: true` in the reply options when drafts are on by default, so quiet
  turns stay private. Approvals and media are still delivered.

The compositor's `presentation: "summary"` and the checklist formatter's `plain: true` are
deprecated until the next breaking SDK release. Use `streaming.progress.toolProgress` instead.

<a id="quiet-acknowledgement-and-coalesced-progress"></a>

### Status reactions and draft streams

`createStatusReactionController({ presentation: "acknowledgement", ... })` keeps the first
reaction through work and success. The default, `activity`, shows each stage.

Pass `coalesceInFlight: true` to `createDraftStreamLoop` or the finalizable draft controls to
combine updates that arrive during a send. `flush()` sends at once. Before you close or rotate a
stream, cancel pending updates and await the send in progress.

`createFinalizableDraftLifecycle` deletes old previews for you:

| Call                                       | Effect                                                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `retire(id)`                               | Deletes a preview you no longer use. `{ defer: true }` only records it.                                    |
| `cleanupPending(prepareCleanup?)`          | Retries failed deletions. It does not delete the current preview.                                          |
| `createMessage(send, publish, { defer? })` | Creates a preview. `publish` runs only if the turn has not changed.                                        |
| `reset()`                                  | Starts a new turn and advances `generation`. `reset("discard")` also deletes previews still being created. |
| `retireCurrent(stopForClear)`              | Deletes the current preview after an awaited stop.                                                         |
| `resetMessage()`                           | Clears the current message without starting a new turn. Use it when all sends have finished.               |

Check `generation` before and after each edit. To keep the current throttle window, pass `"keep"`:
`resetMessage("keep")` or `reset("discard", "keep")`.

<a id="commentary-delivery-ownership"></a>

### Commentary messages

Set `commentaryPayloadsEnabled: true` when the channel can deliver commentary as separate
messages. If you normally show commentary inside a progress draft, also provide
`shouldDeliverCommentaryPayloads`:

- Return `false` while the draft shows it, and `true` when verbose progress replaces the draft.
- Keep it synchronous. Core reads it once per turn, so changes apply to the next turn.
- It does not affect reasoning, partial replies, tool progress, or final answers.

### TTS voice delivery

Declare native voice notes under `capabilities.tts.voice`:

| Field                           | Set it when                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `synthesisTarget: "voice-note"` | TTS providers should produce a native voice-note format.                                                                               |
| `captionedFinalText: true`      | The voice send accepts visible text and enforces caption limits. Core then sends the text with the voice note, or as text if it fails. |

`dispatchInboundReplyWithBase` and `openclaw/plugin-sdk/inbound-reply-dispatch` are deprecated.
Do not use them in new code.
