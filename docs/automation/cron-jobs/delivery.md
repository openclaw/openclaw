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

To set up your first reminder, follow the [Automations quick start](/automation/cron-jobs#quick-start). For a reply you requested directly in chat, see [Find a missing reply](/concepts/messages#find-a-missing-reply).

## Delivery and output

| Mode       | What happens                                                       |
| ---------- | ------------------------------------------------------------------ |
| `announce` | Send the result, then record confirmed delivery in the destination |
| `webhook`  | POST finished event payload to a URL                               |
| `none`     | Skip automatic delivery                                            |

Main-chat reminders can still reply to the last chat saved for that session even with `none` or `webhook`. For quiet runs, use an isolated agent turn with `none`.

### Webhook results

- A successful run with an empty summary skips the POST and records `deliverySuppressionReason: "empty"`. Execution errors send the error event. Without an event, a [failure alert](#failure-notifications) can still use the same URL.
- HTTP 2xx records **Delivered**. A rejection records **Not delivered**. Lost or timed-out responses record **Unknown** and are not retried.
- If a Gateway restart interrupts a script before delivery, OpenClaw tries once to send a `finished` / `error` event. The script is not rerun. Operator cancellation sends no event.

### Chat results

When `gateway.publicOrigin` is configured and the Control UI is enabled, chat notifications include an **Inspect** link to the run or its session.

With `cron.labelResults: true` (default off), an announced result with text opens with a `[job name]` line (the job id when it has no name).

With `announce`, the receiving chat saves the result as an assistant message for later replies.

- Delivery to a different chat or topic writes the result **only in the destination**.
- With no external route, such as a WebChat-created job, the creating conversation receives the result.
- With `session:<key>` and delivery `none`, the final reply still appears in the conversation where the job ran.
- If the destination chat belongs to a different agent, the result is sent but not added to either agent’s conversation.
- A result with no text, such as a channel-native card, is sent without a conversation entry and records a warning. Without an external route, it is **Not delivered**.

To move future results, edit the job's delivery channel and recipient. Changing the public `sessionKey` does not redirect delivery; to bind an older job to its conversation, see [binding older jobs](/cli/cron#binding-older-jobs-to-their-conversation). `/new` and session resets do not change the destination.

If the creating conversation was deleted, the run records **Not delivered** and a configured failure-alert destination is notified. Recreate the job or set an explicit destination.

Do not set `delivery.channel: "webchat"`. Leave the external route unset to deliver to the creating WebChat conversation.

<Warning>
  Outbound automation webhooks refuse loopback, private, link-local, and other
  special-use targets by default. This covers primary, completion, and failure
  webhooks.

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
services.
</Warning>

### Targets and accounts

Use `--announce --channel telegram --to "-1001234567890"` for channel delivery.

| Channel                    | Target format                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Telegram forum topics      | `-1001234567890:topic:123` or `-1001234567890:123`. RPC and config callers may set `delivery.threadId` (string or number) instead. |
| Slack, Discord, Mattermost | `channel:<id>` or `user:<id>`                                                                                                      |
| Matrix                     | The exact, case-sensitive room ID, or `room:!room:server`                                                                          |

- When `delivery.channel` is `"last"` or omitted, a provider prefix such as `telegram:123` selects the channel. With an explicit channel, the prefix must name the same provider: `channel: "whatsapp"` with `to: "telegram:123"` is rejected.
- A bare channel ID, alias, or target prefix such as `channel:` is not a destination. Set `delivery.channel` explicitly or qualify `delivery.to`.
- With multiple configured channels, isolated announce jobs must set `--channel` unless a provider-prefixed `--to` or a saved session route selects one.
- Without `delivery.accountId`, OpenClaw uses the remembered session account, then the agent's channel binding, then the channel's default account.
- Remembered threads require matching channels and accounts; omitted accounts use the channel default.
- Moving an announcement to another channel (`openclaw automations edit <id> --announce --channel slack --to channel:<id>`) clears the old account. Use `--account` to pick one, or `--clear-account` to remove a stale one.
- An implicit recipient must be in the channel allowlist. A DM pairing approval is not enough: set `delivery.to`, or add the channel `allowFrom` entry.
- With `--best-effort-deliver`, a delivery failure does not fail the job.

When an agent creates an isolated reminder from a chat, results go to that chat unless you set a target or a [default destination](#default-destinations) applies.

Channel announcements retry temporary failures only when nothing may have reached the recipient. Partial or ambiguous sends are not repeated.

### Automations editor

- **Runs in → Its own session** starts with fresh history; choose a chat under **Report to** to send the result there. Choosing a chat under **Runs in** continues that chat with its history.
- **Send results → To a chat** takes a **Recipient**, or **The owner’s direct messages** when offered. To redirect, use **Advanced → Results → Send to → A chat or person**. Pick a channel and **Account ID** under **Advanced** for suggested recipients, or enter any target.
- Changing the agent, delivery mode, channel, account, or recipient clears the previous topic on save.

### Message tool sends

If a chat route is available, an isolated job's agent can use the `message` tool even with `--no-deliver`. If it sends to the job's target, the automatic announcement is skipped, unless every such send was a progress update (`final: false`).

- A send does not end the turn unless it sets `final: true`, so later steps still run.
- A job can use its agent’s own Telegram bots, shared bots, and bots without an account-wide agent binding. On another agent’s bot it can post only to chats or topics bound to its agent. A wildcard peer binding (for example `peer: { kind: "group", id: "*" }`) covers chats of that kind, and a more-specific binding to another agent wins.
- The tool fields `gatewayUrl` and `gatewayToken` are ignored. If the action reports `Scheduled message actions require an active bound Gateway.`, run the job on its owning Gateway.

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

The job owner is its `agentId`, else the agent in its session key, else the default agent. The creator is the Gateway profile recorded at creation: the operator who created it, or the human who asked an agent to. Primary results resolve in this order:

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
- `none` stays silent and gets no destination from a default.
- Changing a default moves future results of every job that relies on it.
- A default's `channel` must name an installed channel plugin. `openclaw doctor` lists defaults whose plugin is not active. `cron.agents` keys that differ only by case are rejected.

Failure alerts follow the same order: `cron.creators.<profileId>.failureAlert` overrides `cron.agents.<agentId>.failureAlert`, which overrides `cron.failureAlert`. Each route replaces `mode`, `channel`, `to`, `threadId` and `accountId` together. Threshold, cooldown, skipped-run counting and `enabled` stay Gateway-wide. Without a failure route, alerts follow the report, including its default. A `none` job can still use a configured failure route.

### Owner delivery and direct messages

Set `delivery.target: "owner"` (`--delivery-target owner`) to send results to the owner’s DM. If no owner is found, the job runs but records the unavailable destination without redirecting. `delivery.directPolicy: "block"` (`--direct-policy block`) blocks DMs, including saved `delivery.failureDestination` chats. The default is `allow`.

```bash
openclaw automations edit <job-id> \
  --announce --channel telegram --delivery-target owner
```

These policies support agent-turn jobs in any session, and non-main command or script jobs with chat delivery. Owner targeting cannot combine with `--to`, `--thread-id`, or `--webhook`. Use `--clear-delivery-target` or `--clear-direct-policy` to remove the policy.

Use `payload.includeReasoning: true` (`--include-reasoning`) on an agent-turn job to send returned reasoning with a meaningful result. Reasoning alone creates no notification.

### Failure notifications

Jobs with a failure destination or primary announce target alert on the first failure. Others need a per-job or global `failureAlert`.

- The same unresolved failure repeats at most once daily. A different failure can alert after the cooldown (default 1 hour). A stream without an owner alerts right away. Success clears the failure silently.
- A reply reporting a blocked task counts as success and follows normal delivery without a failure alert. Provider failures and timeouts trigger alerts.
- When delivery is requested, chat alerts say whether any message reached the primary channel. Progress updates count.
- Chat alerts give the cause and next step. Commands, paths, provider bodies, secrets, and stack traces stay in automation history. Failure webhooks include the start time (`runAtMs`) and raw error, with adapted advice for a stream without an owner.
- The "times in a row" count covers failures with the same cause. `failureAlert.after` counts every consecutive failure.
- Sign-in failures can post a notice in the agent's conversation even without an alert route.
- A timed one-shot alerts on its final failure regardless of threshold or cooldown. An `on-exit` job ends on any execution error.
- Failure webhooks require HTTP or HTTPS. A lost response records **Unknown** without an in-app notice. A rejection normally records **Not delivered** and triggers an in-app notice.
- If a webhook rejects a notice about a missing creator channel, the HTTP error remains visible. Status tracks the creator's notice. **Unknown** means pending or unconfirmed, **Delivered** posted, **Not delivered** not posted.

Failure notification routes resolve in this order:

1. Route fields in the job's `failureAlert` object.
2. `job.delivery.failureDestination`, layered over the route fields (`mode`, `channel`, `to`, `threadId`, `accountId`) of the creator's `cron.creators.<profileId>.failureAlert`, else the agent's `cron.agents.<agentId>.failureAlert`, else global `cron.failureAlert`. A `cron.failureDestination` block is not read; `openclaw doctor --fix` merges it into the global object.
3. The job's primary announce target, including a [default destination](#default-destinations). Alerts then keep the primary target's owner targeting and `directPolicy`.

| Setting                               | Effect                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `job.failureAlert: false`             | Disables start, execution and required-delivery failure alerts. Renewal reminders still arrive.         |
| `cron.failureAlert.enabled: false`    | Disables inherited alerts, not renewal reminders. A job’s `failureAlert` object re-enables alerts.      |
| `failureAlert` object (job or global) | Activates and tunes the policy even without an existing route                                           |
| `failureAlert.after`                  | Consecutive-failure threshold                                                                           |
| `failureAlert.cooldownMs`             | Cooldown between alerts for changed failures (default 1 hour)                                           |
| `failureAlert.includeSkipped: true`   | Alerts on repeated skipped runs; skips use a separate counter and don't affect backoff                  |
| `delivery.bestEffort: true`           | Suppresses inherited/default execution-failure alerts; an explicit per-job `failureAlert` still applies |
| `delivery.failureDestination`         | Only on `sessionTarget="isolated"` jobs, unless primary delivery is `webhook`                           |

An unreachable local model provider can trigger skip alerts without `includeSkipped`. Start it or check its endpoint. Enabled recurring jobs resume automatically. Scheduled runs may reuse failed provider checks for five minutes. **Run Now** retries immediately. Reschedule and re-enable skipped one-shots: `openclaw automations edit <jobId> --at 10m --enable`.

Failed required delivery records `status: "ok"` and `completionStatus: "failed"` without changing retry backoff. Only a separate destination can receive the immediate alert, subject to `failureAlert.cooldownMs`.

`openclaw automations edit` tunes alerts per job:

| Flag                                                                 | Effect                             |
| -------------------------------------------------------------------- | ---------------------------------- |
| `--failure-alert`, `--no-failure-alert`                              | Turn alerts on or off              |
| `--failure-alert-after <n>`                                          | Consecutive-failure threshold      |
| `--failure-alert-cooldown`                                           | Cooldown between alerts            |
| `--failure-alert-mode`                                               | `announce` or `webhook`            |
| `--failure-alert-channel`, `--failure-alert-to`                      | Destination; change both together  |
| `--failure-alert-account-id`                                         | Channel account                    |
| `--failure-alert-include-skipped`, `--failure-alert-exclude-skipped` | Count skipped runs, or ignore them |

Changing the failure channel clears its account unless you set `delivery.failureDestination.accountId`. Switching to chat saves the report chat if a webhook would otherwise take over, even with `to: null`. Use `threadId: null` to drop an embedded topic.

Changing defaults won’t move a saved alert. For new automatic selections, repeating `cron.add` with the same `declarationKey` and delivery settings keeps the chat across restarts and prompt changes. Different delivery settings replace it. Manual pins and older selections still follow the next declaration.

In the Control UI, leave threshold or cooldown blank, or choose **Default**, for Gateway defaults. `0` disables cooldown.

#### Owner-conversation repair

The first failure sends a repair request to its creating conversation. The agent sees the job, its error, and the previous alert's status, if available. It can stay silent, repair the job, or ask for help. For a failed one-shot, it can finish the work or schedule a corrected job.

- You get the normal alert if the next run fails too, or if the repair cannot start or fails without a reply. A successful run resets this.
- `failureAlert: false` disables both the repair and the alert.
- An explicit `channel`, `to`, or `accountId` in `job.failureAlert` or `job.delivery.failureDestination` skips repair and alerts directly.
- Command jobs, `on-exit` and stream schedules, and jobs without an owner conversation always get the alert.
- The repair acts for the person who requested the job, with their current access.
- If the run may have changed state before failing, it is not retried and you get a warning; check what changed.

Provider network failures, timeouts, overloads, rate limits, and server errors retry first (30 seconds, 1 minute, 5 minutes, or sooner at the next scheduled run). Alert or repair follows only if those retries fail. The job's own execution timeout, script failures, and command timeouts alert without this wait.

**Broken checks.** A run can deliver healthy results and still ask for repair of one failing check. Return `checks: [{ id: "replies", requestRepair: "Reader failed" }]` in the result. Repeated reports stay quiet until a scheduled run returns `{ id: "replies", verified: true }`. Use stable IDs. A job can track up to 32 unresolved checks.

#### Retired models and disabled jobs

| Situation                                                   | What happens                                                                                             | What to do                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retired model                                               | The run fails                                                                                            | Run `openclaw doctor --fix`. It switches to the declared successor or clears the override. If policy disallows the successor, Doctor reports what to change.                                                                                                                                                  |
| Permission refused                                          | Recurring turns and repeating host commands stay on if recoverable; due one-shots stay waiting and retry | [Follow the refusal step](/automation/cron-jobs/payloads#operator-continuations-and-linked-jobs) or wait for [access](/automation/cron-jobs/how-it-works#who-a-job-runs-as); [reschedule](/automation/cron-jobs/managing-jobs#run-timing-and-one-shots) only ended one-shots; permanent refusals disable jobs |
| Permanent plugin-command failure                            | Schedule ends                                                                                            | Run the replacement plugin's scheduling command                                                                                                                                                                                                                                                               |
| Three schedule errors in a row, or an invalid next-run time | The job is disabled with `state.autoDisabled.reason: "schedule-errors"`, and the agent gets a notice     | Fix the schedule, then run `openclaw automations enable <jobId>`.                                                                                                                                                                                                                                             |
| The linked conversation is removed or archived              | The job is disabled at its next run, and the agent gets one notice                                       | Restore the conversation, then enable the job. Command jobs and `/new` are not affected.                                                                                                                                                                                                                      |

Recurring automations otherwise back off after failures. [Timed one-shots](/automation/cron-jobs/managing-jobs#run-timing-and-one-shots) end after their final attempt.

List disabled automations with `openclaw automations list --all`. `openclaw doctor` lists linked jobs that will pause at their next run, and changes nothing even with `--fix`.

### Scheduler notices in model context

If you reply directly after a scheduler notice, such as a pause or refusal, the model sees that latest notice as context. It grants no permission. Older notices and script `notify` text are not added, so include the details the model needs. A CLI backend that starts each turn without history does not receive the notice.

### Output language

Automation jobs do not infer a reply language from channel, locale, or previous messages. Put the language rule in the scheduled message or template:

```bash
openclaw automations edit <jobId> \
  --message "Summarize the updates. Respond in Chinese; keep URLs, code, and product names unchanged."
```

For template files, keep the language instruction in the rendered prompt and check that placeholders such as `{{language}}` are filled. If the output mixes languages, make the rule explicit, for example: "Use Chinese for narrative text and keep technical terms in English."
