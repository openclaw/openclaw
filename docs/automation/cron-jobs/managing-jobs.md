---
doc-schema-version: 1
summary: "CLI examples, job management commands, run history, and cron configuration keys"
read_when:
  - Listing, editing, running, or removing a stored job
  - Reading run history and completion status
  - Setting cron configuration keys on the Gateway
title: "Manage automations"
sidebarTitle: "Manage jobs"
---

Part of the [Automations](/automation/cron-jobs) guide.

<a id="control-ui-automations-page" />

**Automations** groups jobs under **Active**, **Paused**, **History**, and **Needs attention**. **Start now** runs immediately, **Activity history** lists runs, and **Delete** removes the job permanently. Editing requires admin access or an owner with automation access.

- **Owner left.** A job whose owner was deleted does not run. An administrator signs in with their own profile, opens the job on **Automations** and chooses **Take over**. It then runs with their access. The job keeps its ID, and a paused job stays paused. A personal model pin does not transfer. App automations and streams that run in a sandbox cannot be taken over; create them again from your own chat. You cannot assign a job to someone else. Verify with `openclaw automations run <jobId> --wait`.
- **Upgrading.** Before upgrading, run `openclaw cron list --all --json` and note the `id` of each job whose owner has left (`openclaw users list` resolves `ownerProfileId`). After upgrading, run `openclaw doctor --fix` to record the creator profile on older jobs. Doctor backs up the store first. If it cannot prove who created a job, an administrator must recover it.
- **Chat cards.** Automations created by agents or Templates in chat show a link and, for editors, an on/off switch.
- **Deleted conversations.** Review linked jobs before choosing **Delete chat**. Temporary jobs created here stop and their [recovery period](/automation/cron-jobs/schedules#job-lifetime) starts. Other jobs created here pause, even if deletion then fails. Jobs that only deliver here stay unchanged. Choose **Manage automations** to review them instead.
- **Copied chat text.** A reminder created by an agent can contain excerpts of recent chat. Deleting the conversation or running `memory forget` does not remove them. In **Automations**, edit the reminder to remove the excerpts, or delete it. Neither action erases earlier deliveries.
- **Run links.** Links in automation messages open the exact run. **Show all activity** returns to the full history.

## CLI examples

<Tabs>
  <Tab title="One-shot reminder">
    ```bash
    openclaw automations add \
      --name "Calendar check" \
      --at "20m" \
      --session main \
      --system-event "Check the calendar for upcoming events."
    ```
  </Tab>
  <Tab title="Recurring isolated job">
    ```bash
    openclaw automations create "0 7 * * *" \
      "Summarize overnight updates." \
      --name "Morning brief" \
      --tz "America/Los_Angeles" \
      --session isolated \
      --announce \
      --channel slack \
      --to "channel:C1234567890"
    ```
  </Tab>
  <Tab title="Model and thinking override">
    ```bash
    openclaw automations add \
      --name "Deep analysis" \
      --cron "0 6 * * 1" \
      --tz "America/Los_Angeles" \
      --session isolated \
      --message "Weekly deep analysis of project progress." \
      --model "opus" \
      --thinking high \
      --announce
    ```
  </Tab>
  <Tab title="Webhook output">
    ```bash
    openclaw automations create "0 18 * * 1-5" \
      "Summarize today's deploys as JSON." \
      --name "Deploy digest" \
      --webhook "https://example.invalid/openclaw/cron"
    ```
  </Tab>
  <Tab title="Command output">
    ```bash
    openclaw automations create "*/15 * * * *" \
      --name "Queue depth check" \
      --command "scripts/check-queue.sh" \
      --command-cwd "/srv/app" \
      --announce \
      --channel telegram \
      --to "-1001234567890"
    ```
  </Tab>
</Tabs>

## Managing jobs

In the Automations editor, **Prompt preview** renders the draft's Markdown. New automations start active. Under **Advanced**, turn off **Turn on after creating** to save a paused draft, or **Delete after it runs** to keep a one-time automation after it succeeds.

### Run independently of chats

For a new time-based automation, choose **Runs in → Its own session** and turn on **Run independently of chats**. Select **Don’t send**, a webhook, or an external destination with a fixed sending account.

For an existing automation, sign in as its owner, open it in **Automations**, and choose **More actions → Make standalone**. Review the prompt or script, file paths, and delivery before confirming. Save any other edits separately.

The automation uses your account and the agent’s workspace instead of the chat’s context and permissions. Archiving the chat no longer pauses it. Its schedule, history, and delivery stay the same. If it was paused, turn it on when ready. See [standalone requirements](/cli/cron#run-independently-of-a-conversation).

### Conversational management

Ask the agent to list, inspect, update, run, or remove automations. What it can change depends on your access:

| You are                                                       | You can                                                                                                                                |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| The Gateway owner or an administrator (`operator.admin`)      | Manage any automation                                                                                                                  |
| A verified channel sender listed in `commands.ownerAllowFrom` | Manage any automation                                                                                                                  |
| A user with `operator.cron` or `operator.write`               | Create personal automations in Control UI chats you can write in and channel chats you own or created, and edit your own from any chat |
| A user with `operator.write`                                  | Also run your own non-command, non-stream jobs and check their history                                                                 |
| Any other channel sender linked to a personal profile         | Whatever that profile allows                                                                                                           |

- When `tools.gatewayPolicy.automations.scope` is `"caller"`, agent turns stay limited to the caller's own jobs, even for administrators. `allowCommandJobs: false` also blocks agent changes to and runs of command jobs. See [Gateway tool policy](/gateway/config-tools/tool-policy#automation-scope-and-command-jobs).
- Create command jobs through the CLI or Gateway API, not in chat.
- With [roles](/gateway/operator-scopes), each start checks the owner's role. Agent turns need `operator.cron` or `operator.write`; commands and streams need `operator.write`. If refused, ask an administrator to restore the role.
- Only a personal automation's owner and administrators can change it. An administrator who changes what it does on **Automations** becomes its owner when allowed.
- If access is denied, ask as an owner or administrator, or use **Automations**.

### When plans change

- **Purpose.** In **Description**, the agent records why you want the automation and when you no longer need it. Private chats preview the description or, if blank, the task. Runs still use the full task. To end a job automatically, say when in its message and keep `automations` allowed if you limit its tools.
- **You change your mind.** Say so in any private chat. The agent looks up the full job and updates it or turns it off in the same reply. OpenClaw posts a note there naming the automation that changed, turned off or was deleted.
- **Shared chats.** Group chats never get this list. A private chat stops getting it for good once a second person has written in it. A side question from someone else is answered without it. By default all direct messages share one chat, so set [`session.dmScope`](/concepts/session) if several people message your bot.
- **Several people on one OpenClaw.** Each person's private chats know only their own automations. Automations with no recorded owner show up only for the shared owner, not for people who sign in by name. If you sign in by name, [connect your chat accounts](/concepts/user-model#connect-your-own-channel-account) so that OpenClaw knows they are you.
- **The goal is met.** The automation turns itself off after that run and tells you. Its last run in **Automations** says why. If the run itself messages its chat, the agent can remove it there. Ongoing work, such as a daily brief, keeps running. A quiet check does not count as finished.
- **Turn it back on.** Ask the agent, or use **Automations**.

The list is part of the chat's instructions. After sending it once, OpenClaw sends only the automations that changed. It sends the whole list again after a compaction or a model change. Chats that run on Codex, Claude CLI, Copilot, or Gemini CLI do not get the list. Chats with a restricted tool list do not get it either.

### CLI management

An automation created with the CLI for a conversation can be listed, enabled, disabled, rescheduled, run, or removed from that chat. Other chats cannot manage it, but its owner can edit it anywhere. Changing what it runs from a chat can narrow its permissions to that chat's account.

```bash
# List enabled jobs
openclaw automations list

# Include disabled jobs
openclaw automations list --all

# Get one stored job as JSON
openclaw automations get <jobId>

# Show one job, including resolved delivery route
openclaw automations show <jobId>

# Enable/disable without deleting
openclaw automations enable <jobId>
openclaw automations disable <jobId>

# Edit a job
openclaw automations edit <jobId> --message "Updated prompt" --model "opus"

# Force run a job now
openclaw automations run <jobId>

# Force run a job now and wait for its terminal status
openclaw automations run <jobId> --wait --wait-timeout 10m --poll-interval 2s

# Run only if due
openclaw automations run <jobId> --due

# View run history
openclaw automations runs <jobId> --limit 50

# View one exact run
openclaw automations runs <jobId> --run-id <runId>

# Delete a job
openclaw automations remove <jobId>

# Agent selection (multi-agent setups)
openclaw automations create "0 6 * * *" "Check ops queue" --name "Ops sweep" --session isolated --agent ops
openclaw automations edit <jobId> --clear-agent
```

- `openclaw automations create` is an alias for `add`. Pass a positional schedule (`"0 9 * * 1"`, `"every 1h"`, `"20m"`, or an ISO timestamp) and then a positional agent prompt.
- `--webhook <url>` on `add|create|edit` POSTs the finished run payload. It cannot combine with `--announce`, `--channel`, `--to`, `--thread-id`, or `--account`. The URL follows the [strict outbound policy](/automation/cron-jobs/delivery#delivery-and-output); configure `cron.webhookSsrfPolicy` for a private receiver.
- On `edit`, `--clear-channel`, `--clear-to`, `--clear-thread-id`, and `--clear-account` unset one routing field each (not alongside the matching set flag). `--no-deliver` only disables runner fallback delivery.
- `automations run <jobId>` returns once the run is queued. `--wait` polls the `runId` (default timeout `10m`, poll interval `2s`) and exits `0` only for `completionStatus: "succeeded"`.
- The agent tool's `run` action defaults to `runMode: "due"`; pass `runMode: "force"` to run now. It returns the finished run when it ends within `timeoutMs` (default 60 seconds, max 10 minutes), else its `runId` for the `runs` action. Jobs in the main or calling session return at once, since they start after the turn ends.
- `cron.run` with `mode: "if-enabled"` never overrides a disabled job. Use it for event sources.
- Clearing **Timeout (seconds)** in the Control UI restores the [default time limit](/automation/cron-jobs/how-it-works). In `cron.update`, a number sets it, `timeoutSeconds: null` clears it, and omission keeps it.

An automation created from a conversation cannot run in another conversation's workspace or worktree. If its named destination gains one, switch the destination back to the creating conversation or to **Its own session** (`openclaw automations edit <jobId> --session isolated`). To use the other workspace, create the automation there.

Before archiving, review linked jobs in the conversation's [**Details**](/web/control-ui/chat#session-details). With administrator access, [temporary jobs](/automation/cron-jobs/schedules#job-lifetime) created here stop and their recovery period starts. Other linked jobs pause. If one stays on, choose **Pause** or ask an admin. If `automationPause.status` is `skipped` or `failed`, check `openclaw automations list --all`. Restoring offers a review, never automatic restart. Main sessions cannot be archived.

### Run timing and one-shots

- One-time (`at`) answers are sent even when the run starts over three hours late. Scheduled runs still respect active hours.
- Recurring announcements normally use a three-hour late-start limit, counted from the scheduled time or retry deadline. **Run now** counts from your request. Restart catch-up can still deliver older recurring reports. Set `cron.skipMissedJobs: true` to skip recurring slots missed while offline instead.
- A manual run keeps the job's schedule and leaves a paused future one-shot paused. A successful **Run now** completes an overdue one-shot that is waiting for its owner's access.
- After a timed one-shot fails with no retries left, fix the cause and run `openclaw automations enable <jobId>` for one fresh attempt. If only delivery failed, enabling runs the job again. Enabling a completed one-shot does not rerun it; use **Run now** or set a new time.
- Re-enabling an auto-disabled job or an exhausted stream resets its failure counters. API clients using a `declarationKey` can do the same with explicit `enabled: true`.

### Run history

Each run records two results:

| Field              | Values                           | Meaning                                                                       |
| ------------------ | -------------------------------- | ----------------------------------------------------------------------------- |
| `status`           | `ok`, `error`, `skipped`         | Whether the job itself ran                                                    |
| `completionStatus` | `succeeded`, `failed`, `unknown` | Whether the whole run succeeded, including delivery you requested as required |

Requested delivery is required unless the job sets `delivery.bestEffort: true`. A delivery-only failure keeps `status: "ok"` and does not trigger backoff. The Control UI shows `OK · Error` or `OK · Unknown` for these; its filter uses `status`. When delivery is unknown, check the destination before running again.

Intentional silence (`NO_REPLY`) records `deliverySuppressionReason` and sends no alert. An empty model reply is not silence and records a failed run.

Search matches summaries, task names, and errors. **Retry** on a failed history page reloads it without running the job.

A scheduled run can read its own history with the automations tool: `action: "runs"`, its own `jobId`, and optional `limit`, `offset`, or `runId`. Results include `deliveryStatus`, the channel and target, and `delivery.receipts` message IDs. The current run's own delivery is visible only to later runs.

`automations runs` returns records, not conversations. Temporary `sessionKey` lookups can fail. Removing `:run:…` can open a newer conversation.

Gateway `cron.history` (job `id` plus recorded `runId` or `runAtMs`) returns `messages`, optional `activity`, and `nextCursor`. Access and retention apply. Custom sessions share history.

The agent `automations` tool's `list` returns compact summaries (`id`, `name`, `enabled`, `effectiveAgentId`, `nextRunAt`, `nextRunAtMs`, `scheduleKind`, `lastRunAt`, `lastRunStatus`), plus `schedule` for time-based jobs. Use `automations(action: "get", jobId: "...")` for a full definition. Direct callers can pass `compact: true` to `cron.list`. `cron.add` returns a delivery preview with the resolved route or rejection reason.

<Note>
Model overrides:

- `openclaw automations add|edit --model ...` sets the job's model. An allowed model reaches the run as-is; a disallowed or unresolvable one fails the run with a validation error.
- `openclaw automations edit <job-id> --clear-model` (or `model: null` in `cron.update`) clears it; it cannot combine with `--model`.
- Configured fallbacks still apply. Without a fallback list, the run does not fall back to the agent's primary model.
- `--fallbacks ...` replaces fallbacks for the job; `--fallbacks ""` makes the run strict. `--clear-fallbacks` removes the override.

</Note>

### Automation reviews

Once a day per agent, OpenClaw can review one recurring agent-turn automation in the background and offer a better version. It picks an enabled `every` or `cron` automation that just ran successfully, has at least five runs since its last review, and has no pending offer.

The review is an extra model run on the agent's default model. It gets read-only tools, plus `exec` when the automation's tools allow it. It cannot send messages or change the automation.

It can make one of two offers:

- **Run this automation as a script?** The work is the same mechanical steps every run. The offer is a [script payload](/automation/cron-jobs/payloads#script-payloads) that calls only `exec`, and shows the average tokens a run uses today.
- **Improve this automation's instructions?** The runs show the instructions cause misses, wasted work or noise. The offer is a complete replacement.

An offer appears on the automation's page and once in the Control UI Inbox under System. **Switch to script** replaces the payload; schedule and delivery stay as they were. **Use new instructions** replaces only the message. Any change to the automation, including pausing it, drops a pending offer.

Gateway clients read the result in the job's `state.review`: `reviewedAtMs`, `configRevision`, and an optional `offer` (`{ kind: "script", script, reason, tokensPerRun? }` or `{ kind: "prompt", message, reason }`).

## Configuration

```json5
{
  cron: {
    enabled: true,
    triggers: {
      enabled: false,
    },
    webhookToken: "replace-with-dedicated-webhook-token",
    webhookSsrfPolicy: {
      allowedHostnames: ["127.0.0.1"], // optional exact exception for a trusted receiver
    },
    sessionRetention: "24h",
  },
}
```

| Key                      | Type              | Default | Description                                                                                                              |
| ------------------------ | ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------ |
| `cron.enabled`           | boolean           | `true`  | `false` disables automatic runs; manual runs still work. `OPENCLAW_SKIP_CRON=1` does the same.                           |
| `cron.triggers.enabled`  | boolean           | `true`  | `false` disables condition triggers, script payloads, stream schedules, and event-source admission                       |
| `cron.webhookToken`      | string            | unset   | Sent as `Authorization: Bearer <token>` on automation webhook POSTs. Webhook URLs must not embed credentials.            |
| `cron.webhookSsrfPolicy` | object            | strict  | Outbound policy for every automation webhook. Prefer `allowedHostnames` over `dangerouslyAllowPrivateNetwork`.           |
| `cron.sessionRetention`  | duration or false | `24h`   | Prunes isolated run sessions; `false` or `"0h"` disables                                                                 |
| `cron.skipMissedJobs`    | boolean           | `false` | Skip recurring (`cron`, `every`) slots missed while offline instead of catching up. One-shot (`at`) jobs still catch up. |
| `cron.defaultTools`      | string[]          | unset   | Tools added to a nonempty `payload.toolsAllow` the agent creates or revises                                              |

Full reference: [Automation configuration](/gateway/config-automation).

Jobs and run history live in the shared SQLite state database. Change them through the CLI or Gateway API, not by editing files.

`cron.defaultTools` example: `["read"]` turns `["execute_code"]` into `["execute_code", "read"]`. It grants no unavailable tools and does not affect existing jobs, tool-less jobs (`payload.toolsAllow: []`), or CLI and direct Gateway writes. To keep an agent's list as given, pass `toolsAllowMode: "exact"` beside `action` and `job`.

A caller who can define a host-executed automation can make the Gateway start a process with its host privileges, including access to credentials and config files the Gateway can read or write. Direct file writes bypass Gateway API restrictions such as `OPENCLAW_CONFIG_READONLY`.

To block this, start the Gateway with `OPENCLAW_DISABLE_CRON_HOST_EXECUTION=1`. It refuses command and script payloads, condition triggers, `on-exit` schedules, and Gateway-hosted `stream` sources, including stored and manually requested jobs. Agent turns and authorized sandbox-backed stream sources still run, and blocked jobs can still be disabled or removed. Only the launch environment controls this; restart the Gateway after changing it. It does not restrict agent-turn tools or isolate the filesystem.

<AccordionGroup>
  <Accordion title="Retry behavior">
    **One-shot retry**: rate limits, overload, network errors, timeouts and server errors retry after 30 seconds, 60 seconds and 5 minutes. A provider's reset time can delay a retry. Cancellation, revoked sign-in, invalid configuration and missing targets do not retry. When retries run out, the job ends and its owner is notified. For restarts, see [restart recovery](/automation/cron-jobs/how-it-works#task-reconciliation).

    A run that may have made changes before it failed is not retried. Check what changed before **Run now**.

    **Recurring retry**: consecutive execution errors back off (30s, 60s, 5m, 15m, 60m) until the next success. A successful forced run, re-enabling, or a schedule edit restores the normal schedule.

  </Accordion>
  <Accordion title="Maintenance">
    `cron.sessionRetention` (default `24h`, `false` or `"0h"` disables) removes old isolated run sessions, even when scheduled execution is disabled. A run session stays while a session it spawned is still open. Run history is kept for 7 days, up to the newest 2000 rows per job.

  </Accordion>
  <Accordion title="Legacy store migration">
    `openclaw doctor --fix` imports old `jobs.json`, `jobs-state.json`, and `jobs-quarantine.json` files into SQLite and archives `runs/*.jsonl` history.
  </Accordion>
</AccordionGroup>
