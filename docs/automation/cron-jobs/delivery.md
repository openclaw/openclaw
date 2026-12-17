---
doc-schema-version: 1
summary: "Announce, webhook, and none delivery modes, failure alerts, and output language"
read_when:
  - Routing automation output to a channel or a webhook
  - Tuning failure notifications, thresholds, and cooldowns
  - Fixing an automation that replies in the wrong language
title: "Automation delivery"
sidebarTitle: "Delivery"
---

An automation can finish its work without delivering the result to you. Check where it was supposed to go before running it again.

## Check a report

If your morning briefing didn’t arrive, open **Automations** and select the job. Check when it last ran and whether it finished. If it didn’t run, start with [automation troubleshooting](/automation/cron-jobs/troubleshooting).

Check the destination in the job’s settings. For a chat report, confirm the account, chat and topic. A blank destination doesn’t turn delivery off. OpenClaw can use a default destination, the original conversation or a previously used channel.

Compare the latest delivery status with the destination:

- **Delivered** means OpenClaw received confirmation, not that you read the message. Check the selected chat or thread.
- **Not delivered** can mean the automation intentionally stayed silent or the send failed. Check the suppression reason or delivery error before retrying.
- **Unknown** means OpenClaw can’t tell whether the message arrived. Look in the destination first. Running the job again can repeat the work or send a second report.
- **No delivery requested** means the run has no recorded delivery request. Check the job’s delivery settings if you expected a message.

If delivery succeeds after a delay, the latest status can update even when the original history entry still shows an error.

To set up your first reminder, follow the [Automations quick start](/automation/cron-jobs#quick-start). For a reply you requested directly in chat, see [Find a missing reply](/concepts/messages#find-a-missing-reply).

## Delivery and output

| Mode       | What happens                                                       |
| ---------- | ------------------------------------------------------------------ |
| `announce` | Send the result, then record confirmed delivery in the destination |
| `webhook`  | POST finished event payload to a URL                               |
| `none`     | No automatic notification or delivery to another chat              |

A successful primary webhook run with no nonblank summary intentionally skips the POST and records `deliverySuppressionReason: "empty"`, matching announce delivery's optional-output contract. Execution errors still send the error event even without a summary.

When a Gateway restart interrupts a running script before webhook delivery, OpenClaw sends the usual `finished` / `error` POST by default. Its error says that the Gateway restarted during the run and the script was not rerun. The run remains failed; the script is not replayed. This terminal notice has a five-second delivery budget during shutdown and uses the existing webhook destination and outbound policy. Operator cancellation does not send this notice, and a webhook already in progress is not resent. A hard process kill or an unavailable receiver can still prevent delivery; restart recovery does not retry the notice.

Primary webhooks record delivery after an HTTP 2xx acknowledgment. An HTTP rejection
records **Not delivered**. If the request may have reached the receiver but its
response is lost or times out, delivery stays **Unknown**; the transport does not
retry that ambiguous send. Required delivery also leaves completion unknown,
while best-effort delivery can complete successfully without claiming delivery.

When `gateway.publicOrigin` is configured and the Control UI is enabled, chat
notifications include an `Inspect` link into the Control UI. Command and script
completion announcements open the automation run; isolated agent announcements
open the run's session. Telegram and Discord show a compact **Inspect run**
link instead of the full URL; other channels retain the plain `Inspect: <URL>`
footer.

With `cron.labelResults: true`, an announced result opens with a `[job name]` line (the job id when it has no name) so the chat shows which automation produced it. Labels are off by default. The line is added only above a result that has text; a result without text is delivered unlabeled, so the label alone never counts as the delivered report.

With `announce`, the chat that receives the result owns it. The result is added to the conversation after the channel confirms delivery, using the content actually sent after channel transforms and hooks. OpenClaw writes one assistant message into that chat's transcript so the next reply can use it as context. The result records its job and run; retries do not duplicate it, and it can commit while a turn is running. Transcript writes remain ordered, and the running turn keeps ownership of its reply. Destination creation and remembered-route updates happen only after confirmed delivery; newly created destinations inherit the source session's required sandbox policy.

A newly committed visible result refreshes the destination's idle freshness, so a reply within the idle window retains the scheduled question. Replaying the same result, silent runs, and failed or uncertain deliveries do not refresh it. Recurring visible results can keep the destination idle-fresh; daily reset still uses the session start time.

- Delivery to the creating chat writes the result there.
- Delivery to a different chat or topic writes the result **only in the destination**, not in the creating chat.
- With no external route, such as a WebChat-created job, the creating conversation receives the result.
- Jobs created through the CLI or older releases also get a destination transcript when they deliver to a chat, even without a creating conversation.
- Neither `none` nor `webhook` adds a message to a separate destination chat.

If the destination chat belongs to a different agent, the result is sent but not added to either agent’s conversation.
Channel-native payloads without a text projection are sent without a conversation entry and record a warning. Without an external route, they are **Not delivered**.

Execution context is separate: `isolated` starts without conversation history, `current` reads bounded creating-conversation context in a child run of that conversation, and `session:<key>` uses a persistent execution session. The private run transcript and tool history are not copied into the destination.
With `session:<key>` and delivery `none`, a normal final reply still appears in the conversation where the job ran. No message-tool send is needed to put it there.
With `session:<key>` and an announcement without an external route, the creating conversation receives the result, even when the job runs in a different named session. The named session keeps its own reply, and failure alerts without a configured route go to the same creating conversation.
When a persistent execution session is already the destination conversation, its final assistant message is the result; OpenClaw does not append a second copy.
For an announcement without an external route, committing that result also satisfies required delivery for the persistent-session run.

Editing explicit delivery coordinates moves future results to that chat or topic. The captured creating-conversation binding remains immutable once recorded (an older job that names its conversation only by key records it when [bound](/cli/cron#binding-older-jobs-to-their-conversation)); changing the public `sessionKey` does not redirect implicit delivery. For an explicit external destination, starting a new session or resetting the destination chat does not stop delivery: the result goes into that chat's current session. Implicit creator-bound delivery names the creating conversation by its key: editing a message, switching a branch, starting a new session with `/new`, or a daily or idle reset keeps delivering into that conversation's current transcript. If the creating conversation was deleted, delivery fails visibly: the run records a not-delivered status with the reason, the Gateway logs a warning, and a configured failure-alert destination is notified; recreate the job or configure an explicit external destination. Command and script announcements keep an already resolved route without a source-generation check, matching their existing behavior. Cancellation does not interrupt the destination's active turn. A verified matching `message` tool send suppresses automatic resend, not the conversation result.

With no external route, the conversation commit itself completes delivery. WebChat receives the committed result immediately and returns the same message from `chat.history` after reconnect. Failed or uncertain external sends do not add a conversation result. Uncertain sends record a warning and are not blindly replayed. If the channel confirms delivery but the conversation write fails, delivery remains successful and the run records a warning that the result was not added to the conversation.

Conversation results and notifications share silent-reply handling. Suppressing a caption preserves attached media, and internal control tokens stay out of history. `none` disables automatic delivery; primary `webhook` delivery remains an external-only mode.

Do not set `delivery.channel: "webchat"`: internal conversation coordinates are not channel delivery targets. Leave the external route unset to deliver to the creating WebChat conversation.

<Warning>
  Every outbound automation webhook uses the strict SSRF guard. Loopback,
  private/internal, link-local, and other special-use targets are refused by
  default for primary delivery, completion and failure destinations, and
  failure-alert webhooks.

Allow only the receiver you trust with an exact hostname or IP exemption:

```json5
{
  cron: {
    webhookSsrfPolicy: {
      allowedHostnames: ["127.0.0.1"],
    },
  },
}
```

Use `dangerouslyAllowPrivateNetwork: true` under `webhookSsrfPolicy` only when
every configured automation webhook may reach trusted private-network
services. Leaving the policy unset keeps strict behavior.
</Warning>

Use `--announce --channel telegram --to "-1001234567890"` for channel delivery. For Telegram forum topics, use `-1001234567890:topic:123`; OpenClaw also accepts the Telegram-owned `-1001234567890:123` shorthand. Direct RPC/config callers may pass `delivery.threadId` as a string or number. Slack/Discord/Mattermost targets use explicit prefixes (`channel:<id>`, `user:<id>`). Matrix room IDs are case-sensitive; use the exact room ID or `room:!room:server` form from Matrix.

When an announcement omits `delivery.accountId`, OpenClaw uses the remembered session account, then the agent's channel binding, then the channel's configured default account. Set an explicit account to override this selection.

When you move an announcement from Telegram to Slack with `openclaw automations edit <id> --announce --channel slack --to channel:<id>`, the edit clears the old Telegram account. Use `--account` to select a specific Slack account. Edits that still resolve to the same channel keep the account. For a job that already has a stale account, set the correct account explicitly or use `--clear-account`.

In the Automations editor, choose **Its own session** under **Runs in** to start with fresh history. When no delivery destination is configured, choose a chat under **Report to** to send the result there. To continue the chat with its history, choose it under **Runs in**. The editor saves the conversation key, so renaming the chat keeps the job linked.

In the Automations editor, choose **To a chat** under **Send results** and enter the **Recipient**. If the menu offers **The owner’s direct messages**, choose it to send to the owner. To redirect that automation to another chat, choose **A chat or person** under **Advanced → Results → Send to**, then enter the **Recipient**. Choose a channel and an **Account ID** under **Advanced** to see suggested recipients for that account. Selecting a target preserves your chosen account and does not infer a topic. Changing the agent, delivery mode, channel, account, or recipient clears the previous topic when you save. These configured suggestions apply only to the primary announce destination; failure-alert routing remains separate. You can still enter a target that is not in the suggestions.

On hosts with multiple configured channels, isolated announce jobs created with `automations add|create` or changed with `automations edit` must set `--channel <channel-plugin-id>` unless a provider-prefixed `--to` or a preserved session route selects the channel. Use `--best-effort-deliver` only when unresolved fallback delivery is acceptable; it does not choose a channel, and a delivery failure does not fail the job.

Channel announcements retry transient failures only when no payload may have reached the recipient. A successful retry records delivery without retaining the earlier attempt's error, including with best-effort delivery. Partial or ambiguous sends are not replayed by the announcement retry loop.

When background recovery confirms the full result for the same run, the automation's latest delivery status is updated and its stale delivery error is cleared, provided the job's definition and latest run still match. The execution outcome and original run timing do not change. Captured completion history and one-shot cleanup policy also remain unchanged. Before finalization, an ACK for a retired route leaves the new occurrence unconfirmed rather than borrowing an earlier run's delivery status. Activity history remains a snapshot of the original completion. Results queued by an older version can still arrive while the previous delivery status remains, because older records may lack enough evidence to link the confirmation safely. OpenClaw does not resend an uncertain result just to repair the status display.

When announce delivery uses `channel: "last"` or omits `channel`, a provider-prefixed target such as `telegram:123` can select the channel before the scheduler falls back to session history or a single configured channel. Only prefixes advertised by the loaded plugin are provider selectors. If `delivery.channel` is explicit, the target prefix must name the same provider; `channel: "whatsapp"` with `to: "telegram:123"` is rejected instead of letting WhatsApp interpret the Telegram ID as a phone number. Target-kind and service prefixes (`channel:<id>`, `user:<id>`, `imessage:<handle>`, `sms:<number>`) stay channel-owned target syntax, not provider selectors.

For isolated jobs, chat delivery is shared: if a chat route is available, the agent can use the `message` tool even with `--no-deliver`. If the agent sends to the configured/current target, OpenClaw skips the fallback announce, unless every such send was a progress update (`final: false`). Otherwise `announce`, `webhook`, and `none` only control what the runner does with the final reply after the agent turn.

A cron job can use the `message` tool with its agent’s own Telegram bots, shared bots, and bots without an account-wide agent binding. On another agent’s bot, the job can post to a chat or topic bound to its agent. A wildcard peer binding covers chats of the matching kind. For example, if Alpha has `peer: { kind: "group", id: "*" }` on Beta’s bot, Alpha can post in a group that has no individual binding. A more-specific chat or topic binding takes precedence, so a post to Beta’s topic is refused. OpenClaw captures these decisions when the run starts.

This applies to every cron session target, implicit bot selection, and each destination in a broadcast. Event-triggered runs follow the same rule in isolation or in a session without a saved external chat destination. Configured announcements use the job’s delivery settings.

For Claude CLI runs, text-only announcements on channels that prefer the final
answer use that final message, not earlier progress narration. Silence and
structured-media delivery keep their existing rules.

A send to the delivery target does not end the job's turn unless it sets `final: true`, so steps after the send, such as updating a state file, still run.

Scheduled `message` actions use the Gateway that owns the live run, including
its current cancellation and tool-policy withdrawal. Agent tools have no
per-call Gateway URL or token; a prompt or template that still names
`gatewayUrl` or `gatewayToken` runs normally and those fields are ignored.
Without a scheduler-host binding, a scheduled action reports `Scheduled message
actions require an active bound Gateway.` Run the job on its owning Gateway.

When an agent creates an isolated reminder from an active chat, OpenClaw stores the preserved live delivery target for the fallback announce route. If it must recover a saved route, it reads the selected agent’s session store—even when the session key is the unqualified `global` alias. Explicit delivery targets still take precedence. When a [default destination](#default-destinations) applies to the job's creator or agent, no chat route is stored and the default is used instead. Internal session keys may be lowercase; provider delivery targets are not reconstructed from those keys when current chat context is available.

Implicit announce delivery uses configured channel allowlists to validate and reroute stale targets. DM pairing-store approvals are not fallback automation recipients; set `delivery.to` or configure the channel `allowFrom` entry when a scheduled job should proactively send to a DM.

An inferred bare channel ID, alias, or target prefix is not a destination, even
when a directory entry has the same name. This also applies to a saved `last`
route whose recipient is exactly that namespace. Set `delivery.channel`
explicitly or qualify `delivery.to`; this denial does not fall back to the first
allowlisted recipient. Other native recipients keep the existing policy fallback.

### Default destinations

Set `cron.delivery` to send every announce job that names no route of its own to one place, `cron.agents.<agentId>.delivery` to give one agent's jobs their own place, and `cron.creators.<profileId>.delivery` to give the jobs one person created their own place. For example, to send results to topic 1 of a Telegram forum unless a job says otherwise:

```json5
{
  cron: {
    delivery: { channel: "telegram", to: "-100123456789", threadId: 1 },
    failureAlert: { channel: "telegram", to: "-100123456789:topic:1" },
  },
}
```

The job owner is its `agentId`, else the agent in its session key, else the default agent. The job creator is the Gateway profile recorded when the job was created: the operator profile that created it, or the human profile that asked an agent to create it. Jobs created before creator recording, and jobs whose creator is channel-only, unknown, an agent with no delegating human, or the system, have no creator default. Primary results resolve in this order:

| Job delivery                                                                                    | Destination                                                                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Names a route: `channel` other than `last`, `to`, `threadId`, `accountId`, or `target: "owner"` | The job's own route (defaults ignored)                                               |
| `announce` (or omitted) with no route, creator has `cron.creators.<profileId>.delivery`         | The creator default                                                                  |
| `announce` (or omitted) with no route, owner agent has `cron.agents.<agentId>.delivery`         | The agent default                                                                    |
| `announce` (or omitted) with no route, only `cron.delivery` set                                 | The Gateway default                                                                  |
| `announce` (or omitted) with no route, no default configured                                    | Unchanged: creating conversation, remembered route, or the single configured channel |
| `none` or `webhook`                                                                             | Unchanged: defaults never add a chat destination                                     |

- The most specific default wins whole. A creator default replaces the agent and Gateway defaults, and an agent default replaces the Gateway default, instead of merging fields, because a recipient, thread, and account belong to the channel that supplied them.
- A default replaces the creating-conversation route for route-less announce jobs in every session target, including `current` and `main`. Results then land in the default destination, not the creating chat. To keep a job in a particular chat, set its `channel` and `to`.
- Why the creator outranks the agent: the person who set a job up chose where their results go, and that choice should follow them across whichever agent they used. An agent is a shared runtime that can serve several people, so its default is broader.
- An agent creating a job from a chat does not pin that chat as the job's route when a default applies to the requesting person or the job's agent; the job stays route-less and follows the configured default.
- `none` stays silent. A default does not give a `none` job a `message`-tool destination either.
- Defaults resolve at run time. Stored jobs are never rewritten, so changing or removing a default moves future results of every job that relies on it. Jobs that already store an explicit route, including routes pinned at creation by earlier releases, keep it.
- A default's `channel` must name an installed channel plugin; config validation rejects an unknown one, and `openclaw doctor` lists defaults whose channel plugin is not active. `cron.agents` keys that differ only by case are rejected.

Failure alerts have the same layers. `cron.creators.<profileId>.failureAlert` and `cron.agents.<agentId>.failureAlert` set the route fields (`mode`, `channel`, `to`, `threadId`, `accountId`) for that person's or agent's jobs; the creator route wins, and either replaces the `cron.failureAlert` route fields whole. Threshold, cooldown, skipped-run counting, and `enabled` stay Gateway-wide in `cron.failureAlert`. Failure routes also accept an optional `threadId`. For Telegram topics, use `to: "-100123456789", threadId: 1`; the existing `to: "-100123456789:topic:1"` form still works. No migration is required. Without these optional defaults, existing delivery and creating-conversation fallback behavior is unchanged. When no failure route is configured, alerts fall back to the job's primary announce destination, which includes a configured default destination. A `none` job still gets failure alerts through a configured failure route, as before.

### Owner delivery and direct messages

Set `delivery.target: "owner"` (`--delivery-target owner`) when a job should
resolve a positively identified owner DM at delivery time. This does not follow
the last group conversation or guess a recipient when owner identity is
ambiguous. `delivery.directPolicy: "block"` (`--direct-policy block`) blocks
direct/DM delivery for that job; the default is `allow`.

A missing owner route does not skip execution. The job still runs, and ordinary
delivery settlement records the unavailable destination without falling back to
the last conversation. An explicit DM block remains intentional non-delivery.

```bash
openclaw automations edit <job-id> \
  --announce --channel telegram --delivery-target owner
```

These policies support agent-turn jobs in any supported session, including `main`, and
non-main command or script jobs with chat delivery. Owner targeting cannot
be combined with `--to`, `--thread-id`, or `--webhook`. Setting it on an existing
job clears the previous explicit recipient and thread. Selecting a new explicit
recipient replaces owner targeting. Use `--clear-delivery-target` or
`--clear-direct-policy` to remove the stored policy.

Use `payload.includeReasoning: true` (`--include-reasoning`) on an agent-turn
job only when reasoning returned by the agent should accompany a meaningful result.
Reasoning alone does not create a notification; omitting this setting keeps ordinary
final-output delivery.

### Failure notifications

When you set a failure-alert webhook destination on an automation, use an HTTP
or HTTPS URL. The Gateway rejects an invalid URL before saving the change.

Failure-alert webhooks stay **Unknown** when the request may have reached the
receiver but its response is lost. An explicit HTTP rejection or a failure proven
to precede sending records **Not delivered** and allows the in-app fallback
notification, including when Gateway work admission refuses an alert before its
transport starts. An unknown outcome does not trigger that fallback.
When an alert on an owner-targeted route or a route with `directPolicy: "block"` is
recorded as Not delivered, its fallback turn stays in-session: it is not delivered
automatically and has no current external conversation for implicit sends.

A model-backed run can finish successfully even when its final reply says the requested task is blocked or could not be completed. The scheduler does not infer execution failure from assistant prose. Such a reply follows normal delivery: `announce` sends it, `none` stays silent, and `NO_REPLY` suppresses a text-only announcement without failing the run. A blocker report does not itself increment the execution-failure streak, trigger error backoff, or request a failure alert or owner-conversation repair. Runtime errors, such as provider failures and execution timeouts, still use the failure policy below.

Execution failures use one scheduler-owned threshold and cooldown policy. A job with an existing failure route is covered by default from its first failure, with a 1-hour cooldown between different failures. The same unresolved failure is raised again at most once a day, so a failed fix is noticed on the next run of a daily or weekly job. The route can be a resolved failure destination or the job's primary announce target. A job created from a conversation always has that conversation to notify. Other jobs with no such route generally stay quiet unless a per-job or global `failureAlert` object explicitly activates the policy.

If alerts aren't turned off, a sign-in failure can still post a notice in the agent's conversation even when the job has no alert or repair destination. If OpenClaw confirms that the model provider needs a new login, the notice tells you how to sign in. If the provider rejected its API key, the notice points you to Models in the OpenClaw app to check or replace the key. When OpenClaw confirms that no usable account is available for the model, the notice points to Models to check or add an account. If the final error doesn’t confirm a provider recovery step, or the automation lost Gateway access, the notice points to automation history without telling you to sign in to the provider.

When delivery was requested, an execution-failure alert in chat also says whether a message from the run reached its destination. It names the run's primary channel when known, even if the alert goes to a different channel. A progress update counts as a message; it does not mean the final report arrived. If delivery cannot be confirmed, the alert says so. Webhook messages are unchanged.

When a permission check refuses the run, the alert names the refusal as its cause, with the refusal's reason and next step. An alert's "times in a row" count covers only consecutive failures with the same cause; a different failure starts a new count. The `failureAlert.after` threshold still counts every consecutive failure.

A timed one-shot job that ends after a permanent failure or exhausted retries notifies on that final failure without waiting for the consecutive-failure threshold or the cooldown. A watcher-fired `on-exit` job ends on any execution error, including a transient one: retrying would rerun the watched command. Eligible owned jobs receive a repair request in their owner conversation; other jobs use the enabled failure-alert route. Operator cancellations and runs retired by a Gateway restart send no repair or alert. Removing a job also stops its pending or running repair notice. Editing the job does not stop the notice.

Repeated failures with the same cause form one incident and do not send repeated alerts, even after the cooldown expires or the Gateway restarts. A changed cause or destination can send a new alert after the cooldown. A successful run clears the incident and its cooldown without sending a notification, so the next failure can alert again; the recovery stays visible in automation history. Skipped runs and unknown delivery outcomes do not establish recovery. A successful quiet trigger check can recover a trigger failure, but cannot establish that a previously failed payload has recovered.

If the last alert was confirmed **Not delivered**, the next qualifying failure of the same incident retries only the transport within the quiet period. It does not repeat the in-app fallback or restart owner repair. **Delivered** and **Unknown** outcomes keep the existing incident quieting.

This retry does not replay historical alerts or reconstruct non-delivery facts that older runs already cleared. An intervening run that requests no alert can also clear the fact needed for this retry.

Startup recovery reconciles incidents from saved run outcomes without sending historical notifications. A saved successful run clears the old incident even if its job-state update was interrupted, so a later recurrence can alert again.

Failure notification routes resolve in this order:

1. Route fields in the job's `failureAlert` object.
2. `job.delivery.failureDestination`, layered over the destination fields in global `cron.failureAlert` (`mode`, `channel`, `to`, `threadId`, `accountId`), or over the creator's `cron.creators.<profileId>.failureAlert` route, else the owning agent's `cron.agents.<agentId>.failureAlert` route, when one exists. A `cron.failureDestination` block is not read directly; `openclaw doctor --fix` merges it into the global object.
3. The job's primary announce target, including a configured [default destination](#default-destinations).
   When this tier applies, failure alerts keep the primary target's owner targeting and `directPolicy`.

- `job.failureAlert: false` disables execution and required-delivery failure alerts for that job.
- Global `cron.failureAlert.enabled: false` disables inherited notifications. A per-job `failureAlert` object explicitly re-enables that job; `enabled: true` explicitly enables the global policy.
- A per-job `failureAlert` object or any global `cron.failureAlert` object activates and tunes the policy even when the job had no existing route.
- `delivery.bestEffort: true` suppresses inherited/default execution-failure alerts. An explicit per-job `failureAlert` remains authoritative.
- `delivery.failureDestination` is only supported on `sessionTarget="isolated"` jobs unless the primary delivery mode is `webhook`.
- Local-provider preflight skips use the normal failure-alert threshold, incident deduplication, and cooldown even when `failureAlert.includeSkipped` is unset or false. Start the provider or check its endpoint in automation history; recurring jobs remain enabled and resume after a later preflight succeeds. When a skipped one-shot has no remaining scheduled run, or the job is paused, restore the provider and use **Run Now** or reschedule the automation. Failure alerts distinguish these cases from jobs with another scheduled run. These skips do not request owner-conversation repair. Explicit alert opt-outs and best-effort policy still apply.
- `failureAlert.includeSkipped: true` opts a job or global automation alert policy into other repeated skipped-run alerts. Skipped runs keep a separate consecutive-skip counter, so they do not affect execution-error backoff.
- `openclaw automations edit` exposes per-job alert tuning: `--failure-alert`/`--no-failure-alert`, `--failure-alert-after <n>`, `--failure-alert-channel`, `--failure-alert-to`, `--failure-alert-cooldown`, `--failure-alert-include-skipped`/`--failure-alert-exclude-skipped`, `--failure-alert-mode`, and `--failure-alert-account-id`.
- When a job’s chat alert names Telegram and you switch it to Slack with `--failure-alert-channel slack`, the edit clears its Telegram account. If the job stores a Telegram recipient, pass `--failure-alert-to` with the Slack destination in the same edit. Clearing `--failure-alert-channel` also clears the old account when the inherited channel is different. Use `--failure-alert-account-id` to select a specific Slack account.

A `cron.update` edit that moves `delivery.failureDestination` to a different effective chat channel also clears its old account unless the patch selects an account explicitly. Same-channel edits keep the account. For an already-stale destination, set `delivery.failureDestination.accountId` to the correct account or clear it with `null`.

In the Control UI, custom failure alerts show stored threshold, cooldown, and mode overrides. An omitted channel displays the neutral `last` choice without storing it. Leave the threshold or cooldown blank, or choose **Default** for alert mode, to use the Gateway's normal global and routing defaults. Cooldowns accept decimal seconds with millisecond precision, including `0` for no cooldown; for example, `1.001` seconds preserves `1001` milliseconds. Editing other job fields or cloning a job preserves its alert policy, including its explicit thread/topic and skipped-run settings. Changing the destination clears a carried topic unless the same change supplies a replacement, matching normal delivery.

A required completion-delivery failure is distinct from an execution failure: a run can record `status: "ok"` with `completionStatus: "failed"`. It does not increment the execution-failure streak or backoff. A delivery-failure alert can notify through a resolved alternate failure destination without waiting for `failureAlert.after`. Repeated delivery failures also form one incident. Alerts for changed failures, including the first delivery failure after an execution alert, honor the shared job/global `failureAlert.cooldownMs` (default 1 hour); suppressed alerts still leave the delivery failure in run history. Skipped runs and quiet trigger checks do not clear a delivery incident or its cooldown; successful completion does. The scheduler never retries the already-failed primary route for an alert.

Chat failure notifications include the run start time in the agent's configured user timezone. When `gateway.publicOrigin` is configured and the Control UI is enabled, they also include an `Inspect` link to the automation run. Webhook message text stays stable; integrations can read the same instant from the structured `runAtMs` field and construct their own links.
Chat notifications show normalized failure causes or allowlisted producer facts for known command and script failures. Arbitrary commands, paths, provider bodies, secrets, delivery errors, skip reasons, diagnostics, and stack/error text remain in automation history. Failure webhooks retain the structured raw error for diagnostic integrations.

For billing failures, chat notices ask the provider account owner to check billing. For service errors and runs without a usable reply, the notice points you to automation history. A service error can occur before the automation reaches the model. The notice does not promise another attempt.

#### Owner-conversation repair

Repair is on by default for owned automations with inherited failure destinations: the first failure notice of a failure streak goes to the conversation that created the job instead of to chat, so its agent can fix the job before you see an error. If that turn cannot start, or fails before it replies (for example, the conversation's models are out of quota too), the normal alert is sent instead. A job with `failureAlert: false` gets neither.

An explicitly selected job-level failure destination bypasses repair: setting `channel`, `to`, or `accountId` in `job.failureAlert` or `job.delivery.failureDestination` sends the alert directly to the resolved failure route, even when the job has an owner conversation. No separate repair opt-out key is needed. Destinations inherited from the primary announce route or global `cron.failureAlert` keep repair-first behavior. Overrides that only tune `after`, `cooldownMs`, or `includeSkipped`, or only select `mode`, do not bypass repair. Explicit destinations still honor alert opt-outs, thresholds, cooldowns, quick-retry holds, and incident deduplication. Terminal one-shot failures still bypass the threshold as described above.

When an eligible job created from a conversation (it has an owner session) fails and the inherited alert would go to chat (`announce` mode), OpenClaw sends a repair request to that owner conversation instead of the alert. The request names the job and includes its definition (schedule, session target, trigger, and payload), the last run's start time, and the last error; the name, definition, and error are marked as untrusted data. Command jobs and on-exit or stream schedules are operator-only and alert as before.

The conversation handles the request as a system turn: it runs in that conversation's session, with its transcript, workspace, and tool policy, and the reply goes to the conversation's own route, including its thread or topic. Heartbeat settings do not apply. For recurring jobs, a transient outage gets no reply. A problem it can fix (the job itself through `automations update`, or the helper script or instructions file the job follows) gets fixed with no reply: you are not told, and the next run shows whether the fix worked. Otherwise it tells you in plain words what is broken and what it needs. For a terminal one-shot failure, the agent does the still-needed work or schedules a corrected automation, stays silent if the work is no longer needed, or asks you for what is missing. The repair turn acts for the job's requester, the same person or operator the job's own runs act for. When that requester is still an owner, the turn keeps owner-only tools such as automation control, so it can read the job's runs and update the job it repairs; OpenClaw rechecks owner status before each owner-only action. When the requester is not an owner, or no longer is, the turn can only read the automations that conversation can see. A job that records no requester uses the conversation owner's current access. Scheduler notices about a job, such as the auto-disable notice, follow the same rule.

The scheduler's repair instructions stay in the model transcript, not the chat feed. Chat shows only the agent's repair note or request for help; pending inputs, live updates, and reloaded history omit the internal request.
When the scheduler's brief permits `NO_REPLY`, a silent repair is accepted without
an empty-reply error in WebChat. Public provenance labels do not grant that permission.

Each failure streak gets one repair request. If the next run fails as well, whatever the cause, the repair did not work and the normal failure alert goes to you at once. Later failures in the same streak follow normal alert deduplication (a new cause after the 1-hour cooldown, the same failure at most once a day). Command jobs, on-exit and stream schedules, and jobs without an owner conversation get the alert instead. If the repair request cannot start, or its turn fails without replying, the normal failure alert is sent. Recurring jobs keep running while the repair turn works, so a job that runs again before its repair turn finishes can alert you while the repair is still in progress. A successful run clears the incident silently, and the next failure streak gets a repair request again.

While a provider network failure, request timeout, overload, rate limit, or server error gets its quick scheduler re-runs (30 seconds, 1 minute, then 5 minutes, or the job's next scheduled run when that comes first), the alert and the repair request wait. The hold covers at most those three re-runs, whatever the schedule, and never applies when the job has no next run (disabled job, finished one-shot, or a schedule with no future slot). If those re-runs also fail, the normal alert or repair follows with the full failure count; if one succeeds, nothing is sent. Failures the job causes itself are not held: its own execution timeout, script failures, and command-job timeouts usually point at the job, so they alert or repair at the normal threshold.

Script setup refreshes retired tools after a plugin reload before execution begins. If that recovery fails, the alert explains that tools could not be refreshed and the script did not run, then points to automation history and plugin status. A monitor that could not run has no new evidence about the system it monitors.

When the job state and run history record `model_not_found`, the chat notice points to the model in Automations if the job has an editable model picker. For a system-event job that uses the main conversation, it points to that conversation’s model instead. The same distinction applies when the model can’t serve the request through its configured connection or the input is too large.

Known retired automation model routes fail before another inference request. For provider-declared retirements, `openclaw doctor --fix` replaces an override with the provider's declared successor when the agent's model policy allows it. Without a declared successor, it clears the override so the job inherits the agent default. If a pinned override's successor is disallowed, Doctor retains the reference and reports the required policy change. A missing account catalog entry or a discovery outage alone does not authorize a migration.

A failed run never turns a job off. A recurring job keeps its schedule, waits out its error backoff, and records the last error; a successful run resets the failure streak. A one-shot job ends after its final attempt. Only repeated schedule-computation failures auto-disable a job: after 3 errors it records `state.autoDisabled.reason` as `schedule-errors`, which `openclaw doctor` reports, and its owning agent receives a notice. Jobs disabled by earlier releases can still carry `consecutive-failures`. Raw errors stay in automation history. After fixing the cause, run `openclaw automations enable <jobId>`; enabling clears the recorded reason and failure streaks. Because disabled jobs are hidden by the default list, use `openclaw automations list --all` to inspect them.

A job linked to the exact conversation that created it pauses when that conversation is gone. If the conversation was removed or archived, or its bound worktree no longer exists, the next occurrence runs nothing: no trigger script, payload, or session turn. The job is disabled, and its owning agent receives one notice that names the conversation and the `openclaw automations enable <jobId>` command. A failure-alert route that includes skipped runs does not send a second notification. The pause is not an auto-disable, so it records no `state.autoDisabled` reason; the skip reason stays in automation history. Re-enabling does not detach the job, so the next occurrence pauses again while the conversation is still gone. Resetting the conversation with `/new` does not pause the job, and command jobs never pause. Jobs without an exact conversation link are unaffected. Automatic [session maintenance](/gateway/config-agents/sessions) does not archive a conversation while an enabled job it created depends on it, so only an explicit archive or removal pauses the job.

`openclaw doctor` lists linked jobs before they change: jobs that will pause at their next run because the creating conversation was removed or archived or lost its worktree, jobs whose creator is no longer an owner and will lose owner-only tools, jobs linked only by conversation key, jobs on a CLI backend whose owner-only tools will match embedded runs, and jobs whose creating conversation has no stored chat type and therefore gets no conversation memory. The review only reads stored jobs and sessions; it changes nothing, including with `--fix`.

### Scheduler notices in model context

Scheduler notices posted in a conversation, such as the pause, auto-disable, and refusal notices, are display rows: the model does not replay them as its own replies. When you reply directly after one, the model receives the latest such notice once, just before your reply, as a quoted data block that names the scheduler as its source and the time it was shown. The block is context, not an instruction, and it grants no permission: the model still uses its normal tools and access to act. This applies wherever the runtime receives conversation history (embedded, Agents API, Codex, and CLI backends that resume a native session or reseed from the transcript) and survives restarts and resumed sessions. A CLI backend that starts each turn without prior history does not receive it. A notice that a repair turn already handled, an older notice, a notice followed by a background result or another plugin notice, a notice from another plugin, and a notice in another conversation are not added. Script `notify` text posted as a chat notice is also not added, so [it never becomes input to a turn](/automation/cron-jobs/payloads#script-payloads): if you reply to one, include the details the model needs. No extra message or repair turn is started.

### Output language

Automation jobs do not infer a reply language from channel, locale, or previous messages. Put the language rule in the scheduled message or template:

```bash
openclaw automations edit <jobId> \
  --message "Summarize the updates. Respond in Chinese; keep URLs, code, and product names unchanged."
```

For template files, keep the language instruction in the rendered prompt and verify placeholders such as `{{language}}` are filled before the job runs. If the output mixes languages, make the rule explicit, for example: "Use Chinese for narrative text and keep technical terms in English."

A transport-resolved recipient can retain its captured-to-canonical target pair with positive native delivery proof. That pair permits only the same definition after the transport's own target normalization; a different recipient or other configuration edit still blocks writeback. Legacy receipts without the pair are not upgraded by inference.
