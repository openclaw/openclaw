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

Day-to-day operation of stored jobs: copy-ready CLI examples, the management commands, run history semantics, and the `cron.*` configuration keys. Part of the [Automations](/automation/cron-jobs) guide.

<a id="control-ui-automations-page" />

In the Control UI, **Automations** groups jobs under **Active**, **Paused**, **History**, and **Needs attention**; **Not delivered** marks a finished run whose result failed to send. **Start now** starts an automation immediately, **Activity history** shows its runs, and **Delete** removes it permanently. Editing needs automation access as the owner, or admin access.

- **Owner left.** A deleted owner stops the job's next run or watcher launch. An administrator opens the job on **Automations**, selects an existing **Owner**, and saves. The job keeps running for its current owner until the recipient selects **Accept and use my account**; the handoff keeps the job ID and next run, and stops an in-flight run from using the former owner's access. Paused jobs transfer paused. A personal model pin does not transfer. Verify with `openclaw automations run <jobId> --wait`.
- **Upgrading.** Before upgrading, run `openclaw cron list --all --json` and note the `id` of each job whose owner has left (`openclaw users list` resolves `ownerProfileId`). After upgrading, run `openclaw doctor --fix` to record the creator profile on older jobs; Doctor backs up the store and keeps existing transfers and tool restrictions.
- **Chat cards.** When an agent or Template creates an automation in chat, a card appears once the save is confirmed. It shows **Created** until settings load, then a link and on/off switch you can use if you may edit the job. If the job is removed or you lose access, the card keeps its name with no actions.
- **Deleted conversations.** Deleting a conversation does not remove its automations; command automations keep running. Disable or remove them separately.
- **Copied chat text.** When an agent creates a reminder with `contextMessages`, it can copy recent chat excerpts into the reminder text. Deleting the conversation or running `memory forget` does not remove those excerpts. Disabling the reminder stops future runs but keeps its text. In **Automations**, edit the reminder to remove the excerpts or delete the reminder. Neither action erases earlier deliveries.
- **Run links.** Links in automation messages open the exact recorded run. **Show all activity** returns to the full history.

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

In the Automations editor, **Prompt preview** renders the draft's Markdown. New automations start active. Under **Advanced**, turn off **Turn on after creating** to save a paused draft, or **Delete after it runs** to keep a one-time automation after it succeeds. An open automation refreshes its next-run time and condition activity live without discarding unsaved edits. Model choices load in the editor; catalog errors appear there only.

### Conversational management

Any turn admitted with `operator.admin` can ask the agent to list, inspect, update, run, or remove any automation on that Gateway, regardless of creator or channel. That includes the owner on any Gateway client (Control UI, native app, CLI, or a local client of a `gateway.auth.mode: "none"` Gateway), an administrator, and a verified channel sender listed in `commands.ownerAllowFrom`. An unlisted channel sender linked to a personal profile gets that profile's access. Create command payloads through the operator CLI or Gateway API.

When `tools.gatewayPolicy.automations.scope` is `"caller"`, model turns keep ordinary caller scope even for administrators and channel owners. `allowCommandJobs: false` also blocks model changes to and runs of command jobs. See [Gateway tool policy](/gateway/config-tools/tool-policy#automation-scope-and-command-jobs).

Administrators can create recurring jobs in chat, including `timeoutSeconds: 0`. With `operator.cron` or `operator.write`, you can create personal automations in chats you own or created, and edit automations you own or created from any chat. With `operator.write` in a writable turn, you can run your own non-command, non-stream jobs and check their history. Switching chats does not redirect delivery or transfer execution authority. Remote administration does not grant local-host or provider-read authority.

Save or enable your agent-turn automation as its signed-in `operator.write` owner to capture missing authority; runs and workers retain it. Read-only access, `operator.cron`, owner assignment, pausing, and transferring cannot authorize execution, and script copies need separate authorization.

Management access is granted when the turn is admitted and applies only to that run. Channel owner membership is rechecked against the current owner list before each change; allowlists, wildcards, display names, account IDs, and session routes do not establish ownership. If access is denied or expires, retry from a fresh owner or administrator turn, or use the **Automations** page. After `sessions_yield`, a verified continuation keeps its existing scheduling rights; removal from the owner list, cancellation, session reset or archive, a new user turn, or a Gateway restart ends them. Ordinary inter-session messages and child results do not grant management access. Each admin request is logged under `cron: admin management`.

### Linked Telegram callers

A linked Telegram user with `operator.cron` (also included in `operator.write` and
`operator.admin`) can create one-time or recurring
Agent-turn automations in the conversation where they asked. The job captures
only tools available to that user's admitted turn. An explicit tool cap is
checked against that surface; scheduling never grants owner or administrator
authority.

The same person can list, inspect, update, run, and remove their jobs in later
turns in that conversation. Another participant in a shared topic cannot manage
them. Delivery stays in the originating chat/topic and bot account, or can be
disabled. Host-command jobs, script/event triggers, and unrelated destinations
still require their existing separate authority.

`tools.gatewayPolicy.automations.scope: "caller"` is a restriction, not an
enable switch. Ordinary tool allow/deny policies and the agent's restrictions
still apply; adding a person to `commands.ownerAllowFrom` is not needed.

### CLI management

For older automations missing creator account metadata, run `openclaw doctor --fix`. Doctor reconciles the account only when the stored creator identity proves it; otherwise an authenticated administrator must recover the job. Existing tool permissions and attribution stay intact.

Automations without a recorded owner can be edited through chat by an authenticated administrator or configured channel owner, including prompt, model, and tool cap. Caller-scoped turns cannot edit them.

An operator-created automation with an owner conversation can be listed, enabled, disabled, rescheduled, run, or removed from that chat. Other chats do not inherit that access, but the human owner or creator can edit it anywhere. Timing changes keep execution permissions; changing what it runs from a caller-scoped chat narrows permissions to the job's account. Only a Gateway owner, an operator, or the automation's own runs can write its scratch.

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
- `automations run <jobId>` returns after enqueueing. `--wait` polls the `runId` (default timeout `10m`, poll interval `2s`) and exits `0` only for `completionStatus: "succeeded"`.
- The agent tool's `run` action defaults to `runMode: "due"`; pass `runMode: "force"` to run now (a not-due result says so). It returns the finished run when it ends within `timeoutMs` (default 60 seconds, max 10 minutes), else its `runId` for the `runs` action. Main-session jobs and jobs in the calling session (including `session:global` and main-session aliases under global scope) return at once, since they start after the turn ends.
- Gateway event sources can call `cron.run` with `mode: "if-enabled"` so they never override a disabled job. Operator run-now uses `force`.
- Clearing **Timeout (seconds)** in the Control UI restores the [default runtime budget](/automation/cron-jobs/how-it-works). In `cron.update`, a number sets it, `timeoutSeconds: null` clears it, and omission keeps it. New jobs omit the field.

With `session.scope: "global"`, jobs targeting `session:global` or the agent's main-session alias belong to its `global` conversation; agent-qualified named targets stay separate.

An automation created from a conversation cannot run in another conversation's workspace or worktree. If its named destination gains one, switch the destination back to the creating conversation or to **Its own session** (`openclaw automations edit <jobId> --session isolated`). To use the other workspace, create the automation there.

Archiving a session (Control UI, or `sessions.patch { key, archived: true, expectedSessionId }` with the ID from `sessions.list`) disables every enabled job bound to it: its `cron:<jobId>` session, a `session:<key>` target, or a delivery/wake `sessionKey` lane. Restoring does not re-enable them; use `openclaw automations enable <jobId>`. Sessions with a bound job show a clock badge. An agent's main session, including `global`, cannot be archived. Before archiving or deleting such a session, the Control UI names the linked jobs and offers **Archive anyway** or **Delete anyway**, even with delete confirmations off; the browser console logs `[session-automation-confirm] <archive|delete> shown`, then `confirmed` or `cancelled`.

### Run timing and one-shots

- Run-now delivery measures lateness from when the request was accepted. Automatic and `--due` runs measure from the scheduled time or retry deadline, including restart recovery; a one-shot held by active hours measures from its first permitted start. Quiet hours do not count toward the three-hour late-start limit.
- A manual run preserves the job's recurring cadence or future one-shot occurrence. Running a paused future one-shot leaves it paused.
- After a timed one-shot fails with no retries left, fix the cause and run `openclaw automations enable <jobId>` for one fresh attempt. If only required delivery failed, enabling reruns the payload. Enabling a completed one-shot does not rerun it. A one-shot disabled during its run is not replayed on enable; use **Run now** or set a new time.
- Re-enabling an auto-disabled job or an exhausted stream resets its failure counters. API clients reconciling a `declarationKey` can do the same with explicit `enabled: true`; declarations that omit it keep stopped jobs stopped.
- A successful one-shot's finished event omits `nextRunAtMs`.

### Run history

Run history records execution in `status` (`ok`, `error`, or `skipped`) and whole-run outcome in `completionStatus` (`succeeded`, `failed`, or `unknown`). Requested delivery is required unless the job sets `delivery.bestEffort: true`. A delivery-only failure keeps `status: "ok"`, records `completionStatus: "failed"`, and does not count as an execution error or trigger backoff. A send without a delivery identity stays `unknown` and is not resent. The Control UI shows `OK · Error` or `OK · Unknown` for these; its filter uses execution status.

Intentional silence (`NO_REPLY`), heartbeat acknowledgments, and channel reply transforms record `deliverySuppressionReason` without claiming delivery or alerting, and one-shots delete normally. An empty model final is not silence and records a failed run. A transport hook veto, active descendants without a final reply, stale interim output, or output emptied by TTS record a delivery error. If a one-shot main-session reminder saved its reply but delivery timed out, delivery is unknown; check the destination before retrying. Retained one-shots never rerun automatically.

Search matches summaries, task names, and execution or delivery errors. **Retry** on a failed history page reloads it without running the job. After a Gateway reconnect, Automations reopens the selected job and run.

A scheduled run can call the automations tool with `action: "runs"`, its own `jobId`, and optional `limit`, `offset`, or `runId` to read its outcomes, including `deliveryStatus`, the channel and target, and `delivery.receipts` message IDs. The current run's announcement happens after it finishes, so its receipt is visible to later runs. This does not grant other jobs' history, channel history, or transcripts.

Gateway clients read a run's conversation with `cron.history`, a job `id`, and an exact `runId` or `runAtMs`; the response has `messages`, optional `activity`, and `nextCursor`. Isolated runs have their own conversation; custom sessions share history across runs. Missing, ambiguous, or inaccessible runs return a generic error.

The agent `automations` tool's `list` returns compact summaries (`id`, `name`, `enabled`, `effectiveAgentId`, `nextRunAt`, `nextRunAtMs`, `scheduleKind`, `lastRunAt`, `lastRunStatus`), plus `schedule` for time-based jobs. `effectiveAgentId` is `null` when ownership is unresolved. Use `automations(action: "get", jobId: "...")` for a full definition. Direct callers can pass `compact: true` to `cron.list`. `cron.add` returns a delivery dry-run preview with the resolved route or rejection reason.

<Note>
Model overrides:

- `openclaw automations add|edit --model ...` sets the job's model. An allowed model reaches the run as-is; a disallowed or unresolvable one fails the run with a validation error.
- `openclaw automations edit <job-id> --clear-model` (or `model: null` in `cron.update`) clears it; it cannot combine with `--model`.
- Configured fallback chains still apply, because `--model` sets the job primary, not a session `/model` override. Without a fallback list, the run does not silently retry on the agent primary.
- `--fallbacks ...` replaces fallbacks for the job; `--fallbacks ""` makes the run strict. `--clear-fallbacks` removes the override.

</Note>

### Automation reviews

Once a day per agent, OpenClaw reviews one recurring agent-turn automation in the background and may offer a better version of it. The review starts right after a successful run of an automation that:

- is enabled and runs on an `every` or `cron` schedule
- has at least five runs since its last review (or ever, if it was never reviewed)
- has no pending offer, and wasn't already reviewed in its current version

The review is a hidden fork of the run that just finished. It sees that run's transcript, the automation's definition, and a summary of its recent runs. It uses the agent's default model, not a model the automation pins. It runs under the automation's own authority: it gets read-only tools plus `exec` when the automation's tools allow it, never more than the automation could use. It can't send messages or change the automation, and nothing it does appears in a chat. Reviews, including failed ones, run at most once per agent every 24 hours, so a frequent automation can't multiply the cost.

The review ends with one of these outcomes:

- **Run this automation as a script?** The work is the same mechanical steps every run. The offer is a [script payload](/automation/cron-jobs/payloads#script-payloads) that calls only `exec`, with the average tokens a run currently uses. It's only offered when the Gateway would accept that script for this automation: the automation's tools already allow `exec`, it has no condition trigger or parent binding, it doesn't skip runs on empty scratch, `cron.triggers.enabled` isn't `false`, host execution is allowed, and its saved timeout fits the script limit.
- **Improve this automation's instructions?** The work needs a model, but its runs show the instructions cause misses, wasted work or noise. The offer is a complete replacement for the instructions.
- No offer, when the automation already runs well.

An offer appears on the automation's page with the reason, the proposed script or instructions, and an apply button, and once in the Control UI Inbox under System. **Switch to script** replaces the payload with the script; schedule and delivery stay as they were. **Use new instructions** replaces only the message. Both save through the normal update path for the version the offer was made for.

Any change to the automation's definition, including pausing it, drops a pending offer. The review itself isn't repeated until the definition changes again. Gateway clients read the result in the job's `state.review`: `reviewedAtMs`, `configRevision`, and an optional `offer` (`{ kind: "script", script, reason, tokensPerRun? }` or `{ kind: "prompt", message, reason }`).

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

Jobs, run history, and quarantined malformed jobs live in the shared SQLite state database. Change them through the CLI or Gateway API; `cron.store` is retired.

`cron.defaultTools` example: `["read"]` turns `["execute_code"]` into `["execute_code", "read"]` before creator-policy checks and approval. It grants no unavailable tools and changes no approval enforcement. Pass request-level `toolsAllowMode: "exact"` beside `action` and `job` to keep a list as given. `payload.toolsAllow: []` stays tool-less, and existing jobs change only when their tool selection is revised. CLI and direct Gateway writes keep explicit selections. Hosts building approval proposals use the [shared SDK helper](/plugins/sdk-subpaths) and replay approved shapes unchanged.

A caller who can define a host-executed automation can make the Gateway start a process with its host privileges, including access to credentials and config files the Gateway can read or write. Direct file writes bypass Gateway API restrictions such as `OPENCLAW_CONFIG_READONLY`.

To block this, start the Gateway with `OPENCLAW_DISABLE_CRON_HOST_EXECUTION=1`. It refuses command and script payloads, condition triggers, `on-exit` schedules, and Gateway-hosted `stream` sources, including stored and manually requested jobs. Agent turns and authorized sandbox-backed stream sources still run, and blocked jobs can still be disabled or removed. Only the launch environment controls this; restart the Gateway after changing it. It does not restrict agent-turn tools or isolate the filesystem.

<AccordionGroup>
  <Accordion title="Retry behavior">
    **One-shot retry**: rate limits, overload, network errors, timeouts and server errors retry after 30 seconds, 60 seconds and 5 minutes. Provider resets delay retries across restarts without holding failure notices. Pause/resume preserves retry deadlines. Watchdog stalls and caller aborts share this policy. User cancellation, revoked authentication, invalid configuration and missing targets do not retry. Permanent or exhausted failures end the job and notify its owner. Restart interruptions follow [restart recovery](/automation/cron-jobs/how-it-works#task-reconciliation).

    If an execution is still stopping after timeout or cancellation cleanup, retry scheduling waits up to one more minute. If the execution still has not stopped, the run ends as possibly having made changes so the job does not stay stuck running. A run that reports possible changes or reaches this limit is not retried; check what changed before **Run now**. Recurring jobs keep their next scheduled occurrence with error backoff. Failures before changes retain the retry policy above.

    **Recurring retry**: consecutive execution errors back off on an extended schedule (30s, 60s, 5m, 15m, 60m), resetting after the next success. A provider rate-limit reset time survives restarts and appears in the failure alert. A successful forced run, re-enabling, or a schedule edit restores the normal schedule.

  </Accordion>
  <Accordion title="Maintenance">
    `cron.sessionRetention` (default `24h`, `false` or `"0h"` disables) prunes isolated run-session entries, even when scheduled execution is disabled. Terminal run history is retained for 7 days (`lost` rows for 24 hours), capped at the newest 2000 rows per job and history class.

    A run session is kept while it has a non-archived descendant session, so `sessions_send` to its parent keeps working. Agents still preparing or being deleted are skipped.

  </Accordion>
  <Accordion title="Legacy store migration">
    `openclaw doctor --fix` imports supported `jobs-quarantine.json` sidecars into SQLite and archives the originals with a `.migrated` suffix. Retired `jobs.json`, `jobs-state.json`, and `runs/*.jsonl` inputs remain unchanged: install OpenClaw `2026.9.7`, run its Doctor, then upgrade to the latest version. See the [retention policy](/gateway/doctor/config-migrations#retention-policy). Malformed SQLite job rows remain recoverable in quarantine while valid jobs keep running.
  </Accordion>
</AccordionGroup>
