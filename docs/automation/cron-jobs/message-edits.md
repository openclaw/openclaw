---
summary: "Authorize a scheduled agent turn to edit exact existing Telegram messages"
read_when:
  - Updating existing bot messages on a schedule
  - A scheduled Telegram edit fails its current-topic check
title: "Scheduled message edits"
---

An account-bound automation has no inbound Telegram message. Its delivery destination and task text do not authorize it to edit historical messages.

An owner can give an existing `agentTurn` job an explicit `messageEditTargets` list through the `automations` tool or the Gateway `cron.add` / `cron.update` API. This grants only edits to those messages, not sends, deletes, reactions, or pins. It does not change the job's account policy.

| Field                | Type   | Default  | Meaning                                                                      |
| -------------------- | ------ | -------- | ---------------------------------------------------------------------------- |
| `messageEditTargets` | array  | unset    | Exact messages this job may edit under current owner authority               |
| `channel`            | string | required | Provider; Telegram supports scoped scheduled edits                           |
| `accountId`          | string | required | The job's recorded creator account                                           |
| `target`             | string | required | Canonical conversation ID; for a Telegram forum, numeric `chat:topic:thread` |
| `messageId`          | string | required | Exact provider message ID                                                    |

For example, this `cron.update` request authorizes one job to edit two existing messages in separate General topics:

```json
{
  "id": "monthly-catalog",
  "patch": {
    "messageEditTargets": [
      {
        "channel": "telegram",
        "accountId": "default",
        "target": "-1001234500001:topic:1",
        "messageId": "42"
      },
      {
        "channel": "telegram",
        "accountId": "default",
        "target": "-1001234500002:topic:1",
        "messageId": "73"
      }
    ]
  }
}
```

Keep the same job and messages. Its task can prepare one text and call `message` with `action: "edit"`, the matching account, exact topic target, message ID, and prepared text for each entry. No replacement send or repin is needed.

## Requirements and revocation

- The job must have the `message` tool, a configured/enabled account, and an enabled edit action. Existing creator-provider and creator-account restrictions still apply.
- Saving a nonempty list through an agent requires host-authorized automation management. Execution also requires a current admitted owner; the list does not promote a non-owner run.
- Telegram must already have a provider-observed binding of each message to that exact account and topic. An owner declaration, a prompt, or an unverified topic hint is not proof. If observation is missing, have the owner reply to the existing message in its original topic so Telegram supplies a genuine update. Never insert cache rows to manufacture proof. The observed author must also match the current bot, not just another bot or a channel administrator's editable message. Telegram's edit permissions still apply.
- Every edit checks the job/run and plugin authority before provider requests, including queued requests and retries. Canceling a run, disabling/removing a job, or changing its scope prevents later requests. An already-submitted request may settle; it is not replayed.
- Replace the list to narrow it. `messageEditTargets: null` removes this additional grant; `[]` authorizes no scoped edits. These operations invalidate retained run authority. Trusted operator jobs retain their independent operator permissions.
- Transferring job ownership clears this grant. The new owner must authorize their own targets.

Existing jobs gain no edit scope on upgrade. This setting does not require a particular build ID, runtime version, or executor.
