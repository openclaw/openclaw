---
doc-schema-version: 1
summary: "Move old heartbeat monitors to ordinary automation jobs"
read_when:
  - Upgrading an installation with heartbeat configuration or HEARTBEAT.md
  - Finding the automation that replaced an agent's heartbeat monitor
  - Updating an integration that uses legacy heartbeat commands or events
title: "Heartbeat migration"
sidebarTitle: "Heartbeat migration"
---

Periodic check-ins are ordinary [automation jobs](/automation/cron-jobs). If you used heartbeats before, Doctor converts each one into a job that you can edit, disable, or delete.

<a id="quick-start-beginner" />
<a id="config" />
<a id="scope-and-precedence" />

## Upgrade an existing monitor

<Warning>
This upgrade changes the database, so an older Gateway cannot use it afterward. Keep a verified backup. To roll back, restore the backup into a separate state directory. See [Database schemas](/reference/database-schemas).
</Warning>

```bash
openclaw doctor --fix
openclaw automations list --all
```

Doctor converts `heartbeat` settings, `HEARTBEAT.md`, and heartbeat tasks written by releases from July 2026 or later. It keeps each job's schedule, history, and disabled state, then removes the old settings. Restarts and later Doctor runs do not undo your edits or bring back a job you deleted.

Check these after the upgrade:

- **Delivery**: an update can be sent more than once, and a job without a delivery target still runs. Review the delivery settings if you relied on the old behavior.
- **Model**: if a heartbeat used a model outside the agent's `modelPolicy.allow`, Doctor removes the override and names the job. Pick an allowed model, or add the one you want to the allowlist.
- **`HEARTBEAT.md`**: OpenClaw does not read this file. Doctor saves a copy under `backups/heartbeat-migration/` in the state directory. If the job already has different notes, Doctor keeps both and tells you. Copy what you want into the job.
- **Blocked conversion**: Doctor names the setting or `tasks:` block it could not convert, and `openclaw doctor --lint` reports `heartbeat-file-migration-blocked`. Fix it and rerun Doctor. Do not delete it by hand.

<a id="defaults" />
<a id="what-the-heartbeat-prompt-is-for" />
<a id="per-agent-heartbeats" />
<a id="active-hours-example" />
<a id="247-setup" />
<a id="multi-account-example" />
<a id="field-notes" />
<a id="delivery-behavior" />
<a id="visibility-controls" />
<a id="what-each-flag-does" />
<a id="per-channel-vs-per-account-examples" />
<a id="common-patterns" />

## First setup

A new install has one **Proactive check** job, turned off. To turn it on:

```bash
openclaw automations list --all
openclaw automations enable <job-id>
```

It runs every 30 minutes by default in the agent's main conversation, waits until the agent is idle, and sends results to the owner's DM. Other agents need their own jobs. It skips a run when its notes are empty.

The job uses this prompt until you change its message:

```text
Review your automation scratch checklist and relevant session context. Do not infer or repeat old tasks from prior conversations. Take useful action only when needed. Use NO_REPLY when there is nothing to tell the user.
```

## Configure scheduled checks

```bash
openclaw automations show <job-id>
openclaw automations edit <job-id> --message "Check for newly blocked work. Report only changes that need attention; otherwise reply NO_REPLY."
openclaw automations disable <job-id>
openclaw automations remove <job-id>
```

These job settings are useful for periodic checks:

| Setting                      | Effect                                                        |
| ---------------------------- | ------------------------------------------------------------- |
| `activeHours`                | Runs only in a time window, in the time zone you set.         |
| `idleOnly`                   | Waits until the agent has no other work.                      |
| `delivery.target: "owner"`   | Sends to the owner's DM, never to a group.                    |
| `delivery.directPolicy`      | Allows or blocks DM delivery.                                 |
| `payload.includeReasoning`   | Includes the model's reasoning in the message when available. |
| `payload.skipIfScratchEmpty` | Skips the run when the scratch exists but is empty.           |

To choose which conversation a job runs in, see [Execution styles](/automation/cron-jobs/payloads#execution-styles).

<a id="monitor-scratch-optional" />
<a id="schedule-recurring-checks-with-automations" />
<a id="can-the-agent-update-its-scratch" />

## Monitor scratch

Scratch is a short private note attached to a job. The model reads it on every run.

```bash
openclaw automations scratch <job-id>
openclaw automations scratch <job-id> --set "Last check found no blocked work."
openclaw automations scratch <job-id> --unset
```

- `--set` and `--file` replace all of the text. Add `--expected-revision <n>` to refuse the write if the scratch changed.
- The agent can also replace the scratch of its own job. Put standing instructions in the prompt (`--message`) so they are not overwritten.
- Do not put secrets in scratch. The model sees them.
- Scratch does not schedule work. Create a separate job for each recurring task.

<a id="response-contract" />
<a id="cost-awareness" />
<a id="context-overflow-after-heartbeat" />

## Quiet results and run history

A check that returns `NO_REPLY` sends nothing. The agent can record a result without a message through the `record_result` action. See [Job scratch and quiet results](/automation/cron-jobs/payloads#job-scratch-and-quiet-results).

<a id="manual-wake-on-demand" />
<a id="immediate-session-events" />

## Immediate follow-ups

The agent follows up on finished background commands, blocked tasks, and restarts even when you have no periodic job. To wake it yourself:

```bash
openclaw system event --text "Check for urgent follow-ups" --mode now
```

For integrations that use the old controls:

- `set-heartbeats` turns the migrated and default jobs on or off, not other automations.
- `last-heartbeat` still returns the last event.
- A `next-heartbeat` request without a target joins the session's next scheduled job. It fails if the session has none.

## Related

- [Automation](/automation) — choose scheduled jobs or event-driven work
- [Automations](/automation/cron-jobs) — job configuration, delivery, and history
- [Automations CLI](/cli/cron) — inspect and edit jobs and scratch
- [System CLI](/cli/system) — manual events and compatibility controls
- [Database schemas](/reference/database-schemas) — upgrade and rollback safety
