---
summary: "The channel message adapter surface: live and finalizer capabilities, progress visibility, commentary delivery, and native TTS voice delivery"
read_when:
  - You are declaring `message` adapter capabilities for a channel
  - You need progress, quiet-progress, or commentary delivery rules
  - You are wiring native voice-note delivery for a channel
title: "Channel message adapter"
sidebarTitle: "Message adapter"
---

Declare and wire the `message` adapter that core uses to send through your
channel. Part of the [Building channel
plugins](/plugins/sdk-channel-plugins) guide.

## Message adapter

Expose a `message` adapter with `defineChannelMessageAdapter` from
`openclaw/plugin-sdk/channel-outbound`. Declare only the durable final-send
capabilities your native transport actually supports, backed by a contract
test that proves the native side effect and returned receipt. Point text/media
sends at the same transport functions the legacy `outbound` adapter uses. For
the full API contract, capability matrix, receipt rules, live preview
finalization, receive ack policy, tests, and migration table, see
[Channel outbound API](/plugins/sdk-channel-outbound).

If your existing `outbound` adapter already has the right send methods and
capability metadata, derive the `message` adapter with
`createChannelMessageAdapterFromOutbound(...)` instead of hand-writing another
bridge. Adapter sends return `MessageReceipt` values. For legacy ids, derive
them with `listMessageReceiptPlatformIds(...)` or
`resolveMessageReceiptPrimaryId(...)` instead of keeping parallel `messageIds`
fields.

For turn adapters that aggregate confirmed visible sends, use
`createAcceptedChannelDeliveryResult(...)` from
`openclaw/plugin-sdk/channel-inbound`. It combines native `results` followed by
logical `deliveryResults`, including a partial-delivery error's accepted subset.
A logical result's receipt takes precedence over its legacy message IDs.
The result carries a receipt, `messageIds` (including an empty array), and
`visibleReplySent: true`; routing fields stay in the receipt. Optional `content`
is passed through, and `kind` and `replyToId` use the receipt builder's rules.
For batches that join accepted text with newlines, use
`createChannelDeliveryAccumulator({ kind?, replyToId? })` from
`openclaw/plugin-sdk/channel-outbound`.
Call `add(source, acceptedText?)` only after each physical send succeeds. `size`
counts accepted sends, and `result()` returns their combined receipt and nonempty
text, or a `no_visible_result` suppression for an empty batch. On failure, throw
`partialError(error)` to retain earlier sends and a nested partial-delivery
error's accepted subset; failures before any acceptance pass through unchanged.
Keep transport acceptance side effects, other content-joining rules, and whether
an identityless outcome needs a receipt in the adapter.

Channel actions and adapter capabilities come from the selected plugin
registration. An omitted `actions`, `message`, or `outbound` surface is not
filled from another plugin with the same channel ID. Prepared delivery handlers
created inside a registry scope retain that handle when invoked after the caller
leaves the scope.

Declare live and finalizer capabilities precisely - core uses these to decide
what a channel can do, and drift between the declared and actual behavior is a
contract test failure:

| Surface                               | Values                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `message.live.capabilities`           | `draftPreview`, `previewFinalization`, `progressUpdates`, `nativeStreaming`, `quietFinalization` |
| `message.live.finalizer.capabilities` | `finalEdit`, `normalFallback`, `discardPending`, `previewReceipt`, `retainOnAmbiguousFailure`    |

Channels with previews should use `createLivePreviewLifecycle(...)` from
`openclaw/plugin-sdk/channel-outbound` for final acceptance, promotion, and
cleanup. Supply real transport operations and explicit delivery results instead
of keeping channel-local final/cleanup flags. Native streaming and persistent
cards retain their transport-specific finalization; they are not required to
pretend to be deletable drafts. See
[Progress and preview delivery ownership](/plugins/sdk-channel-outbound#progress-and-preview-delivery-ownership).

Keep declared capabilities backed by
`verifyChannelMessageLiveCapabilityAdapterProofs(...)` and
`verifyChannelMessageLiveFinalizerProofs(...)` tests so native progress, edit,
fallback/retention, cleanup, and receipt behavior cannot drift silently.

### Thread action discovery

`channels capabilities` recognizes the account's advertised `thread-create`,
`thread-list`, `thread-reply`, `topic-edit`, `thread-close`, `thread-reopen`,
`thread-hide` and `thread-unhide` actions. If your adapter uses a
different action for an operation, declare it in `threading.operations`.
Discovery checks each operation against the account's enabled actions.
A reply mode, a binding or a channel's ordinary send action alone cannot
advertise thread support.

Set `capabilities.threads` to `false` when a send can only address a conversation.
OpenClaw rejects an explicit `threadId` for these channels before delivery,
including previews. A channel can still use `threadId` for actions such as
closing or reopening a topic. The message tool keeps the field when a permitted
action needs it. A native `reply` takes a message ID and can coexist with
threaded sends. Set `threading.acceptsThreadId: false` when the channel
supports native replies but cannot deliver a send or poll with a separate
thread ID. Keep account partitions and chat IDs out of thread receipts.

Choose `threading.threadAddressing` by how a normal reply affects placement.

- Use `"address"` (the default) when the destination already identifies the
  thread. This includes a parent plus a separate thread ID and a native
  channel that represents the thread. A quoted message alone does not move
  delivery into its own thread.
- Use `"message"` when replying to a message enters its thread. The provider
  can supply the root ID during message lookup.

Keep IDs opaque in core. Validate them using the platform's rules in
`resolveTarget`. Return a complete target when the platform embeds the ID
in the address. For a separate thread field, a plugin can declare the
following route.

```ts
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";

const threading = {
  threadAddressing: "address",
  operations: {
    reply: {
      action: "send",
      resolveTarget({ target, threadId }) {
        if (!threadId) {
          throw new Error("Provide the root message ID with --thread-id.");
        }
        return { target, threadId };
      },
    },
  },
} satisfies NonNullable<ChannelPlugin["threading"]>;
```

Use `action: "thread-reply"` when the plugin has a dedicated reply action.
When the provider implements a thread as a native message reply, declare
`action: "reply"` and return an explicit `messageId`. A reply action alone
does not advertise threading. Keep the
quoted message in `replyTo` separate unless the endpoint uses it as the
thread anchor. Reject conflicting IDs and incomplete
addresses before dispatch. The existing `resolveCliActionRequest` hook still
handles plugin options and channels without a reply declaration. For
creation, `operations.create` selects the advertised action after the hook
has translated the options.

Use `actions.describeOperatorThreadActions` to report enabled administrator operations separately. The Gateway requires `operator.admin` for `thread-delete`. The message tool never exposes that action to agents. A plugin must also verify the operator's confirmation, the complete destination, and the platform's deletion permissions before acting.

### Selecting the thread account

Use `threading.deliveryThreadIds` for delivery actions and thread controls.
A parser implies delivery unless a built-in policy takes precedence.
`topic-edit` can use the current topic even when `acceptsThreadId` is false.
Closing and reopening require an explicit selection. OpenClaw skips parsers
for `thread-create` and `topic-create` (parent chat) and for `thread-list` and
`download-file` (no inheritance).

Standalone send and poll calls omit a blank optional thread ID. In a
delivery action, the channel parser sees the caller's explicit value first.
Reject an invalid native parent here to prevent an unintended top-level
post or inherited reply. If the parser returns `undefined`, OpenClaw discards
blank input before inheritance. Returning a blank delivery ID is an error.

Return the effective ID or `undefined`. A Telegram poll with
`messageThreadId: 88` and `threadId: 77` targets topic 88. Reject conflicting
IDs for explicit controls. Telegram accepts positive, safe integer topic IDs.
Use digits for the topic in a chat-qualified ID. A standalone topic string
can also start with a plus sign, as in `+77`. Decimal and exponent strings
are rejected because a native action and the transport could disagree.

Chat-scoped parsers can return a function that validates the resolved
recipient and returns the ID. This requires `threading.resolveCurrentChannelId`
and a single `to` target. Return a nonempty string or a safe integer.
Standalone sends and polls check the supplied thread ID against the resolved
recipient too. Core delivery reuses the selected ID for that recipient.
If the outbound adapter rewrites a directory ID for delivery, implement
`messaging.normalizeTarget` so both forms return the same nonempty address.
A different recipient or thread stops the send before dispatch.
For a check that requires a live lookup, return local guidance from
`threading.getThreadPreviewWarning({ to, threadId })`. The hook receives the
resolved recipient and the selected ID. It also works with opaque IDs that
need no parser. Send and poll previews
include this text in `payload.warning` and the CLI output. Telegram warns when
a username still needs to match a chat-qualified topic. Use the numeric
chat ID to verify it offline.
To check a thread against a live recipient before writing a buffered upload,
implement `threading.prepareThreadUpload`. This runs on the sending host after
account and input validation. Previews and forwarded buffers skip the check.
Throw to stop delivery before a file is written. Return `undefined` if the
adapter needs no extra context. To reuse a verified recipient, return a
function that runs the supplied delivery once in that request's context.
Keep the authorized target and session intact. Never keep a lookup for a
later request or retry.

The Gateway validates the selected ID against its own resolved destination.
If your parser requires a chat-qualified address such as `room:7`, set
`scopedThreadId` on the callback to that address. The Gateway passes it
back to the parser to check the chat. Without this property, your parser
must accept the ID returned by the callback. The Gateway never replays
a thread hint that the parser discarded.
An invalid selection cannot fall through to an inherited thread.
Direct Gateway actions also check the ID against the native recipient.
They preserve plugin-specific addresses and implicit destinations. For a
directory name, use the message runner or pass the resolved recipient to
`message.action` directly. A plugin can map its own address fields through
`messageActionTargetAliases.poll.resolveDeliveryTarget` before thread selection.

If `threading.resolveCurrentChannelId` projects topic addresses, OpenClaw
calls `threading.resolveAutoThreadId` before choosing a delivery account.
The account ID can be unset. The inherited thread determines binding,
policy and delivery, including scheduled posts. The directory lookup uses
the original account. Posting limits apply to the selected sender and topic.
Set `topLevel: true` or `threadId: null` to suppress inheritance.

Creation uses the parent returned by
`conversationBindings.resolveConversationRef`. An explicit account
selection still takes precedence.

### Known threads

Use `directory.prepareThreadListing` when the channel can identify threads from an address but the platform cannot return a complete directory. The adapter takes one account and parent. Return candidate directory entries and a synchronous `resolve` function that rejects addresses outside that parent and maps valid conversations to an explicit delivery target and thread ID. Check the saved `peerId` and delivery `target` when a `threadId` could also identify a reply chain. Return the current thread name from `resolve`. The Gateway stores the address separately so a stale directory name cannot overwrite a session label.

The Gateway resolves each route and inserts authorized missing addresses into the conversation registry without creating sessions. It checks access before pagination. An operator can request a scoped page with `conversations.list` and `threads: { accountId, parent, pageToken? }` alongside `agentId` and `channel`. A partial result may have no more pages.

To support `message thread import`, return `resolveImport` from the same listing. Validate the whole batch against the selected account and parent, then return one directory entry per input in order. The Gateway checks each route before applying the batch. Preview and apply use `conversations.list` even when the plugin has no native `thread-list` action.

When thread IDs can repeat on another server or under a replacement account, return a stable, non-secret `threadOwnerId` from `prepareThreadListing`. Include the endpoint identity if servers assign IDs independently. Include a bot ID only if the bot owns the thread. Keep private URLs out of the identifier. Rotating credentials for the same owner must preserve it.

Use the same ID on entries returned by `listPeers` or `listGroups`, in the inbound `ConversationRouteThreadOwnerId` and on the route returned by `messaging.resolveOutboundSessionRoute`. When the outbound route is in the default namespace, return `null` to clear a previous owner. Omit the field when the namespace is unknown. The Gateway uses it to scope saved names, conversation references and duplicate checks. Check the same ID when resolving saved routes for general searches. When `fromRegistry` is true, reject a record missing a required owner ID.

For a malformed parent or a disabled chat, throw `params.inputError(message)` from either directory callback. The Gateway returns `INVALID_REQUEST`. Let provider and storage failures propagate so callers receive `UNAVAILABLE` and can retry.

Open plugin state stores inside `prepareThreadListing` and pass its `assertCurrent` guard to `openKeyedStoreV2`. The Gateway runs the returned callbacks after the plugin call ends. Use the prepared store in `onRegistered` to record successful backfill and in `notice` to claim a reminder for the authenticated operator. The Gateway calls `onRegistered` only after it resolves every in-scope candidate to the expected thread and verifies that the agent can see every address, including those beyond the current page.

When a client sets `threads.notice` to `"show"`, display the returned notice privately. After display, send `"acknowledge"` for the same parent and account without a page token. The Gateway calls `directory.acknowledgeThreadNotice` directly. Open its store with the new request's guard and settle only an existing claim. This keeps retries independent of page changes and provider availability. Model calls stay on the channel's existing conversation read path.

### Progress visibility acceptance

Progress callbacks report what the operator can see, not merely what a plugin queued. Return
`true` after accepting visible progress and `false` while delivery is pending or when no visible
update occurred. Existing synchronous and asynchronous callbacks that return `void` remain
backward-compatible and are treated as visible; new acceptance-aware implementations should use
an explicit boolean.

### Quiet progress presentation

Native progress renderers must retain approval requests when tool rows are
disabled, alongside authored progress text and plan rows. Intermediate tool
failures and nonzero command exits follow the tool-row visibility setting;
they must not bypass quiet mode. Terminal task errors still use normal error
delivery. The shared progress compositor applies this policy to its snapshots.

`resolveChannelStreamingPreviewToolProgress(entry, defaultValue?, mode?)` keeps
its shipped default of `true` when the second argument is omitted or
`undefined`. Bundled channels pass `mode !== "progress"` as the second argument
and their resolved streaming mode as the third argument, so unconfigured
`progress` drafts hide ordinary tool rows while `partial` and `block` previews
show them.

The compositor and formatter's `presentation: "summary"` option and the
checklist formatter's `plain: true` option are deprecated but retain their
explicit output until the next breaking SDK release. New callers should omit
them and use `streaming.progress.toolProgress` to control tool rows with the
standard progress markers.

When consuming prepared agent items, create the compositor with `preparedItems: true`.
`pushItemEvent` then owns visible tool progress; raw tool, command-output, and
patch callbacks retain diagnostic bookkeeping without adding duplicate rows.
Omit this option for existing plugins that use raw callbacks. Their arguments,
detail mode, custom line builder, and terminal command/patch rendering remain
supported. This is an adapter capability, not a user configuration setting.

Telegram additionally passes `showWorkStatus: true`. When `toolProgress` is
unset, this keeps one current-operation status and bounded subagent status rows
from prepared items. Explicitly setting `toolProgress: false` hides those rows
as well as the detailed tool log. This projection excludes arguments, command titles,
output, and private child prose; it retains the real item IDs for updates and
retractions. Discord leaves this capability disabled so tool and subagent
lifecycle rows require the tool log. Other adapters keep their existing
presentation unless they opt into this capability.

For default-on drafts, pass `progressRequiresReply: true` in reply options.
Dispatch uses its already-admitted reply expectation to keep optional quiet
turns private; queued turns use their own expectation, not the preceding turn’s.
This does not suppress required durable tool results such as approvals or media.

### Quiet acknowledgement and coalesced progress

`createStatusReactionController({ presentation: "acknowledgement", ... })`
keeps the initial reaction through work and success, skips inactivity warnings,
and retains the existing error/cleanup lifecycle. The default `activity` policy
continues to expose detailed lifecycle reactions.

For edited or native progress, `createDraftStreamLoop` and finalizable draft
controls accept `coalesceInFlight: true` to keep background updates arriving
during a send in the next throttle window. Explicit `flush()` still bypasses
the delay for attention and finalization. Cancel pending updates and await
in-flight work before closing or rotating a stream.

Use `createFinalizableDraftLifecycle` for physical deletion custody rather than
maintaining a plugin-local retry queue. `retire(id)` claims a detached preview;
`retire(id, { defer: true })` records it without deleting it immediately.
`cleanupPending()` retries retired IDs without deleting the current preview.
When transport cleanup policy must change, pass a synchronous `prepareCleanup`
callback to `cleanupPending`; it runs in order with clears, before deletion.
Rejected deletions remain owned for a later cleanup attempt.

For synchronous turn rotation, `reset()` advances `generation`, reopens delivery,
and resets the current message and pending updates. Published messages remain the
adapter's responsibility. `reset("discard")` also retires
creates from earlier generations when they settle. Call `createMessage(send, publish)`
inside the serialized send loop; its synchronous `publish` callback installs only
current-generation receipts. Capture `generation` before edits and recheck it before
publishing their results. `retireCurrent(stopForClear)` similarly fences awaited
cleanup. Adapters that already settle their sends before rotation can use
`resetMessage()` to reset identity and pending/throttle state without reopening delivery
or advancing the generation.

Pass `"keep"` as the throttle argument to `resetMessage("keep")` or
`reset("discard", "keep")` when rotation must preserve the existing throttle
window and scheduled flush. The default resets both. Transports that decide
stale-preview disposition during cleanup can pass `{ defer: true }` as the
third argument to `createMessage`; stale discarded receipts then enter deletion
custody without an immediate deletion attempt.

### Commentary delivery ownership

Set `commentaryPayloadsEnabled: true` when the channel supports durable commentary messages.
Channels that normally render commentary in one evolving progress draft can also provide
`shouldDeliverCommentaryPayloads`. Core freezes verbose visibility for the turn, registers that
getter through `onVerboseProgressVisibility`, evaluates the delivery callback once before
dispatch, and snapshots that result for the whole turn. Session changes apply on the next turn.
The callback is inert unless `commentaryPayloadsEnabled` is also `true`; without that static
opt-in, core neither evaluates the callback nor freezes the registered visibility getter.

Return `false` while the draft owns normal progress and `true` when verbose progress makes that
draft yield to durable commentary. Keep the callback synchronous and read only channel-owned,
already prepared state. Omitting it preserves durable delivery for existing plugins that use the
static opt-in. The callback does not control reasoning, partial replies, tool progress, or final
answers.

Inbound receivers that defer platform acknowledgements should declare
`message.receive.defaultAckPolicy` and `supportedAckPolicies` instead of hiding
ack timing in monitor-local state. Cover every declared policy with
`verifyChannelMessageReceiveAckPolicyAdapterProofs(...)`.

### TTS voice delivery

Declare native voice-note behavior under `capabilities.tts.voice`. Set
`synthesisTarget: "voice-note"` when TTS providers should produce a native
voice-note format. Set `captionedFinalText: true` only when the outbound voice
operation accepts visible final text and enforces its transport's caption and
overflow rules. Core then holds final-mode streamed text for that operation and
falls back to text when the voice payload is proven unsent.

The legacy `dispatchInboundReplyWithBase` helper remains available from the
deprecated `openclaw/plugin-sdk/inbound-reply-dispatch` compatibility shim.
Do not use it for new channel code; start with the `message` adapter, receipts,
and receive/send lifecycle helpers on `openclaw/plugin-sdk/channel-outbound`
instead.
