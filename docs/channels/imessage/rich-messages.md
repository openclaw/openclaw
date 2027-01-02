---
summary: "iMessage tapbacks, threaded replies, effects, native polls, approval controls, and agent questions"
read_when:
  - Using reactions, edits, effects, or polls from an agent
  - Wiring exec approvals to iMessage
  - Debugging a missing action on the message tool
title: "iMessage private API actions"
sidebarTitle: "Private API actions"
---

## Private API actions

These actions need the [private API](/channels/imessage/private-api). They are available when `openclaw channels status --probe --json` shows `privateApi.available: true`.

All actions are enabled by default; use `channels.imessage.actions` to turn individual actions off:

```json5
{
  channels: {
    imessage: {
      actions: {
        reactions: true,
        edit: true,
        unsend: true,
        reply: true,
        sendWithEffect: true,
        sendAttachment: true,
        renameGroup: true,
        setGroupIcon: true,
        addParticipant: true,
        removeParticipant: true,
        leaveGroup: true,
        polls: true,
      },
    },
  },
}
```

<AccordionGroup>
  <Accordion title="Available actions">
    - **react**: Add/remove iMessage tapbacks (`messageId`, `emoji`, `remove`). Supported tapbacks map to love, like, dislike, laugh, emphasize, and question. Removing without an emoji clears whichever tapback was set.
    - **reply**: Send a threaded reply to an existing message (`messageId`, `text` or `message`, plus `chatGuid`, `chatId`, `chatIdentifier`, or `to`). Replying with an attachment needs an `imsg` build whose `send-rich` supports `--file`. With remote `imsg` v0.13.4, such a reply cannot target a nonzero message part.
    - **sendWithEffect**: Send text with an iMessage effect (`text` or `message`, `effect` or `effectId`). Short names: slam, loud, gentle, invisibleink, confetti, lasers, fireworks, balloon, heart, echo, happybirthday, shootingstar, sparkles, spotlight.
    - **edit**: Edit a sent message on supported macOS/private API versions (`messageId`, `text` or `newText`). Only messages the gateway itself sent can be edited.
    - **unsend**: Retract a sent message on supported macOS/private API versions (`messageId`). Only messages the gateway itself sent can be unsent.
    - **upload-file**: Send media/files (`buffer` as base64 or a hydrated `media`/`path`/`filePath`, `filename`, optional `asVoice`). Legacy alias: `sendAttachment`.
    - **renameGroup**, **setGroupIcon**, **addParticipant**, **removeParticipant**, **leaveGroup**: Manage group chats when the current target is a group conversation. These mutate the host's Messages identity, so they require an owner sender or an `operator.admin` Gateway client.
    - **poll**: Create a native Apple Messages poll (`pollQuestion`, `pollOption` repeated 2 to 12 times, plus `chatGuid`, `chatId`, `chatIdentifier`, or `to`). Recipients on iOS/iPadOS/macOS 26+ see and vote on it natively; older OS versions get a "Sent a poll" text fallback. Requires `selectors.pollPayloadMessage`.
    - **poll-vote**: Vote on an existing poll (`pollId` or `messageId`, plus exactly one of `pollOptionIndex`, `pollOptionId`, or `pollOptionText`). Requires `selectors.pollVoteMessage` and the `poll.vote` RPC method. With remote `imsg` v0.13.4, use `pollOptionId`.

    The agent sees each inbound poll's question, options, vote counts, and poll message ID.

  </Accordion>

  <Accordion title="Message IDs">
    Inbound messages carry a short ID (`MessageSid`) and, when available, a full GUID (`MessageSidFull`). If a short ID has expired, use the full one. An ID works only in the chat and account it came from.

  </Accordion>

  <Accordion title="Capability detection">
    OpenClaw hides private API actions when the last check found the bridge unavailable. To check again after `imsg launch`, run `openclaw channels status --probe`.

  </Accordion>

  <Accordion title="Read receipts and typing">
    OpenClaw marks accepted chats as read and shows a typing bubble in direct chats while the agent works. To turn off read receipts:

    ```json5
    {
      channels: {
        imessage: {
          sendReadReceipts: false,
        },
      },
    }
    ```

    Older `imsg` builds do not support this; OpenClaw logs one warning per restart.

  </Accordion>

  <Accordion title="Inbound tapbacks">
    The agent is told about tapbacks but does not reply to them. `channels.imessage.reactionNotifications` controls which ones it sees:

    - `"own"` (default): notify only when users react to bot-authored messages.
    - `"all"`: notify for all inbound tapbacks from authorized senders.
    - `"off"`: ignore inbound tapbacks.

    Per-account overrides use `channels.imessage.accounts.<id>.reactionNotifications`.

  </Accordion>

  <Accordion title="Approval polls and reactions">
    With `approvals.exec.enabled` or `approvals.plugin.enabled` set to `true`, approval requests appear in iMessage. You can answer in three ways:

    - **Poll:** a Messages poll with one option per allowed decision. This needs poll support in the bridge, an `imsg` 0.15.6 or newer bridge (older bridges can report the wrong message ID for a poll), and `channels.imessage.actions.polls` not set to `false`.
    - **Tapback:** when no poll is sent, `👍` (Like) means `allow-once` and `👎` (Dislike) means `deny`.
    - **Text:** `/approve <id> <decision>`, including `allow-always` when the request permits it.

    Add every approver to `channels.imessage.allowFrom` (or `channels.imessage.accounts.<id>.allowFrom`) as an E.164 phone number or Apple ID email. Chat targets such as `chat_id:*` are not valid approvers.

    <Warning>
    - `"*"` in `allowFrom` lets any sender approve.
    - With an empty `allowFrom`, polls and tapbacks are off, but anyone the DM policy permits can use `/approve`.
    - Polls and tapbacks ignore `reactionNotifications`, `dmPolicy`, and `groupAllowFrom`. Only the approver list counts.
    </Warning>

    - Your own tapback or poll vote from another Apple device counts as the account it was sent from, including in a direct chat with someone else. That account must be an approver. If OpenClaw cannot confirm which of your accounts sent it, the approval stays pending. Settle it on the Gateway with `openclaw approvals resolve <id> allow-once` (or `deny`). Recovering your own tapback from history after live delivery missed it needs `imsg` 0.14.0 or newer.
    - The `react` and `poll-vote` actions refuse approval prompts, so an agent that shares your Apple account cannot approve its own request with them.
    - Group chats get approval prompts only when approvers are configured.
    - Requests forwarded with `approvals.exec.mode: "targets"` (or the target half of `"both"`) arrive as text, not as a poll.
    - A Gateway restart ends pending approvals. Request a new one.

  </Accordion>

  <a id="question-reactions-1-2-3-4" />
  <Accordion title="Agent questions">
    When the agent needs your input, it asks in an ordinary message and you reply in
    plain text. iMessage does not support the [`ask_user`](/tools/ask-user) tool, and
    reactions do not answer questions.

  </Accordion>
</AccordionGroup>
