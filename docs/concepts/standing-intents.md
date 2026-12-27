---
summary: "Remember event-conditioned future actions without relying on long conversational context"
title: "Standing intents"
read_when:
  - You want the agent to act when a future event appears
  - You are choosing between a scheduled task and an event trigger
  - You want to inspect or cancel a standing intent
---

A standing intent is an instruction tied to an event, such as "when the release candidate is mentioned, remind me to verify rollback ownership." OpenClaw saves it and checks it before each eligible reply. It does not schedule work for a clock time.

## Choose the right intention tier

| Intention   | Use                                      | Example                                              |
| ----------- | ---------------------------------------- | ---------------------------------------------------- |
| Time-based  | [Scheduled tasks](/automation/cron-jobs) | "Remind me Friday at 9 AM"                           |
| Event-based | Standing intent                          | "When Alice mentions the launch, ask about rollback" |
| Aspiration  | Markdown with a review date              | "Improve the release checklist this quarter"         |

Put aspirations in `MEMORY.md`, a project note, or another maintained Markdown file with an explicit review date. They are neither clock jobs nor event triggers.

## Create an event-based intent

Channel owners listed in `commands.ownerAllowFrom` can create, list, and cancel
intents. Gateway and Control UI administrators, and the local CLI, can only inspect
and cancel them. Creation needs an authenticated channel and sender, so create
intents from a channel conversation.

Ask the agent to create the intent and name the event clearly:

```text
When someone mentions the launch checklist, remind me to confirm the rollback owner.
```

By default the intent applies to the current channel and sender. You can ask the agent to widen it to `anywhere` or `anyone`, or to change these defaults:

| Setting       | Tool parameter    | Default  | Allowed values             |
| ------------- | ----------------- | -------- | -------------------------- |
| Cooldown      | `cooldownSeconds` | 24 hours | Whole seconds, `0` or more |
| Maximum fires | `maxFires`        | 3        | Whole number, `1` or more  |
| Expiry        | `expiresAt`       | 90 days  | Future ISO 8601 timestamp  |

For a clock time, the agent should use the existing scheduled-task path instead of creating a standing intent.

## How matching works

An intent has one or more trigger entries. It fires when every word of at least one
entry appears in the message as a whole word. Case does not matter. Chinese,
Japanese, and Korean text matches anywhere in the message. The channel, sender,
expiry, cooldown, and remaining fires must also allow it.

Matching uses keywords only, not a model. When an intent fires, the agent sees a
hidden note with its reply:

```text
Standing intent (created 2026-07-27): Confirm the rollback owner.
```

If the log shows
`prompt hook invocation support is required; intent matching skipped`, the runtime
does not support standing intents and does not use up any fires.

## List and cancel

Ask the agent to list standing intents to see their status, scope, expiry, and fire count.

Ask the agent to cancel a specific intent to stop it. OpenClaw never cancels one because of something you said in conversation.

## Lifecycle states

| State       | Meaning                          |
| ----------- | -------------------------------- |
| `pending`   | Stored but not yet armed         |
| `armed`     | Eligible for matching            |
| `fired`     | Matched and waiting for cooldown |
| `done`      | Fire budget exhausted            |
| `cancelled` | Explicitly cancelled             |
| `expired`   | Expiry reached                   |

A fired intent is armed again after its cooldown. Intents are stored in `agents/<agentId>/agent/openclaw-agent.sqlite` and have no configuration keys.

## Related

- [Memory overview](/concepts/memory)
- [Memory architecture](/concepts/memory-architecture)
- [User model](/concepts/user-model)
- [Scheduled tasks](/automation/cron-jobs)
