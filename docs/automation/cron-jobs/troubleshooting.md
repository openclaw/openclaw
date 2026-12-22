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

An automation created in chat always uses the agent you are talking to, even if
you are an administrator. To choose another agent, open **Automations**, create a
new automation, and select that agent, or start a chat with that agent and ask
there.

### Editing an automation from chat

With automation access, you can edit any automation you own or created from any chat.
In a channel or group, use the account linked to your OpenClaw profile.

If a tool policy disables automations in that chat, use **Edit** on the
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
    - Empty delivery targets are rejected. Supply a valid target, or omit the optional object (for example, `delivery.failureDestination`) instead of filling its fields with empty strings.
    - A one-time `schedule.kind: "at"` cannot have a `trigger`. Remove `trigger` for an ordinary reminder, or use a recurring `every` or `cron` schedule for a condition.

  </Accordion>
  <Accordion title="Automations not firing">
    First check the Gateway and the job:

    - Confirm the Gateway is running continuously.
    - Check `cron.enabled` and `OPENCLAW_SKIP_CRON` in the Gateway's launch environment. Either can disable automatic runs. Fix the setting and restart the Gateway.
    - Use `openclaw automations list --all` to find disabled automations, and check run history. A job can be disabled because it lost permission, or because its creating conversation or worktree is gone. See [Disabled automations](/automation/cron-jobs/delivery#retired-models-and-disabled-jobs).
    - For `cron` schedules, check the timezone (`--tz`) against the host timezone.
    - Restart interruptions show in history but do not count as failures. Some jobs [retry once](/automation/cron-jobs/how-it-works#task-reconciliation); check history before continuing the others manually.
    - A run can finish `ok` after an exec call fails. Check `diagnostic:` in `openclaw automations show <jobId>` or `diagnostics` in run history.
    - If the provider has no usable account, sign in or configure a provider key. To pin an account, see [Inference account continuity](/automation/cron-jobs/payloads#inference-account-continuity).

    Then look up the message:

    | Message                                                                                   | What to do                                                                                                                                                                                              |
    | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `Default cron partition selection is unresolved`                                          | Run `openclaw doctor --fix` interactively, choose **Select the default cron partition**, then restart the Gateway. `--yes` and noninteractive runs leave the choice unresolved.                         |
    | `cron: queue drain delayed`                                                               | A queued run could not start. It stays queued. Fix the storage error shown with it.                                                                                                                     |
    | `reason: not-due`                                                                         | You ran the job with `--due` before it was due. Omit `--due` to run it now.                                                                                                                             |
    | Skipped run because the agent cannot be resolved                                          | Run `openclaw automations edit <jobId> --agent <id>`.                                                                                                                                                   |
    | `Automation migration is incomplete; run openclaw doctor --fix`                           | Complete Doctor's reported repair before running the job.                                                                                                                                               |
    | `plugin not loaded`, `account not listed`, or `no scope`                                  | The job creator's channel account is unavailable. Check the channel and account named in the error. The delivery `--account` does not change this.                                                      |
    | `Scheduled account "<account>" is unavailable: the job has no recorded creator channel`   | Ask the agent in the creator's conversation to update the automation's `tools` to the same list, or recreate it from the intended account. `openclaw automations status` counts these as `reauthorizationRequired`. |

  </Accordion>
  <Accordion title="Job fired but no delivery">
    - Delivery mode `none` sends nothing automatically. The agent can still send with the `message` tool when a chat route is available.
    - A missing or invalid `channel` or `to` means nothing was sent. If the agent should message you itself, set an explicit target, or use `channel: "last"` with a previous chat.
    - For Matrix, room IDs are case-sensitive. Edit the job to the exact `!room:server` or `room:!room:server` value from Matrix.
    - Channel auth errors (`unauthorized`, `Forbidden`) mean the channel rejected the credentials.
    - `deliverySuppressionReason` (`empty`, `silent`, `heartbeat`, or `channel_transform`) means the job stayed quiet on purpose. Failures appear in `lastDeliveryError` / `deliveryError`.
    - For text-only isolated announcements, only a reply of exactly uppercase `NO_REPLY` is silent. See [Silent token suppression](/cli/cron#silent-token-suppression) for the leading-line form and media behavior.
    - With `delivery.target: "owner"`, delivery is unavailable when no owner DM is found. `delivery.directPolicy: "block"` suppresses DM delivery.
    - `followup queue: input withheld; refusing replay` means a queued follow-up lost its permission and was not run. Check the run history and the session's `withheld` notice before starting fresh work.
    - A session queue capacity error means the target has too much waiting work. Let it finish before retrying.

  </Accordion>
  <Accordion title="Automations or heartbeat appear to prevent /new-style rollover">
    Automation runs, heartbeats, and exec notifications do not delay daily or idle resets. See [Session management](/concepts/session#session-lifecycle).

  </Accordion>
  <Accordion title="Timezone gotchas">
    - Cron expressions without `--tz` use the gateway host timezone.
    - `at` schedules without timezone are treated as UTC.
    - Job `activeHours` has its own timezone (`user`, `local`, or an IANA zone), independent of the cron expression's `--tz`.

  </Accordion>
</AccordionGroup>
