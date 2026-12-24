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

Check the destination in the job’s settings. For a chat report, confirm the account, chat and topic. A blank destination doesn’t turn delivery off: OpenClaw can use a default destination, the original conversation or a previously used channel.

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

### Webhook results

- A successful run with no nonblank summary skips the POST and records `deliverySuppressionReason: "empty"`. Execution errors still send the error event; trigger script errors can only send a [failure alert](#failure-notifications).
- An HTTP 2xx records **Delivered**. An HTTP rejection records **Not delivered**. A lost or timed-out response records **Unknown** and is not retried. Required delivery then leaves completion unknown; best-effort delivery can complete without claiming delivery.
- If a Gateway restart interrupts a running script before webhook delivery, OpenClaw sends the usual `finished` / `error` POST with an error saying the Gateway restarted and the script was not rerun. The run stays failed. The notice has a five-second budget during shutdown and is not retried. Operator cancellation sends no notice.

### Chat results

When `gateway.publicOrigin` is configured and the Control UI is enabled, chat notifications include an `Inspect` link: command and script completions open the automation run, isolated agent announcements open the run's session. Telegram and Discord show a compact **Inspect run** link; other channels show `Inspect: <URL>`.

With `cron.labelResults: true` (default off), an announced result with text opens with a `[job name]` line (the job id when it has no name).

With `announce`, the chat that receives the result owns it. After the channel confirms delivery, OpenClaw writes the content actually sent as one assistant message in that chat's transcript, so the next reply can use it as context. Retries do not duplicate it. A destination chat created this way inherits the source session's required sandbox policy. A new visible result refreshes the destination's idle freshness; daily reset still uses the session start time.

- Delivery to the creating chat writes the result there.
- Delivery to a different chat or topic writes the result **only in the destination**.
- With no external route, such as a WebChat-created job, the creating conversation receives the result.
- Jobs created through the CLI also get a destination transcript when they deliver to a chat.
- `none` and `webhook` add no message to a separate destination chat.
- If the destination chat belongs to a different agent, the result is sent but not added to either agent’s conversation.
- Channel-native payloads without a text projection are sent without a conversation entry and record a warning. Without an external route, they are **Not delivered**.

Execution context is separate: `isolated` starts without conversation history, `current` reads bounded creating-conversation context in a child run, and `session:<key>` uses a persistent execution session. The private run transcript and tool history are not copied into the destination.

- With `session:<key>` and delivery `none`, a normal final reply still appears in the conversation where the job ran.
- With `session:<key>` and an announcement without an external route, the creating conversation receives the result, and failure alerts without a configured route go there too.
- When the execution session is already the destination conversation, its final assistant message is the result; no second copy is appended.

Editing explicit delivery coordinates moves future results to that chat or topic. Changing the public `sessionKey` does not redirect implicit delivery (to bind an older job to its conversation, see [binding older jobs](/cli/cron#binding-older-jobs-to-their-conversation)). Starting a new session, `/new`, branch switches, and daily or idle resets keep delivering into the destination conversation's current transcript. If the creating conversation was deleted, delivery fails visibly: the run records not-delivered with the reason, the Gateway logs a warning, and a configured failure-alert destination is notified. Recreate the job or configure an explicit external destination. A verified matching `message` tool send suppresses automatic resend, not the conversation result.

With no external route, the conversation commit completes delivery, and WebChat returns the same message from `chat.history` after reconnect. Failed or uncertain external sends add no conversation result; uncertain sends record a warning and are not replayed. If the channel confirms delivery but the conversation write fails, delivery stays successful and the run records a warning.

Silent replies are handled the same for conversation results and notifications. Suppressing a caption keeps attached media.

Do not set `delivery.channel: "webchat"`. Leave the external route unset to deliver to the creating WebChat conversation.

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

### Targets and accounts

Use `--announce --channel telegram --to "-1001234567890"` for channel delivery. For Telegram forum topics, use `-1001234567890:topic:123` or the `-1001234567890:123` shorthand. RPC/config callers may pass `delivery.threadId` as a string or number. Slack/Discord/Mattermost targets use explicit prefixes (`channel:<id>`, `user:<id>`). Matrix room IDs are case-sensitive; use the exact room ID or `room:!room:server`.

When `delivery.channel` is `"last"` or omitted, a provider-prefixed target such as `telegram:123` selects the channel before session history or a single configured channel. Only prefixes advertised by the loaded plugin are provider selectors. With an explicit channel, the prefix must name the same provider: `channel: "whatsapp"` with `to: "telegram:123"` is rejected. Target-kind prefixes (`channel:<id>`, `user:<id>`, `imessage:<handle>`, `sms:<number>`) are channel target syntax, not provider selectors.

When an announcement omits `delivery.accountId`, OpenClaw uses the remembered session account, then the agent's channel binding, then the channel's default account.

Remembered threads require matching channels and accounts; omitted accounts use the channel default.

Moving an announcement to another channel (`openclaw automations edit <id> --announce --channel slack --to channel:<id>`) clears the old account. Use `--account` to pick one. Same-channel edits keep the account. For a stale account, set it explicitly or use `--clear-account`.

On hosts with multiple configured channels, isolated announce jobs created or edited with `automations add|create|edit` must set `--channel <channel-plugin-id>` unless a provider-prefixed `--to` or a preserved session route selects the channel. `--best-effort-deliver` does not choose a channel; with it, a delivery failure does not fail the job.

Implicit announce delivery validates stale targets against configured channel allowlists. DM pairing-store approvals are not fallback recipients; set `delivery.to` or add the channel `allowFrom` entry for a job that should proactively send to a DM.

When an agent creates an isolated reminder from an active chat, OpenClaw stores that chat as the fallback announce route. Explicit targets take precedence, and a [default destination](#default-destinations) that applies replaces the stored route.

Channel announcements retry transient failures only when no payload may have reached the recipient. Partial or ambiguous sends are not replayed. If background recovery later confirms the result for the same run, the latest delivery status updates and the stale error clears; activity history keeps the original snapshot.

### Automations editor

- **Runs in → Its own session** starts with fresh history; choose a chat under **Report to** to send the result there. Choosing a chat under **Runs in** continues that chat with its history. The editor saves the conversation key, so renaming the chat keeps the link.
- **Send results → To a chat** takes a **Recipient**, or **The owner’s direct messages** when offered. To redirect, use **Advanced → Results → Send to → A chat or person**. Pick a channel and **Account ID** under **Advanced** to see suggested recipients; you can still enter any target.
- Changing the agent, delivery mode, channel, account, or recipient clears the previous topic on save.

### Message tool sends

For isolated jobs, if a chat route is available the agent can use the `message` tool even with `--no-deliver`. If it sends to the configured or current target, the fallback announce is skipped unless every such send was a progress update (`final: false`). Otherwise `announce`, `webhook`, and `none` only control what happens to the final reply.

- A send does not end the turn unless it sets `final: true`, so later steps still run.
- A job can use its agent’s own Telegram bots, shared bots, and bots without an account-wide agent binding. On another agent’s bot it can post only to chats or topics bound to its agent; a wildcard peer binding (for example `peer: { kind: "group", id: "*" }`) covers chats of that kind, and a more-specific binding to another agent wins. This applies to every session target and each broadcast destination.
- For Claude CLI runs on channels that prefer the final answer, text-only announcements use the final message, not progress narration.
- Scheduled `message` actions use the Gateway that owns the run. Tool fields `gatewayUrl` and `gatewayToken` are ignored. Without a bound Gateway, the action reports `Scheduled message actions require an active bound Gateway.` Run the job on its owning Gateway.

An inferred bare channel ID, alias, or target prefix is not a destination, even
when a directory entry has the same name. This also applies to a saved `last`
route whose recipient is exactly that namespace. Set `delivery.channel`
explicitly or qualify `delivery.to`; this denial does not fall back to the first
allowlisted recipient. Other native recipients keep the existing policy fallback.

### Default destinations

Set `cron.delivery` to send every announce job that names no route of its own to one place, `cron.agents.<agentId>.delivery` for one agent's jobs, and `cron.creators.<profileId>.delivery` for the jobs one person created. For example, to send results to topic 1 of a Telegram forum:

```json5
{
  cron: {
    delivery: { channel: "telegram", to: "-100123456789", threadId: 1 },
    failureAlert: { channel: "telegram", to: "-100123456789:topic:1" },
  },
}
```

The job owner is its `agentId`, else the agent in its session key, else the default agent. The creator is the Gateway profile recorded at creation: the operator who created it, or the human who asked an agent to. Jobs with no recorded human creator get no creator default. Primary results resolve in this order:

| Job delivery                                                                                    | Destination                                                                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Names a route: `channel` other than `last`, `to`, `threadId`, `accountId`, or `target: "owner"` | The job's own route (defaults ignored)                                               |
| `announce` (or omitted) with no route, creator has `cron.creators.<profileId>.delivery`         | The creator default                                                                  |
| `announce` (or omitted) with no route, owner agent has `cron.agents.<agentId>.delivery`         | The agent default                                                                    |
| `announce` (or omitted) with no route, only `cron.delivery` set                                 | The Gateway default                                                                  |
| `announce` (or omitted) with no route, no default configured                                    | Unchanged: creating conversation, remembered route, or the single configured channel |
| `none` or `webhook`                                                                             | Unchanged: defaults never add a chat destination                                     |

- The most specific default wins whole; fields are not merged.
- A default replaces the creating-conversation route in every session target, including `current` and `main`. To keep a job in a chat, set its `channel` and `to`.
- `none` stays silent and gets no `message`-tool destination from a default.
- Defaults resolve at run time. Changing a default moves future results of every job that relies on it; jobs with a stored explicit route keep it.
- A default's `channel` must name an installed channel plugin. `openclaw doctor` lists defaults whose plugin is not active. `cron.agents` keys that differ only by case are rejected.

Failure alerts have the same layers. `cron.creators.<profileId>.failureAlert` and `cron.agents.<agentId>.failureAlert` set the route fields (`mode`, `channel`, `to`, `threadId`, `accountId`); the creator route wins, and either replaces the `cron.failureAlert` route fields whole. Threshold, cooldown, skipped-run counting, and `enabled` stay Gateway-wide in `cron.failureAlert`. For Telegram topics, use `to: "-100123456789", threadId: 1` or `to: "-100123456789:topic:1"`. With no failure route, alerts use the job's primary announce destination, including a default. A `none` job still gets failure alerts through a configured failure route.

### Owner delivery and direct messages

Set `delivery.target: "owner"` (`--delivery-target owner`) to deliver to a positively identified owner DM at delivery time. It never follows the last group conversation or guesses when owner identity is ambiguous. `delivery.directPolicy: "block"` (`--direct-policy block`) blocks direct/DM delivery for the job; the default is `allow`.

A missing owner route does not skip execution; the run records the unavailable destination without falling back to the last conversation.

```bash
openclaw automations edit <job-id> \
  --announce --channel telegram --delivery-target owner
```

These policies support agent-turn jobs in any session, including `main`, and non-main command or script jobs with chat delivery. Owner targeting cannot combine with `--to`, `--thread-id`, or `--webhook`. Setting it clears the previous recipient and thread; selecting a new explicit recipient replaces it. Use `--clear-delivery-target` or `--clear-direct-policy` to remove the policy.

Use `payload.includeReasoning: true` (`--include-reasoning`) on an agent-turn job to send returned reasoning with a meaningful result. Reasoning alone creates no notification.

### Failure notifications

Failure-alert webhook destinations must be HTTP or HTTPS URLs; invalid URLs are rejected on save. A lost response leaves the alert **Unknown**. An HTTP rejection or a failure before sending records **Not delivered** and triggers the in-app fallback notification; Unknown does not. For owner-targeted or `directPolicy: "block"` routes, that fallback stays in-session.

Clearing a failure-alert webhook URL restores the normal alert route unless another webhook URL is inherited. Jobs already saved without a webhook URL also use the normal alert and owner-repair policy.

A model run that finishes with a reply saying the task is blocked is a successful run. It follows normal delivery (`NO_REPLY` suppresses it) and does not count as a failure. Provider failures and execution timeouts do.

**Policy.** A job with a failure route is alerted from its first failure, with a 1-hour cooldown between different failures; the same unresolved failure repeats at most once a day. The route is a resolved failure destination or the primary announce target, and a job created from a conversation always has one. Other jobs stay quiet unless a per-job or global `failureAlert` object activates the policy.

**Alert content.**

- Sign-in failures can post a notice in the agent's conversation even without an alert route. It says how to log in again, points to Models to replace a rejected API key or add an account, or points to automation history when the cause is unconfirmed.
- When delivery was requested, chat alerts say whether a message from the run reached its primary channel. A progress update counts as a message.
- A permission refusal names the refusal, its reason, and the next step.
- The "times in a row" count covers consecutive failures with the same cause; `failureAlert.after` still counts every consecutive failure.
- Chat alerts show the run start time in the agent's user timezone and, with `gateway.publicOrigin` and the Control UI enabled, an `Inspect` link. Webhook text stays stable; read `runAtMs` for the instant.
- Chat alerts show normalized causes. Commands, paths, provider bodies, secrets, and stack traces stay in automation history. Failure webhooks keep the structured raw error.
- Billing failures ask the provider account owner to check billing. Service errors and runs without a usable reply point to automation history.
- If tools could not be refreshed after a plugin reload, the alert says the script did not run.
- For `model_not_found`, an unreachable model, or oversized input, the notice points to the job's model in Automations, or to the main conversation's model for system-event jobs.

**One-shot and on-exit jobs.** A timed one-shot alerts on its final failure without waiting for the threshold or cooldown. A watcher-fired `on-exit` job ends on any execution error. Operator cancellations and restart-retired runs normally send nothing. Runs reporting possible changes can trigger a "may have made changes" warning under the configured failure-alert policy. Removing a job stops its pending notice; editing does not.

**Incidents.** Repeated failures with the same cause form one incident and alert once, across cooldowns and restarts. A changed cause or destination can alert again after the cooldown. A successful run clears the incident silently. Skipped runs and unknown delivery outcomes do not count as recovery; a quiet trigger check can recover a trigger failure but not a payload failure. If the last alert was **Not delivered**, the next failure of the same incident retries the send only. Startup recovery reconciles incidents without sending historical notifications.

Failure notification routes resolve in this order:

1. Route fields in the job's `failureAlert` object.
2. `job.delivery.failureDestination`, layered over the route fields (`mode`, `channel`, `to`, `threadId`, `accountId`) of the creator's `cron.creators.<profileId>.failureAlert`, else the agent's `cron.agents.<agentId>.failureAlert`, else global `cron.failureAlert`. A `cron.failureDestination` block is not read; `openclaw doctor --fix` merges it into the global object.
3. The job's primary announce target, including a [default destination](#default-destinations). Alerts then keep the primary target's owner targeting and `directPolicy`.

| Setting                               | Effect                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `job.failureAlert: false`             | Disables execution and required-delivery failure alerts for the job                                     |
| `cron.failureAlert.enabled: false`    | Disables inherited notifications; a per-job `failureAlert` object re-enables the job                    |
| `failureAlert` object (job or global) | Activates and tunes the policy even without an existing route                                           |
| `failureAlert.after`                  | Consecutive-failure threshold                                                                           |
| `failureAlert.cooldownMs`             | Cooldown between alerts for changed failures (default 1 hour)                                           |
| `failureAlert.includeSkipped: true`   | Alerts on repeated skipped runs; skips use a separate counter and don't affect backoff                  |
| `delivery.bestEffort: true`           | Suppresses inherited/default execution-failure alerts; an explicit per-job `failureAlert` still applies |
| `delivery.failureDestination`         | Only on `sessionTarget="isolated"` jobs, unless primary delivery is `webhook`                           |

Local-provider preflight skips use the normal threshold, deduplication, and cooldown even without `includeSkipped`. Start the provider or check its endpoint in automation history; recurring jobs resume after a later preflight succeeds. For a paused job or a one-shot with no remaining run, restore the provider and use **Run Now** or reschedule. These skips do not request owner-conversation repair.

`openclaw automations edit` tunes alerts per job: `--failure-alert`/`--no-failure-alert`, `--failure-alert-after <n>`, `--failure-alert-channel`, `--failure-alert-to`, `--failure-alert-cooldown`, `--failure-alert-include-skipped`/`--failure-alert-exclude-skipped`, `--failure-alert-mode`, and `--failure-alert-account-id`. Switching `--failure-alert-channel` to another channel, or clearing it when the inherited channel differs, clears the old account; pass `--failure-alert-to` with the new destination in the same edit and `--failure-alert-account-id` to choose an account. A `cron.update` that moves `delivery.failureDestination` to another channel also clears its account unless the patch sets one; set `delivery.failureDestination.accountId` or clear it with `null`.

When you move a report to another chat in Automations, the CLI, or `cron.update`, alerts that follow the report use the new chat’s topic. Switching channels also clears the old alert account unless you choose one in the same edit. Alerts pinned to their own channel keep their account.

In the Control UI, leave threshold or cooldown blank, or choose **Default** mode, to use Gateway defaults. Cooldowns accept decimal seconds with millisecond precision, including `0` for no cooldown. Editing other fields or cloning preserves the alert policy; changing the destination clears a carried topic unless the change supplies one.

A required delivery failure is not an execution failure: the run records `status: "ok"` with `completionStatus: "failed"`, and the streak and backoff do not change. It can alert a resolved alternate failure destination without waiting for `failureAlert.after`, honors `failureAlert.cooldownMs`, and forms its own incident that only a successful completion clears. The failed primary route is never retried for the alert.

#### Owner-conversation repair

For an owned job (one created from a conversation) whose inherited alert would go to chat (`announce` mode), the first failure of a streak goes to the creating conversation as a repair request instead. The request includes the job name, definition, last start time, and last error, marked as untrusted data. `failureAlert: false` disables both. An explicit job-level destination (`channel`, `to`, or `accountId` in `job.failureAlert` or `job.delivery.failureDestination`) skips repair and alerts directly; overrides that only set `after`, `cooldownMs`, `includeSkipped`, or `mode` do not. Command jobs, `on-exit` and stream schedules, and jobs without an owner conversation always get the alert.

If an agent reports possible changes before failing, the occurrence is not retried. When the failure-alert policy sends a notification, it is a plain warning without a repair turn. Check what changed before running it again. If direct posting fails or there is no exact session, the warning remains available as a system notice without starting an agent turn. A stale conversation target still refuses delivery.

The conversation handles the request as a system turn in its own session, transcript, workspace, and tool policy, replying on its own route. For recurring jobs, a transient outage gets no reply; a fixable problem is fixed silently (through `automations update` or the job's script or instructions file); otherwise the agent tells you what is broken and what it needs. For a terminal one-shot, the agent does the remaining work, schedules a corrected job, stays silent if the work is no longer needed, or asks you. The turn acts for the job's requester and keeps owner-only tools only while that requester is still an owner; otherwise it can only read the automations that conversation can see. A job that records no requester uses the conversation owner's current access. Only the agent's note appears in chat; the internal request stays in the model transcript.

Each failure streak gets one repair request. If the next run fails too, or the repair turn cannot start or fails without replying, you get the normal alert. A recurring job that runs again before its repair turn finishes can alert while the repair is in progress. A successful run clears the incident, and the next streak gets a new repair request.

**Broken checks.** If a reader breaks during a successful run, keep its checkpoint and deliver healthy results. Include `checks: [{ id: "replies", requestRepair: "Reader failed" }]` in the same result. The same owner, routing and failure threshold apply. If the chat rejects the request, the next report can try again. After acceptance, repeated reports stay quiet. Only a scheduled `{ id: "replies", verified: true }` clears that check. Use stable IDs. A job can track up to 32 unresolved checks.

While provider network failures, request timeouts, overloads, rate limits, or server errors get their quick re-runs (30 seconds, 1 minute, then 5 minutes, or the next scheduled run if sooner), the alert and repair wait. The hold covers at most three re-runs and never applies to a job with no next run. If those re-runs also fail, the normal alert or repair follows with the full failure count; if one succeeds, nothing is sent. The job's own execution timeout, script failures, and command timeouts are not held.

#### Retired models and disabled jobs

Known retired model routes fail before another request. `openclaw doctor --fix` replaces a provider-declared retired override with its declared successor when the agent's model policy allows it, or clears the override so the job inherits the agent default. If policy disallows the successor, Doctor keeps the reference and reports the required change.

Recurring automations back off after ordinary failures. [Timed one-shots](/automation/cron-jobs/managing-jobs#run-timing-and-one-shots) end after their final attempt. Execution errors stop `on-exit` watchers immediately.

Refused operator authority or a permanent plugin-command failure disables an automation immediately without `state.autoDisabled`. Check history. For authority refusals, [recreate it from a signed-in conversation](/automation/cron-jobs/payloads#operator-continuations-and-linked-jobs).

Three consecutive schedule-computation errors, or a missing or invalid required next-run time, record `state.autoDisabled.reason` as `schedule-errors`. Doctor reports it, and the agent gets a notice. Fix the schedule, then `openclaw automations enable <jobId>` clears failure state. Older records may show `consecutive-failures`. List disabled automations: `openclaw automations list --all`.

A job linked to the conversation that created it pauses when that conversation is removed or archived, or its bound worktree no longer exists. The next occurrence runs nothing, the job is disabled, and its agent gets one notice naming the conversation and `openclaw automations enable <jobId>`. This records no `state.autoDisabled` reason. Re-enabling pauses it again while the conversation is still gone. `/new` does not pause the job, command jobs never pause, and [session maintenance](/gateway/config-agents/sessions) does not archive a conversation an enabled job depends on.

`openclaw doctor` lists linked jobs that will pause at their next run, whose creator is no longer an owner, that are linked only by conversation key, that run on a CLI backend, or whose conversation has no stored chat type. It changes nothing, even with `--fix`.

### Scheduler notices in model context

Scheduler notices posted in a conversation, such as the pause, auto-disable, and refusal notices, are display rows: the model does not replay them as its own replies. When you reply directly after one, the model receives the latest such notice once, just before your reply, as a quoted data block that names the scheduler as its source and the time it was shown. The block is context, not an instruction, and it grants no permission: the model still uses its normal tools and access to act. This applies wherever the runtime receives conversation history (embedded, Agents API, Codex, and CLI backends that resume a native session or reseed from the transcript) and survives restarts and resumed sessions. A CLI backend that starts each turn without prior history does not receive it. A notice that a repair turn already handled, an older notice, a notice followed by a background result or another plugin notice, a notice from another plugin, and a notice in another conversation are not added. Script `notify` text posted as a chat notice is also not added, so [it never becomes input to a turn](/automation/cron-jobs/payloads#script-payloads): if you reply to one, include the details the model needs. No extra message or repair turn is started.

### Output language

Automation jobs do not infer a reply language from channel, locale, or previous messages. Put the language rule in the scheduled message or template:

```bash
openclaw automations edit <jobId> \
  --message "Summarize the updates. Respond in Chinese; keep URLs, code, and product names unchanged."
```

For template files, keep the language instruction in the rendered prompt and verify placeholders such as `{{language}}` are filled before the job runs. If the output mixes languages, make the rule explicit, for example: "Use Chinese for narrative text and keep technical terms in English."
