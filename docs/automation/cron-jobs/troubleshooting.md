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
openclaw doctor --lint --all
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
  <Accordion title="Job skips itself with “scratch is explicitly empty”">
    - A run with `status: "ok"` and the summary `Automation scratch is explicitly empty` means the job started, evaluated `payload.skipIfScratchEmpty`, and skipped without a model call. This is by design: blank text, comments, headings, fence markers, and empty checklist stubs all count as an empty checklist, and a quiet skip raises no alert because nothing failed.
    - Check what the job actually evaluates: `openclaw automations scratch <jobId> --json`. The common trap is a scratch that looks like a to-do list but contains only Markdown headings, such as `# TODO: check X`. When the scheduler takes the empty-scratch path, it does not send that stored content to the model.
    - For future runs of a recurring job, store task text: `openclaw automations scratch <jobId> --set "Check X and report"`. Removing the scratch with `--unset` also stops the suppression because a missing scratch does not skip runs. A one-time `at` job that already consumed its run must be rescheduled and enabled, or recreated if it was deleted; changing its scratch does not schedule another run.
    - These count as empty scratch: `# TODO: check X`, `## Checks` with no content, and `- [ ]`. `- [ ] check X` is non-empty because it contains task text. For a recurring heartbeat with no pending session event, empty scratch causes the quiet skip; pending work or missing scratch lets the run proceed.
    - To stop a quiet heartbeat completely, disable the job (`openclaw automations disable <jobId>`) instead of relying on the empty scratch; see [Silent token suppression](/cli/cron#silent-token-suppression) for how `NO_REPLY` stays quiet when a run does execute.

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
