---
doc-schema-version: 1
summary: "Command ladder and fixes for jobs that do not fire or do not deliver"
read_when:
  - An automation did not fire at its scheduled time
  - A job ran but nothing arrived in chat
  - Diagnosing timezone or session rollover surprises
title: "Automation troubleshooting"
sidebarTitle: "Troubleshooting"
---

A command ladder and the common failure shapes for scheduled jobs. Part of the [Automations](/automation/cron-jobs) guide.

## Troubleshooting

### Creating an automation for another agent

An automation created in chat must use the agent you are talking to, even if you
are an administrator. To choose another agent, open **Automations**, create a new
automation, and select that agent. You can also start a chat with that agent and
ask there. Changing roles or retrying from another administrator’s chat does not
change this restriction.

### Editing an automation from chat

With automation access, you can edit any automation you own or created from any chat.
You do not need to own the chat, return to the original chat, or recreate the job.
In a channel or group, use the account linked to your OpenClaw profile.

If an explicit tool policy disables automations in that chat, use **Edit** on the
**Automations** page. If the job is not yours, ask its owner or creator.

### A report runs again after midnight

Suppose a daily report starts at 23:55 and retries at 00:05. The retry prompt
can show the next day. If the report belongs to the previous day, save its
reporting date in the job's time zone before publishing and reuse it on retry.

**Identify the report.** The job ID names the recurring job. A `runId` identifies
one execution. The prompt clock shows when that attempt runs. None provides a
stable identifier for the original scheduled occurrence across retries and
Gateway restarts. A retry deadline controls lateness. A manual run leaves the
regular schedule in place, and a skipped occurrence produces no report to resend.

**Check each destination.** Track the reporting date, job, sending account,
chat, and thread together. A Feishu direct message and a group post need
separate records. No caller-supplied key prevents duplicates across scheduler
announcements, fallback delivery, queue recovery, and explicit sends.

| What happened                            | What to check before sending again                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The scheduler announced the result       | Use the `automations` tool with `action: "runs"` and the job’s own `jobId` to check `deliveryStatus` in [run history](/automation/cron-jobs/managing-jobs#run-history). Since OpenClaw 2026.11.10, confirmed announcements can include `delivery.receipts` with the destination, sending account when recorded, and message ID. Check after the run finishes. |
| The same direct announcement resumes     | OpenClaw checks for completion by execution and route. The queue keeps up to 2,000 direct announcement completion records for up to 24 hours. A replay can skip sending without returning the original message ID. A new execution gets a new key. If the lookup fails, required delivery stops but best-effort delivery can proceed.                         |
| The job sent a Feishu message explicitly | Since `@openclaw/feishu` 2026.11.8, retries of one create or reply request reuse its UUID. A separate send gets a new UUID, even for identical text. Keep the returned message ID with your report record.                                                                                                                                                    |

If a send is still in progress, wait for confirmation. Queue acceptance alone
does not confirm delivery. If the outcome is unknown or you cannot check a
receipt, inspect the destination before retrying. A missing receipt alone
does not mean the message failed.

### Command ladder

```bash
openclaw status
openclaw gateway status
openclaw automations status
openclaw automations list
openclaw automations runs <jobId> --limit 20
openclaw automations show <jobId>
openclaw logs --follow
openclaw doctor
```

<AccordionGroup>
  <Accordion title="Reminder creation rejected">
    - Empty delivery targets are rejected before normalization. Supply a valid target, or omit the unused optional object (for example, `delivery.failureDestination`) instead of filling its fields with empty strings.
    - A one-time `schedule.kind: "at"` cannot have a `trigger`. Remove `trigger` for an ordinary reminder. If the condition is intentional, use a recurring `every` or `cron` schedule instead. Rejected requests do not create a job; correct the named field before retrying.

  </Accordion>
  <Accordion title="Automations not firing">
    - `Default cron partition selection is unresolved`: cron waits for an explicit choice. Run `openclaw doctor --fix` interactively, choose **Select the default cron partition**, then restart the Gateway. `--yes` and noninteractive runs leave the choice unresolved.
    - Check the `cron.enabled` config setting and `OPENCLAW_SKIP_CRON` in the Gateway's launch environment. Either can disable automatic runs; clear both disable settings and restart the Gateway to enable scheduling.
    - Confirm the Gateway is running continuously.
    - Deleting or rescheduling a job before its queued run starts skips the old run silently.
    - `cron: queue drain delayed` after Gateway resume means a queued run could not be activated, for example after a failed storage write. The request stays queued; fix the storage error shown with it.
    - Use `openclaw automations list --all` to find disabled jobs and `openclaw doctor` to see auto-disable reasons. Only repeated schedule errors disable a job, not failed runs. Fix the cause, then run `openclaw automations enable <jobId>`. Operator cancellations and restart interruptions show in history but do not count as failures. Enabled, unchanged time-scheduled agent-turn jobs interrupted before delivery retry once, including one-shots; other interrupted one-shots stay disabled, so check their history before continuing manually.
    - A job disabled without an auto-disable reason may have paused because its creating conversation was removed, archived, or lost its worktree. Run history names the conversation. Restore it, or accept running without it, before `openclaw automations enable <jobId>`.
    - For `cron` schedules, verify timezone (`--tz`) vs the host timezone.
    - `reason: not-due` in run output means the manual run was checked with `openclaw automations run <jobId> --due` and the job was not due yet.
    - If the job's execution agent cannot be resolved, automatic and manual attempts record a failed task and a skipped run-history entry with the reason. Select an agent with `openclaw automations edit <jobId> --agent <id>`.
    - Scheduled runs use the same account selection as chat turns of their agent. If the provider has no usable account, sign in or configure a provider key. To pin an agent-turn automation to a specific account, use `openclaw automations edit <jobId> --model <provider/model>@<profileId>`. See [Inference account continuity](/automation/cron-jobs/payloads#inference-account-continuity).
    - A run can finish `ok` after an exec call fails. Check `diagnostic:` in `openclaw automations show <jobId>` or `diagnostics` in run history; unresolved `exec`, `node_exec`, `gateway_exec`, or `sandbox_exec` failures produce a warning without command arguments. A recovered final answer replaces a stale shell warning; an unrecovered failure or typed execution denial remains an error.
    - `Automation migration is incomplete; run openclaw doctor --fix` means a converted monitor still has pending migration work. Complete Doctor's reported repair before running it.
    - If a capped job's creator account is unavailable, the run fails before model or tool execution and names the channel and account. `plugin not loaded`, `account not listed`, and `no scope` (no scoped registry to check) are different causes; check the named channel. The delivery `--account` does not change creator authority.
    - `Scheduled account "<account>" is unavailable: the job has no recorded creator channel` means the job's account-scoped tool cap has no creator origin to check, usually because the job predates origin recording or an executable edit (for example, a CLI operator edit) cleared it. `openclaw automations status` counts these as `reauthorizationRequired`, and affected jobs carry `reauthorizationRequired: true`. Ask the agent in the creator's conversation to update the automation's `tools` to the same cap, or recreate the automation from the intended account.

  </Accordion>
  <Accordion title="Job fired but no delivery">
    - `followup queue: input withheld; refusing replay` means a queued continuation lost its authority and was not replayed. Check the run history and the session's `withheld` notice before starting fresh work.
    - A session queue capacity error means the target cannot admit another turn. Let its work settle before retrying.
    - Delivery mode `none` means no runner fallback send is expected. The agent can still send directly with the `message` tool when a chat route is available.
    - Delivery target missing/invalid (`channel`/`to`) means outbound was skipped.
    - For Matrix, copied or legacy jobs with lowercased `delivery.to` room IDs can fail because Matrix room IDs are case-sensitive. Edit the job to the exact `!room:server` or `room:!room:server` value from Matrix.
    - Channel auth errors (`unauthorized`, `Forbidden`) mean delivery was blocked by credentials.
    - When the dispatcher records intentional suppression, job state, run history, and finished events include `deliverySuppressionReason` (`empty`, `silent`, `heartbeat`, or `channel_transform`). This is separate from `lastDeliveryError` / `deliveryError`; required delivery failures also log an error when they happen.
    - For text-only isolated announcements, only a completed final that trims to uppercase `NO_REPLY` suppresses the text and fallback queued summary. Lowercase, wrapped forms, and trailing tokens remain visible. See [Silent token suppression](/cli/cron#silent-token-suppression) for the leading-line form and media behavior.
    - If the agent should message the user itself, check that the job has a usable route (`channel: "last"` with a previous chat, or an explicit channel/target).
    - With `delivery.target: "owner"`, no resolved owner DM means delivery is unavailable; it does not skip execution or fall back to the last group conversation. `delivery.directPolicy: "block"` intentionally suppresses DM delivery. Inspect and edit the job's delivery settings.

  </Accordion>
  <Accordion title="Automations or heartbeat appear to prevent /new-style rollover">
    - Daily and idle reset freshness is not based on `updatedAt`; see [Session management](/concepts/session#session-lifecycle).
    - Automation wakeups, heartbeat runs, exec notifications, and gateway bookkeeping may update the session row for routing/status, but they do not extend `sessionStartedAt` or `lastInteractionAt`.

  </Accordion>
  <Accordion title="Timezone gotchas">
    - Cron expressions without `--tz` use the gateway host timezone.
    - `at` schedules without timezone are treated as UTC.
    - Job `activeHours` has its own timezone (`user`, `local`, or an IANA zone), independent of the cron expression's `--tz`.

  </Accordion>
</AccordionGroup>
