---
summary: "Durable inbound events for channel plugins: queueing, duplicate handling, retention, safe side effects, reloads, and account restarts"
read_when:
  - You are moving a channel onto the durable ingress queue
  - You need retention, duplicate handling, or at-least-once rules
  - You are opting a multi-account channel into account-scoped restarts
title: "Durable channel ingress"
sidebarTitle: "Durable ingress"
---

Save inbound events before you process them, so a crash or restart does not lose messages.
Part of the [Building channel plugins](/plugins/sdk-channel-plugins) guide.

<a id="inbound-ingress-(experimental)"></a>
<a id="inbound-ingress-experimental"></a>

## Inbound authorization

To decide whether an event may reach the agent, use the experimental
[Channel ingress API](/plugins/sdk-channel-ingress). Pass its exact result to `buildContext` as
`channelIngress`.

<a id="durable-ingress-and-replay-dedupe"></a>

## Queue events and drop duplicates

Use `createChannelIngressMonitor` from `openclaw/plugin-sdk/channel-outbound`. See
[Channel outbound API](/plugins/sdk-channel-outbound#durable-ingress-monitors) for its options.

- Save the raw transport event in one place, before you normalize it.
- For webhooks, acknowledge only after the event is saved.
- Use one lane per conversation, so its messages run in order.
- Mark the event complete when a turn takes it over.

A completed `event_id` is remembered for the retention window, so a late redelivery is
dropped. Add your own replay guard (`openclaw/plugin-sdk/persistent-dedupe`) only when you need
a different key or a longer window. For example, Telegram also checks `chat_id:message_id`,
because one message can arrive under a new `update_id`. Await its commits and deletions before
you finish.

Optional settings:

| Setting                                     | Use                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `drain.startLimit`                          | Concurrent starts, `32` by default. More messages wait in the queue.                                                                                               |
| `receiveOrder(payload)`                     | Breaks ties between events received in the same millisecond, using the transport's sequence number.                                                                |
| `reuseAdmissionFactsForFreshClaims`         | Skips the second inspection of a new event. Use it only when inspection neither prepares delivery data nor authorizes effects.                                     |
| `readLaneBacklog({ includeRetryBackoff? })` | In the dispatch lifecycle. Returns waiting events in the same lane, except the current one. Set `includeRetryBackoff: true` to include events waiting for a retry. |
| `shouldHoldFlush(items)`                    | In the inbound debouncer. Delays a quiet-timer flush until its deadline. Explicit flushes skip it.                                                                 |

`agent-database-preparation-pending` in the logs means a message is waiting for its agent's
database to be ready. The log names the agent and channel, and the message is not lost.

### Transport classes and retention

| Transport                     | Rule                                                                                                          | Examples                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Acknowledged webhook or event | Return success only after the event is saved. If saving fails, let the platform retry.                        | Slack, SMS, Zalo, Microsoft Teams, Google Chat, LINE, Synology Chat, Telegram webhooks |
| Polling or stream             | Advance the cursor or acknowledge only after the event is saved. Without a cursor, await each event in order. | Telegram polling, Signal, Tlon                                                         |
| Socket without redelivery     | The platform cannot resend an event. The queue only covers local crashes and restarts.                        | IRC, Mattermost, Twitch, Zalo Personal                                                 |

For buttons, shortcuts, and other direct interactions, call
`monitor.dispatchDirect(() => dispatch(event))` before you acknowledge the delivery. The work
continues after the webhook connection closes. These interactions are not saved, so they are
lost if the process stops.

By default, the queue keeps completed and failed events for 30 days, up to 20,000 of each. An event is
removed when it reaches either limit. To match the platform's retry window or your disk budget, set
`completedTtlMs`, `completedMaxEntries`, `failedTtlMs`, or `failedMaxEntries` in `retention`. Bundled
channels with less traffic usually keep 1,000 to 2,000 completed events.

Messages dropped because the queue is full do not trigger a failure notice and do not count as
dead letters in Health and Doctor. `listFailed()` still includes them.

### At-least-once side effects

<Warning>
If the process stops after a side effect but before the event is marked complete, the event runs
again and repeats the effect.
</Warning>

For work that is not safe to repeat, such as config writes, storage clears, or notices outside
the reply, use `createIngressEffectOnce(...)` from `openclaw/plugin-sdk/ingress-effect-once`:

- Create one helper per queue and account, with a stable, unique `namespacePrefix`.
- Give each call the `eventId` and an effect name. If the effect throws, a retry can run it
  again.
- Set `ttlMs` to at least the queue's retention plus the longest downtime and retry delay you
  expect.
- Set `stateMaxEntries` high enough for every event and effect in that window. When it is too
  low, the oldest record is removed and its effect can run again.

If storage fails, the call rejects; pass `onDiskError` to observe it. An effect can still repeat
if the process stops before the record is saved, or if the record expires while its event is
pending.

<a id="dynamic-policy-publication"></a>

### Apply policy changes without a restart

List config fields in `reload.noopPrefixes` when your plugin reads them live and needs no
restart. `*` matches one key, for example `channels.example.accounts.*.allowFrom`. The most
specific entry wins.

Create the reader with `createRuntimeConfigReader` when the account starts, and read the policy
for each new event. Do not keep a copy of an allowlist from startup. If you resolve names
asynchronously, check the policy again afterwards. An asynchronous `shouldSupersedePending` can
return a synchronous guard that makes this check.

Leave credentials, transport settings, and account lifecycle fields on the restart path. Do not
list a whole `accounts` subtree. The `usePublishedModelRuntime` argument is accepted but has no
effect.

<a id="account-scoped-restart-contract"></a>

### Restart one account at a time

A channel config change restarts the whole channel by default. Set
`reload.accountScopedRestart: true` only when:

- resolving an account reads shared fields and that account, never another account
- the Gateway can stop and start one account without affecting the others

It applies to changes under `channels.<channel>.accounts.<non-default-id>`, including removal.
The Gateway matches authored keys to plugin-listed account IDs in the previous and candidate
configs, stops a removed account without starting a replacement, and does not wait for unrelated
Gateway work on removal-only reloads. Changes to shared fields, `accounts.default`, ambiguous
identities, or unresolvable surviving accounts still restart the whole channel. Do not set it
when behavior depends on how many accounts exist.

When an account stops:

- Clean up with the config and account passed to `stopAccount`, even if the new config no longer
  has the account.
- Finish status updates before the `stopAccount` promise settles. Later ones are ignored.
- Wait for accepted events to be saved, then dispose of the drain and await it. The queue
  recovers waiting events at the next start; do not add your own replay.

If an account switches to a different bot or identity whose event IDs can overlap, call
`purge({ signal })` on the queue before you reset the cursor. Stop the account's producers and
drain first. It deletes every event saved for that channel and account, and returns the count.
Keep the old identity marker until the purge succeeds, and check for cancellation before you
reset the cursor. If the queue has no `purge`, fail instead of skipping it. Do not purge for a
restart or token rotation with the same identity.
