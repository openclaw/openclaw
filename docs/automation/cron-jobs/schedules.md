---
doc-schema-version: 1
summary: "Schedule kinds, cron expressions, stream sources, pacing, and condition triggers"
read_when:
  - Choosing between at, every, cron, on-exit, and stream schedules
  - Writing a cron expression or a timezone-aware schedule
  - Adding a condition script that gates when a job fires
title: "Automation schedules"
sidebarTitle: "Schedules"
---

When a job fires: the five schedule kinds, cron expression rules, dynamic cadence, and condition watchers. Part of the [Automations](/automation/cron-jobs) guide.

## Schedule types

| Kind      | CLI flag           | Description                                                                                              |
| --------- | ------------------ | -------------------------------------------------------------------------------------------------------- |
| `at`      | `--at`             | One-shot timestamp (ISO 8601 or relative like `20m`)                                                     |
| `every`   | `--every`          | Fixed interval (`10m`, `1h`, `1d`)                                                                       |
| `cron`    | `--cron`           | 5-field or 6-field cron expression with optional `--tz`                                                  |
| `on-exit` | `--on-exit`        | Fire once when a watched command exits (event trigger; survives turn teardown; optional `--on-exit-cwd`) |
| `stream`  | `--stream-command` | Fire from batched lines produced by a supervised long-lived command                                      |

These flags work with both `openclaw automations add` and `openclaw automations edit <job-id>`. For example, `openclaw automations edit <job-id> --on-exit "./watch.sh" --on-exit-cwd /srv/app` converts a job to an exit-triggered schedule.

Timestamps without a timezone are UTC. `--tz America/New_York` interprets an offset-less `--at` datetime, or evaluates a cron expression, in that IANA timezone. Cron expressions without `--tz` use the Gateway host timezone. `--tz` is not valid with `--every` or `--on-exit`.

For one-shot reminders in chat, the `automations` tool accepts a local date and time with an IANA zone, for example `{kind:"at", at:"2026-12-06T13:00", tz:"Pacific/Kiritimati"}`, and saves the instant in UTC. An explicit offset or `Z` keeps its meaning. If the clocks skip that time, choose another; if it occurs twice, say which occurrence.

The Control UI's **Run at** field uses your browser's timezone. A time skipped by daylight saving is invalid; a repeated fall-back time uses its first occurrence.

Recurring top-of-hour expressions (minute `0` with a wildcard hour field) are staggered by up to 5 minutes to reduce load spikes. Use `--exact` for precise timing, or `--stagger 30s` for an explicit window (cron schedules only). In the Control UI, **Exact timing** disables staggering; clearing **Stagger window** on a top-of-hour expression restores the default window.

An `on-exit` job disables itself when its payload is queued. Re-enable it to watch again, even while the previous payload is still finishing; the next exit waits for that run to settle. Disabling or changing the watch cancels its pending exit. Before each command starts, including after a Gateway restart, OpenClaw checks the saved requester's current access; if they can no longer run host commands, the watch records an error. Recreate it from an authorized account, or use an agent-turn automation in a sandboxed session. Changing the command or working directory, or converting into or out of `on-exit`, captures your current authorization.

If the Gateway cannot confirm cleanup of a watched command's process tree, it reports the failure and refuses to rearm that watch. Stop any remaining command processes, then restart the Gateway; disabling and re-enabling does not clear it.

Changing an `at` or `on-exit` job to `every` or `cron` clears its `deleteAfterRun` setting unless the same update sets it.

In the Control UI, **Hourly → Between hours** includes the last hour: 08:00–22:00 runs at 22:00. **Run now** still works outside that range unless you enable **Only run during set hours**, a separate window that can use its own time zone.

### Heartbeat task migration

Run `openclaw doctor --fix` to convert supported heartbeat configuration, system-owned monitor jobs, and structured scratch tasks into ordinary editable `agentTurn` jobs. Doctor supports July 2026 and later heartbeat shapes; see [Heartbeat migration](/gateway/heartbeat) for older versions.

Conversions keep job IDs, history, scratch revisions, disabled state, schedule anchors, pending occurrences, and tool authority. If an import is ambiguous or incomplete, Doctor keeps the source and reports what needs attention. After migration, manage the job with `openclaw automations list`, `get`, `edit`, and `remove`, or the `automations` tool; restarts and later Doctor runs do not overwrite edits or recreate deleted monitors.

### Monitoring policies

Job-level policies for periodic checks that respect quiet hours and agent-wide activity:

| Field                                    | Behavior                                                                                                               |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `activeHours: { start, end, timezone? }` | Restricts execution to a timezone-aware window. Start is inclusive; end is exclusive. Overnight windows are supported. |
| `idleOnly: true`                         | Waits for agent-wide quiet, including other cron jobs and foreground sessions, without occupying a running slot.       |
| `payload.skipIfScratchEmpty: true`       | Skips an agent turn with explicitly empty scratch. Missing scratch still runs.                                         |

`idleOnly: true` checks the whole agent, so on busy shared agents continuations may defer indefinitely. Leave it unset for normal admission.

`activeHours.start` and `end` use `HH:MM`; only `end` accepts `24:00`. Equal start and end define an empty window. `timezone` accepts `user` (default, the configured user timezone), `local` (Gateway host), or an IANA timezone, independent of the cron `--tz`. The window uses local wall-clock time across daylight saving changes.

A one-shot `at` job due outside its window stays pending until the window opens. Editing its active hours, or changing `agents.defaults.userTimezone` while it waits on a `user` window, rechecks the new window at once. Recurring `every` and `cron` schedules skip out-of-window occurrences; the job shows **Skipped** as its last result without adding history. An explicit **Run now** attempt still appears in history. Waiting webhooks on recurring `user` windows follow the next eligible scheduled turn. A manual force-run bypasses cadence but still respects active hours.

```bash
openclaw automations add \
  --name "Project monitor" \
  --every 30m \
  --session isolated \
  --message "Check the job scratch for newly blocked work. Report changes that need attention; otherwise reply NO_REPLY." \
  --active-hours-start 08:00 \
  --active-hours-end 22:00 \
  --active-hours-timezone user \
  --idle-only \
  --skip-if-scratch-empty \
  --no-deliver
```

The same flags work with `automations edit`. Supply both endpoints when adding a window; edits can change one. Use `--clear-active-hours` to remove the window, `--no-idle-only` to turn off idle-only, or `--clear-idle-only` to remove that stored policy.

Keep instructions explicit: name the sources or checklist and report changes that need attention. A human check-in is a separate job. See [Job scratch and quiet results](/automation/cron-jobs/payloads#job-scratch-and-quiet-results) and [Owner delivery](/automation/cron-jobs/delivery#owner-delivery-and-direct-messages).

### Stream sources

A stream schedule keeps an operator-authored argv command running under the Gateway and fires the job from its stdout and stderr lines. Streams are event-driven and on by default.

```bash
openclaw automations add \
  --name "Build event stream" \
  --stream-command '["node","scripts/build-events.mjs"]' \
  --stream-mode match \
  --stream-match '^(failed|recovered):' \
  --stream-batch-ms 250 \
  --session isolated \
  --message "Investigate these build events."
```

For a simple log condition, use match mode instead of a trigger script. The agent tool can create the watcher directly:

```json
{
  "action": "add",
  "job": {
    "name": "Application errors",
    "schedule": {
      "kind": "stream",
      "command": ["tail", "-n", "0", "-F", "/workspace/application.log"],
      "mode": "match",
      "match": "ERROR"
    },
    "sessionTarget": "current",
    "payload": { "kind": "agentTurn", "message": "Report the matching application errors." }
  }
}
```

| Field           | Default | Behavior                                                                                             |
| --------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `mode`          | `line`  | `line` accepts every line; `match` accepts lines matching `match`                                    |
| `match`         | none    | Regex tested against each complete line's full text; a line cut at the raw-intake limit is unmatched |
| `batchMs`       | `250`   | Quiet time that closes a batch; clamped to 50–5000 ms                                                |
| `maxBatchBytes` | `16384` | Batch size cap; clamped to 1024–65536. A full batch ends `[truncated]`                               |

The batch is appended to the system-event text or agent-turn message. Command payloads cannot use stream schedules. If matching exceeds its processing budget or queue, the source stops with an error; check the expression and Gateway load, then re-enable the job.

Each job keeps one payload run and one pending batch. Lines that arrive while a payload runs, or within the 30-second trigger interval, merge into that batch. Dropped and merged batches are counted in `streamDroppedBatches` and `streamCoalescedBatches`. Failed payloads are not retried. There is no native WebSocket source; bridge one with an argv command such as `websocat wss://example.invalid/events`.

Set `cron.triggers.enabled: false` to disable streams together with condition-trigger scripts and script payloads. Disabling or removing the job stops the process. Fast failures restart with error backoff; five consecutive runs shorter than 60 seconds put the job in an error state with a failure alert. Re-enable it manually to clear the cap. On Linux, if the Gateway cannot confirm cleanup of a crashed stream's processes, the job stays in error; stop the workload through its service or container manager, restart the Gateway, and re-enable it.

When a stream job also has `trigger.script`, the gate runs once per closed batch and receives it as frozen `trigger.streamBatch` alongside `trigger.state`. `fire: false` drops the batch; `fire: true` appends it to the payload. A stream job can instead use a script payload, which receives the batch the same way; a script payload and a condition gate cannot be combined.

#### Stream approval

The `automations` tool requires the creator turn to expose `exec` for the stream's execution location. With `ask: "always"`, creating a stream asks the user to approve that persistent watcher. The question names the command and location, describes output and delivery, and explains that the watcher keeps running and restarts after interruptions and Gateway restarts until disabled or deleted.

```json
{
  "tools": {
    "exec": {
      "host": "gateway",
      "security": "allowlist",
      "ask": "always"
    }
  }
}
```

- Source changes (`command`, `cwd`, matching, or batching), `enabled: true`, and clearing restart exhaustion need fresh approval when exec asks. Disabling, deleting, and unrelated payload or delivery edits do not.
- Without approval, nothing is saved, regardless of `askFallback`. A declined, expired, or canceled request is closed; ask the agent for a new proposal. `security: "deny"` still refuses.
- Approval authorizes that saved watcher only, not other commands or additional watchers. Changing the approval setting alone does not prompt again for an approved watcher.
- Sandbox exec can authorize a stream in a dedicated container, not a Gateway stream. Node-only exec cannot create streams. Full unattended Gateway exec needs no question.
- A save that used an approval returns `streamExecutionApproval` with `approvalId`, `decision: "allow-once"`, `source: "operator"`, and a message. A refusal returns `saved: false` with `outcome` `operator-denied`, `expired`, or `cancelled` and leaves an existing watcher unchanged.
- In the Control UI, a proposal shows **Start watching** or **Save watcher change** with **Cancel**. Reopening the conversation restores pending approvals.

Approval covers the saved command and paths for the watcher's lifetime. Each process start, including restarts, rechecks the requester's current access and role; a requester who now needs a sandbox cannot restart a Gateway stream. Older host streams without a saved requester stop with an error; re-enable them to capture your authority.

To check a watcher, ask the agent for `automations get`; the result includes `enabled` and `state.streamStatus`. A disabled watcher with an unconfirmed stop has automatic restart off but may still be running. To stop it, ask the agent to `update` with `job: { enabled: false }`, or turn off **Active** on the **Automations** page (it then shows **Paused**). The agent can disable or delete an authorized automation by its exact ID without another confirmation. Disabling a watcher does not stop separate background processes.

#### Sandboxed streams

An agent using a supported local Docker sandbox can run a stream in a dedicated container. Each start creates a fresh container from the configured image, with the same workspace, mounts, user, filesystem access, network restrictions, and `setupCommand`. Commands and working directories are guest paths. There is no host fallback.

The container does not share the agent container's writable layer, temporary files, sockets, or services. Install dependencies in the image or `setupCommand`, or keep them in mounted paths; only mounted data persists. Each stream container gets its own resource limits, so more streams use more memory, CPU, and disk.

Sandbox tool policy excludes `automations` by default. Enable it alongside `exec`; an explicit deny still wins:

```json5
{
  agents: {
    defaults: {
      sandbox: { mode: "all", scope: "session", workspaceAccess: "ro" },
    },
  },
  tools: {
    allow: ["exec", "automations"],
    exec: { host: "sandbox", ask: "always" },
    sandbox: { tools: { alsoAllow: ["automations"] } },
  },
}
```

This needs a local Docker Unix socket. Other sandbox backends and remote Docker endpoints cannot create persistent streams. Older sandbox streams without a recoverable requester must be recreated from an authenticated turn. Removing or recreating the sandbox removes its stream containers. If the original Docker daemon becomes unreachable or changes, replacement is blocked until access returns.

Doctor lists configured, paused, and quarantined Docker streams by job ID, plus definitions the Gateway did not load and uncertain container cleanup. For structured output, run `openclaw doctor --lint --only core/doctor/legacy-cron-store --severity-min info --json`. Doctor does not contact Docker or change jobs.

After a Linux or macOS host reboot, cleanup of a previous controller's containers requires the same recorded machine identity; if it is missing or changed, cleanup stays blocked.

Before downgrading, stop sandbox streams on the current version. Older versions quarantine these jobs, and after upgrading again you must restore or recreate them.

### Dynamic cadence (pacing)

Recurring jobs can set `pacing.min` and/or `pacing.max` to durations such as `15m` or `4h`; at least one is required. Use `--pacing-min` and `--pacing-max` with `automations add|edit`; `--clear-pacing` removes both.

During an agent-turn run, a paced job can call the `automations` tool with `action: "next_check"` and `in: "30m"`. The proposal applies to that job, is measured from successful completion, and is clamped to the bounds. Without a proposal, the normal schedule applies. Failed, timed-out, and skipped runs discard proposals; a failed paced check retries with error backoff until a check succeeds or the job is disabled. Manual runs keep the pending slot. Condition-triggered jobs keep their built-in minimum interval.

In the Control UI, duplicating a recurring job keeps pacing; changing it to **Once** removes pacing.

### `/loop` chat shortcut

In chat, the owner-only `/loop [interval] <prompt>` command creates a recurring agent-turn job bound to that conversation. Give an interval such as `5m` for fixed cadence, or omit it to let the loop self-pace between 1 minute and 1 hour with `next_check`. Use `/loop status` to list conversation-bound loops and `/loop stop [name]` to remove them.

### Day-of-month and day-of-week use OR logic

Cron expressions are parsed by [croner](https://github.com/Hexagon/croner). When both the day-of-month and day-of-week fields are non-wildcard, croner matches when **either** field matches, as in standard Vixie cron.

```bash
# Intended: "9 AM on the 15th, only if it's a Monday"
# Actual:   "9 AM on every 15th, AND 9 AM on every Monday"
0 9 15 * 1
```

To require both, use croner's `+` day-of-week modifier (`0 9 15 * +1`), or schedule on one field and check the other in the job's prompt or command.

## Event triggers (condition watchers)

Ask “Let me know here when the report is ready in my workspace.” The agent
can check a folder for a new file, read a log, or check a connected service.
You do not need a webhook. Before saving a one-time condition, OpenClaw tries
to read the source. If it cannot, connect the account or check the folder
permissions and ask again. For command output, use a stream.

For a single alert, the agent sets `deleteAfterRun: true` on a condition watcher,
a stream, or a [connected event](/automation/mcp-events). A check that finds
nothing keeps waiting. The first match ends the watch even if delivery fails.
Starting a new chat with `/new`, resetting or deleting the original chat, or
restarting the Gateway also ends it. Closing the window leaves it running.

An event trigger adds a headless condition script to an `every`, `cron`, or `stream` schedule. Time schedules evaluate it when due; streams evaluate it per batch. The payload runs only when the script returns `fire: true`.

For example, save this read-only PR CI gate as `watch-pr-ci.js` and use `--trigger-script ./watch-pr-ci.js` with an agent-turn payload. It compares the exact PR head and individual check identities, not an aggregate status:

```js
const repo = "owner/repo";
const pr = 123;
async function readJson(command) {
  const response = await exec({ command });
  if (response.status !== "completed" || response.exitCode !== 0) {
    // A failed evaluation records only this message, so say what failed in it.
    const output = String(response.message || response.aggregated || "").slice(-200);
    throw new Error("CI observation failed (exit " + response.exitCode + "): " + output);
  }
  return JSON.parse(response.aggregated);
}
const { headRefOid: head } = await readJson(
  "gh pr view " + pr + " --repo " + repo + " --json headRefOid",
);
const pages = await readJson(
  "gh api repos/" + repo + "/commits/" + head + "/check-runs --paginate --slurp",
);
const checks = pages
  .flatMap((page) => page.check_runs)
  .map((check) => ({
    id: check.id,
    name: check.name,
    appId: check.app.id,
    head: check.head_sha,
    status: check.status,
    conclusion: check.conclusion,
  }))
  .sort((a, b) => a.id - b.id);
const commitStatus = await readJson("gh api repos/" + repo + "/commits/" + head + "/status");
const contexts = commitStatus.statuses
  .map((status) => ({
    id: status.id,
    context: status.context,
    state: status.state,
  }))
  .sort((a, b) => a.context.localeCompare(b.context));
const observed = { head, checks, contexts };
const changed = JSON.stringify(observed) !== JSON.stringify(trigger.state);
return {
  fire: changed,
  ...(changed
    ? { message: "PR " + pr + " CI observation changed: " + JSON.stringify(observed) }
    : {}),
  state: observed,
};
```

Create the watcher from the file (`-` reads stdin; quote paths with leading or trailing spaces):

```bash
openclaw automations add \
  --name "PR CI watcher" \
  --every 30s \
  --trigger-script ./watch-pr-ci.js \
  --message "Respond to the CI status change" \
  --session isolated
```

Notes on the example:

- An unchanged observation returns `fire: false`, so no model turn runs. Observation errors throw; do not convert them to `fire: false`. A failed evaluation records only the thrown message, so make it diagnostic.
- `exec` in a trigger waits for the command within the trigger's time limit and returns `status: "completed"` or `"failed"`; `yieldMs` has no effect. Only `background: true` with the `process` tool allowed returns `status: "running"` and a `sessionId`. `aggregated` is exactly what the command wrote; a leftover process is reported in `response.warningText`.
- Keep state within 16 KiB by scoping large repositories to the checks you care about.
- Do not use a change-only gate for a requested recurring report; that job should deliver at its cadence.

### Trigger contract

Return `{ fire, message?, state?, checks? }`. Use [checks](/automation/cron-jobs/delivery#owner-conversation-repair) to request repair or verify recovery even with `fire: false`. The previous state is frozen `trigger.state`; stream gates also get `trigger.streamBatch`. Return a new `state` (max 16 KB) to save it. A firing `message` is appended to the system-event text or agent-turn message and should be self-contained. `once: true` disables the watcher after its first successful fired run. If required delivery fails, the watcher stays armed with its previous state.

- `fire: false` saves state and reschedules without run history. If a fired payload fails, its returned `state` is **not** saved, so the next check can fire again; keep scripts read-only and put actions in the payload.
- Trigger schedules have a 30-second minimum interval. Each evaluation has a 30-second budget and up to 5 tool calls. Up to three conditions evaluate at once; others queue by due time. Scheduled checks do not use run slots; only a fired payload does. A check started by a manual or stream run, or for a job with a script payload, takes a run slot first.
- Manual runs (`openclaw automations run <job-id>` or `action: "run"`) evaluate the gate first. A quiet result is recorded as skipped (`trigger condition not met`). The tool defaults to `runMode: "due"` and checks only when due; pass `runMode: "force"` to check now.
- Saving a condition or script payload rejects code that would fail every run: a call to a tool that is neither built in nor matched by the job's `toolsAllow` (globs, any letter case), a `fire` value that is not `true` or `false`, or reading `.stdout`, `.stderr`, `.output`, or `.text` from an `exec()` result (use `aggregated`). Code inside branches, loops, `try`/`catch`, or after `&&`, `||`, `??` is not checked, nor is a call to a name tested with `typeof`; code in a function body is checked as if the function runs. A `toolsAllow` that can grant plugin tools (`*`, a plugin group, or a plugin id) skips the tool-name check.
- A new or changed enabled `every` watcher inside its active hours runs its first check right after save; its failure goes to the owning conversation, and a first check that fires runs the payload. `cron` schedules and out-of-window watchers wait for their first time.
- `openclaw doctor --fix` converts trigger scripts that call `tools.call('exec', args)` and read `.result.details`; it reports scripts it cannot convert and does not convert standalone script payloads.
- Changing the condition script or script payload resets saved state; changing only the run-once setting keeps it. Editing a running watcher's condition, state, task, or permissions protects the edit from the old run. Changing only its timing (cron expression, time zone, stagger, exact timing, interval, anchor, or pacing, including switching between cron and interval), name, or execution settings does not rearm a run-once watcher whose run is in progress; the new settings stay saved.
- Switching a repeating job to run once while webhook notices are pending saves with a warning; later notices may be missed.
- Removing or disabling a job during evaluation cancels it before the payload starts.

Scripts call MCP tools as `MCP.<server>.<tool>({ ...input })`. A script reaches only servers that `toolsAllow` (`--tools`) names with a server prefix, as an exact tool (`wispr-flow__search_meetings`) or a server glob (`wispr-flow__*`). A bare `*`, missing `toolsAllow`, unprefixed glob, or a script that never mentions `MCP` starts no server. The agent's tool policy, before-tool-call hooks, and approvals still apply. Connecting counts toward the 30-second budget and each call toward the 5-call limit. A server that fails to start is absent; if the script then fails, the error ends with `MCP server "<name>" is unavailable: <reason>`.

Returning `fire: false` from an MCP-backed check skips the payload and its model call:

```js
const { structuredContent } = await MCP.wisprFlow.searchMeetings({
  since: trigger.state?.cursor,
});
const meetings = structuredContent?.meetings ?? [];
if (meetings.length === 0) return { fire: false };
return {
  fire: true,
  message: `${meetings.length} new meetings`,
  state: { cursor: meetings.at(-1).id },
};
```

Write watchers around **actionable state**: a watcher that goes quiet when its check fails looks healthy while broken. Compare with `trigger.state` to deduplicate instead of relying on memory.

<Warning>
Condition-trigger scripts and `script` payloads run unattended by default with the owning agent's **full tool policy, including `exec`**. Stream schedules also keep operator-authored commands running unattended. Treat these surfaces as unattended code execution with that agent's permissions. Operators who need a hard stop can set `cron.triggers.enabled: false`; remove it or set it to `true` to re-enable them.
</Warning>
