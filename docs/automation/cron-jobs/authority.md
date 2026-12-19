---
doc-schema-version: 1
summary: "What authority a saved automation keeps, what ends it, and how to get a stopped automation running again"
read_when:
  - An automation stopped with "The operator authority that created this automation was refused"
  - Enabling or editing an automation fails with "The original authenticated authority could not be retained"
  - Deciding who should repair a stopped automation
title: "Automation authority"
sidebarTitle: "Authority"
---

An automation runs with the authority of the signed-in request that created or last authorized it, not with the Gateway's own authority. OpenClaw saves that authority with the job and checks it again before every run. When the check fails, the run is refused and the automation is turned off. This page explains what ends an automation's authority and how to restore it. Part of the [Automations](/automation/cron-jobs) guide.

## What an automation keeps

When you create an automation from the Control UI, the CLI, a native app or a conversation with the agent, OpenClaw saves with the job:

- who made the request, and the device or access grant it came from;
- the operator scopes that request had;
- the agent and conversation the job belongs to, and what the job runs.

Before each run, OpenClaw checks the saved authority against the Gateway's current access, roles and devices. Gateway restarts and cancelled runs do not end it. Changing only an automation's description or display name keeps it.

## Why a run is refused

A run is refused when the saved authority no longer holds:

- the person's access ended, or their role no longer allows running automations;
- the device or sign-in the job was created from was removed or is no longer valid;
- what the job runs, its agent or its conversation changed in a way the saved authority does not cover.

The run then fails with:

```text
The operator authority that created this automation was refused (device, access grant, role or definition changed); recreate it from an authenticated turn. Cause: <reason>
```

`Cause` names the check that failed. A refused run does not start and is not retried, and OpenClaw turns the automation off. `openclaw automations list --all` shows it as disabled, and its run history shows the message.

## Restore a stopped automation

Repair the automation yourself from the Control UI **Automations** page or the CLI, signed in as the person who created it. Do not ask the agent to repair it from inside another automation run; see [Changes that cannot keep authority](#changes-that-cannot-keep-authority).

<Steps>
  <Step title="Read the cause">
    ```bash
    openclaw automations runs <jobId> --limit 1
    ```
  </Step>
  <Step title="Enable it again if the cause is fixed">
    If the cause was access, a role or a sign-in that is now restored, enable the automation again as the person who created it. The next run checks the saved authority again and runs when it holds.

    ```bash
    openclaw automations enable <jobId>
    ```

  </Step>
  <Step title="Otherwise create it again">
    If the original person, device or grant is gone, or the definition changed, create the automation again from a signed-in owner or administrator. Remove the stopped job once the new one runs.
  </Step>
</Steps>

## Changes that cannot keep authority

Some changes save new authority from the request that makes them, for example enabling an automation whose authority came from a direct sign-in, or changing what it runs. If that request has no sign-in OpenClaw can save, the change fails with:

```text
The original authenticated authority could not be retained for this automation.
```

The automation stays as it was, so a stopped automation stays off. A request has no sign-in to save when it comes from an incognito, ACP, plugin-owned or agent-harness conversation, from a turn inside an automation run, or from a turn whose sign-in was not saved. Make the change from the Control UI **Automations** page or the CLI instead.

A change to what an automation runs can also need its original requester. From anyone else it then fails with `Changing this automation's execution requires its original requester or explicit ownership reauthorization.` Create the automation again under the new owner instead.

## Declared automations

Clients that keep automations in code re-add them with a `declarationKey` instead of creating duplicates. Re-adding a declared automation saves the authority of the request that re-adds it. It does not turn a stopped automation back on unless the request sets `enabled: true`. See [Run timing and one-shots](/automation/cron-jobs/managing-jobs#run-timing-and-one-shots).

## Related

- [Manage automations](/automation/cron-jobs/managing-jobs)
- [Automation troubleshooting](/automation/cron-jobs/troubleshooting)
- [Automations CLI](/cli/cron)
- [Operator scopes](/gateway/operator-scopes)
