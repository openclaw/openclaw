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
    - `The original authenticated authority could not be retained for this automation.`: creation, enabling, or an execution edit failed. Nothing was saved; stopped jobs stay off. Creating in **Automations** or the CLI uses your sign-in instead of an invitation’s tool and workspace limits. Use this only if intended. Enabling won’t replace invitation-bound authority. For existing jobs, open the job in **Automations** and sign in as the saved requester before retrying the save; a chat edit can lack the reusable Gateway sign-in, so retrying the same chat request repeats the refusal. If already in **Automations**, reconnect with a supported sign-in. If it persists, ask the administrator to check your access.

  </Accordion>
  <Accordion title="Automations not firing">
    First check the Gateway and the job:

    - Confirm the Gateway is running continuously.
    - Check `cron.enabled` and `OPENCLAW_SKIP_CRON` in the Gateway's launch environment. Either can disable automatic runs. Fix the setting and restart the Gateway.
    - Use `openclaw automations list --all` to find disabled automations, and check run history. A job can be disabled because it lost permission, or because its creating conversation was removed or archived. See [Disabled automations](/automation/cron-jobs/delivery#retired-models-and-disabled-jobs).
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
    | `Scheduled account "<account>" is unavailable: the job has no recorded creator channel`   | [Renew the exact tool list](/automation/cron-jobs/payloads#channel-requesters-and-account-bound-jobs) in the creator's original chat. `openclaw automations status` counts these as `reauthorizationRequired`. |
    | `The operator authority that created this automation was refused`                           | The job's saved authority no longer holds and OpenClaw turned it off. See [Authority refusal turned the job off](#authority-refusal-turned-the-job-off). |

  </Accordion>
  <Accordion title="Authority refusal turned the job off">
    OpenClaw rechecks the saved requester’s authority before every run. Refusal disables the job but preserves its history.

    - `The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: <reason>`: read the `Cause` under **Activity history** → **Show details** or run `openclaw automations runs <jobId> --limit 1`. Fix the cause and re-enable as the saved requester in **Automations** or the CLI. A signed-in administrator can resume jobs under a restored owner grant.
    - `OpenClaw's sign-in token or password changed`: the saved requester can sign in with the new one and re-enable eligible jobs. This cannot renew invitation-bound access or restore a removed device's authority.
    - **Removed OpenClaw ID device:** In the new device's Control UI (not CLI), use the authorizing OpenClaw ID and owner profile. Resume the agent-turn job in **Automations**. Pending transfer? The recipient chooses **Accept and use my account**, then enables it. If prompted `Choose Edit to review and save it on this device.`, leave settings unchanged, select **Save changes**, then enable.

    For ended one-time jobs, use **Run now** or reschedule. Verify success in history, not just enablement. Recreate from a signed-in turn if the Gateway pairing or grant cannot be restored.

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
