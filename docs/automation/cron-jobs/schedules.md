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

When an [automation](/automation/cron-jobs) fires: schedule kinds, cron rules, dynamic cadence, and condition watchers.

## Schedule types

| Kind      | CLI flag           | Description                                                         |
| --------- | ------------------ | ------------------------------------------------------------------- |
| `at`      | `--at`             | One-shot timestamp (ISO 8601 or relative like `20m`)                |
| `every`   | `--every`          | Fixed interval (`10m`, `1h`, `1d`)                                  |
| `cron`    | `--cron`           | 5-field or 6-field cron expression with optional `--tz`             |
| `on-exit` | `--on-exit`        | Fire once when a watched command exits; optional `--on-exit-cwd`    |
| `stream`  | `--stream-command` | Fire from batched lines produced by a supervised long-lived command |

These flags work with both `openclaw automations add` and `openclaw automations edit <job-id>`.

**Time zones**

- Timestamps without a timezone are UTC. Cron expressions without `--tz` use the Gateway host timezone.
- `--tz America/New_York` applies to an offset-less `--at` datetime or a cron expression. It is not valid with `--every` or `--on-exit`.
- A daily cron job skips the day if the clocks jump past its scheduled time and runs only at the first occurrence if that time repeats. To run every day, choose a time outside the gap or use `--tz UTC`.
- The `automations` tool accepts a local time with an IANA zone, for example `{kind:"at", at:"2026-12-06T13:00", tz:"Pacific/Kiritimati"}`. If daylight saving skips that time, choose another; if it occurs twice, say which occurrence.
- For one-time Gateway reminders, set `schedule.tz` on `cron.add` or `patch.schedule.tz` on `cron.update` to interpret `at` in that zone. The Gateway rejects a skipped time and uses the first occurrence of a repeated time. Include an explicit offset in `at` to choose the other occurrence. An offset or `Z` takes precedence over `tz`.
- The Control UI's **Run at** field uses your browser's timezone and the first occurrence of a repeated time.

**Staggering:** Recurring top-of-hour expressions (minute `0` with a wildcard hour field) are staggered by up to 5 minutes. For cron schedules, use `--exact` (**Exact timing** in the Control UI) for precise timing, or `--stagger 30s` for an explicit window.

**On-exit:** The job runs once, then disables itself; re-enable it to watch again. If your access ends before the command starts, the watch waits and starts by itself when you have access again. If the Gateway cannot confirm that the watched processes stopped, it refuses to watch again: stop any remaining processes, then restart the Gateway.

**Control UI hours:** **Hourly → Between hours** includes the last hour: 08:00–22:00 runs at 22:00. **Run now** works outside that range unless you enable **Only run during set hours**, which can use its own time zone.

**Missed runs:** After a restart, sleep, or delayed wake, up to five overdue jobs can run immediately. The rest wait for any commands and scripts in that batch to finish, then become eligible 5 seconds apart. They do not wait for agent turns or main-session events to finish, but they still need an available run slot. Pacing happens before condition checks.

Agent turns and main-session events missed while the Gateway was offline wait about two minutes after startup. Those due during startup can run immediately. `openclaw automations run <job-id> --due` runs only if the job is due; both `--due` and forced runs check the condition first.

### Job lifetime

| Flag (API field)          | Type                     | Default | Behavior                                                                       |
| ------------------------- | ------------------------ | ------- | ------------------------------------------------------------------------------ |
| `--lifetime` (`lifetime`) | `temporary` or `lasting` | Unset   | Labels the job and keeps a completed one-shot disabled instead of deleting it. |

A `temporary` job retires when its one-shot succeeds or it reports that its task is finished and requests a stop. A `lasting` job pauses instead. Do not combine a lifetime with `--delete-after-run` or `deleteAfterRun: true`.

Retired jobs cannot run and are removed after 30 days by default (`cron.retiredJobRetention`). Before removal, use `openclaw automations edit <job-id> --lifetime lasting` to keep the job without restarting it. Enabling it also cancels retirement, but allows scheduled runs. Pausing alone never starts the timer.

### Heartbeat task migration

Run `openclaw doctor --fix` to convert heartbeat configuration, monitor jobs, and structured scratch tasks into ordinary editable `agentTurn` jobs. Converted jobs keep their IDs, history, scratch, schedules, and disabled state. If an import is ambiguous, Doctor keeps the source and reports it. For older versions, see [Heartbeat migration](/gateway/heartbeat).

### Monitoring policies

| Field                                    | Behavior                                                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `activeHours: { start, end, timezone? }` | Runs only inside this window. Start is inclusive; end is exclusive. Overnight windows are supported.                                           |
| `idleOnly: true`                         | Waits until the whole agent is quiet, including other cron jobs and foreground sessions. On busy shared agents the job may defer indefinitely. |
| `payload.skipIfScratchEmpty: true`       | Skips an agent turn with explicitly empty [scratch](/automation/cron-jobs/payloads#job-scratch-and-quiet-results). Missing scratch still runs. |

`activeHours.start` and `end` use `HH:MM`; only `end` accepts `24:00`. Equal start and end define an empty window. `timezone` accepts `user` (default, from `agents.defaults.userTimezone`), `local` (Gateway host), or an IANA timezone, independent of the cron `--tz`.

Outside its window, an `at` job waits until the window opens; `every` and `cron` schedules skip the occurrence and show **Skipped** without adding history. Manual runs also respect active hours.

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

Supply both endpoints when adding a window; `automations edit` can change one. Use `--clear-active-hours` to remove the window, and `--no-idle-only` or `--clear-idle-only` to turn off idle-only.

### Stream sources

A stream schedule keeps an argv command running under the Gateway and fires the job from its stdout and stderr lines. Streams are on by default.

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

The agent tool can create the same kind of watcher:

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

| Field           | Default | Behavior                                                               |
| --------------- | ------- | ---------------------------------------------------------------------- |
| `mode`          | `line`  | `line` accepts every line; `match` accepts lines matching `match`      |
| `match`         | none    | Regex tested against each complete line                                |
| `batchMs`       | `250`   | Quiet time that closes a batch; clamped to 50–5000 ms                  |
| `maxBatchBytes` | `16384` | Batch size cap; clamped to 1024–65536. A full batch ends `[truncated]` |

The batch is appended to the system-event text or agent-turn message. Command payloads cannot use stream schedules. For WebSockets, bridge with a command such as `websocat wss://example.invalid/events`.

Lines that arrive while a payload runs, or within 30 seconds of the last trigger, merge into one batch. `streamDroppedBatches` and `streamCoalescedBatches` count drops and merges. Failed payloads are not retried.

Disabling or removing the job stops the process. A command that exits quickly restarts with increasing delays. After five runs shorter than 60 seconds in a row, the job stops with a failure alert until you re-enable it. If the source stops because matching took too long, simplify the expression, then re-enable the job. On Linux, if the Gateway cannot confirm that a crashed stream stopped, stop it through its service or container manager, restart the Gateway, and re-enable the job.

With `trigger.script`, the condition runs once per batch and receives it as `trigger.streamBatch`: `fire: false` drops the batch, `fire: true` appends it to the payload. A script payload also receives the batch this way, but cannot be combined with a condition.

#### Stream approval

To create a stream, the agent needs `exec` for the stream's location. With `tools.exec.ask: "always"`, creating a stream asks you to approve it. It then keeps running across restarts until disabled or deleted.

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

- Changing `command`, `cwd`, matching, or batching, and re-enabling the watcher, need fresh approval. Disabling, deleting, and unrelated edits do not.
- Without approval, nothing is saved, regardless of `askFallback`. After a declined, expired, or canceled request, ask the agent for a new proposal. `security: "deny"` still refuses.
- Your access is checked again each time the process starts. If your access ends, the stream waits and starts again by itself when you have access again. If your role now requires a sandbox, a Gateway stream cannot restart.
- With sandbox exec, streams run only in a [dedicated container](#sandboxed-streams). Node-only exec cannot create streams.
- An approved save returns `streamExecutionApproval` with `approvalId`, `decision: "allow-once"`, `source: "operator"`, and a message. A refusal returns `saved: false` with `outcome` `operator-denied`, `expired`, or `cancelled` and leaves an existing watcher unchanged.
- If an older host stream stops because it has no saved requester, re-enable it.

To check a watcher, use `automations get`; the result includes `enabled` and `state.streamStatus`. A disabled watcher with an unconfirmed stop may still be running. To stop one, `update` it with `job: { enabled: false }`, or turn off **Active** on the **Automations** page. Disabling a watcher does not stop separate background processes.

#### Sandboxed streams

An agent using a local Docker sandbox can run a stream in a dedicated container, with the same workspace, mounts, user, network restrictions, and `setupCommand`. Commands and working directories are paths inside the container. The stream never falls back to the host.

Each start creates a fresh container. Only mounted data persists, and the agent container's temporary files and services are not available. Install dependencies in the image or `setupCommand`. Each stream container gets its own resource limits.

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

- This needs a local Docker Unix socket; other sandbox backends and remote Docker endpoints cannot run streams.
- Removing or recreating the sandbox removes its stream containers.
- To list Docker streams and uncertain cleanup, run `openclaw doctor --lint --only core/doctor/legacy-cron-store --severity-min info --json`.
- Before downgrading, stop sandbox streams. Older versions quarantine these jobs, and after upgrading again you must restore or recreate them.

### Dynamic cadence (pacing)

Recurring jobs can set `pacing.min` and/or `pacing.max` to durations such as `15m` or `4h`. Use `--pacing-min` and `--pacing-max` with `automations add|edit`; `--clear-pacing` removes both.

During an agent-turn run, a paced job can call the `automations` tool with `action: "next_check"` and `in: "30m"`. The delay counts from successful completion and stays within the bounds; without a call, the normal schedule applies. A failed run ignores the request and retries with backoff.

### `/loop` chat shortcut

In chat, the owner-only `/loop [interval] <prompt>` command creates a recurring agent-turn job bound to that conversation. Give an interval such as `5m`, or omit it to let the loop self-pace between 1 minute and 1 hour. Use `/loop status` to list loops and `/loop stop [name]` to remove them.

### Day-of-month and day-of-week use OR logic

When both the day-of-month and day-of-week fields are non-wildcard, **either** match fires the job, as in Vixie cron.

```bash
# Intended: "9 AM on the 15th, only if it's a Monday"
# Actual:   "9 AM on every 15th, AND 9 AM on every Monday"
0 9 15 * 1
```

To require both, use the `+` modifier (`0 9 15 * +1`), or schedule on one field and check the other in the job.

## Event triggers (condition watchers)

An event trigger adds a condition script to an `every`, `cron`, or `stream` schedule. The payload runs only when the script returns `fire: true`.

This example (`watch-pr-ci.js`) fires when the CI checks of a pull request change:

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

Create the watcher from the file (`-` reads stdin):

```bash
openclaw automations add \
  --name "PR CI watcher" \
  --every 30s \
  --trigger-script ./watch-pr-ci.js \
  --message "Respond to the CI status change" \
  --session isolated
```

- Throw on observation errors with a diagnostic message. A watcher that returns `fire: false` when its check fails looks healthy while broken.
- `exec` in a trigger waits for the command and returns `status: "completed"` or `"failed"`. Read output from `aggregated`. Only `background: true` with the `process` tool allowed returns `status: "running"` and a `sessionId`.
- Compare with `trigger.state` to deduplicate, and scope large repositories to the checks you care about so state stays small.
- Do not use a change-only gate for a requested recurring report.

### Trigger contract

Return `{ fire, message?, state?, checks? }`:

- `message` is appended to the system-event text or agent-turn message.
- `state` (max 16 KB) is saved and passed back as frozen `trigger.state`. If a fired payload or its required delivery fails, the returned state is **not** saved, so the next check can fire again. Keep scripts read-only and put actions in the payload.
- [`checks`](/automation/cron-jobs/delivery#owner-conversation-repair) requests repair or verifies recovery, even with `fire: false`.

On the command line, `--trigger-once` sets `once: true`. With
`automations add|create` it requires `--trigger-script`; with
`automations edit <job-id>` it requires an existing condition or
`--trigger-script`. Use `automations edit <job-id> --clear-trigger` to remove the
condition. `--clear-trigger` cannot be combined with `--trigger-script` or
`--trigger-once`.

Other rules:

- `once: true` disables the watcher after its first successful fired run.
- Trigger schedules have a 30-second minimum interval. Each evaluation has a 30-second budget and up to 5 tool calls. Up to three conditions evaluate at once.
- `fire: false` adds no run history for scheduled checks. Manual runs evaluate the condition first and record a quiet result as skipped (`trigger condition not met`).
- Saving a condition or script payload rejects code that would fail every run: a call to a tool that `toolsAllow` does not match, a `fire` value that is not `true` or `false`, or reading `.stdout`, `.stderr`, `.output`, or `.text` from an `exec()` result. Code inside branches, loops, or `try`/`catch` is not checked.
- A new or changed `every` watcher runs its first check right after save. `cron` schedules wait for their first time.
- `openclaw doctor --fix` converts older trigger scripts that call `tools.call('exec', args)` and read `.result.details`, and reports those it cannot convert. It does not convert script payloads.
- Changing the condition script or script payload resets saved state.

#### MCP tools in scripts

Condition scripts and script payloads call MCP tools as `MCP.<server>.<tool>({ ...input })`. `toolsAllow` (`--tools`) must name each server as an exact tool (`wispr-flow__search_meetings`) or a server glob (`wispr-flow__*`). A bare `*`, missing `toolsAllow`, or unprefixed glob starts no server. The agent's tool policy and approvals still apply. Connecting and calls count toward the time and call limits. If a server fails to start and the script then fails, the error ends with `MCP server "<name>" is unavailable: <reason>`.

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

<Warning>
Condition-trigger scripts and `script` payloads run unattended by default with the owning agent's **full tool policy, including `exec`**. Stream schedules also keep operator-authored commands running unattended. Treat these surfaces as unattended code execution with that agent's permissions. To disable all three, set `cron.triggers.enabled: false`; remove it or set it to `true` to re-enable them.
</Warning>
