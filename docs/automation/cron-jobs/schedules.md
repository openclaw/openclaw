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

These flags work with both `openclaw automations add` and `openclaw automations edit <job-id>`. Changing an `at` or `on-exit` job to `every` or `cron` clears its `deleteAfterRun` setting unless the same update sets it.

**Time zones**

- Timestamps without a timezone are UTC. Cron expressions without `--tz` use the Gateway host timezone.
- `--tz America/New_York` applies to an offset-less `--at` datetime or a cron expression. It is not valid with `--every` or `--on-exit`.
- The `automations` tool accepts a local time with an IANA zone, for example `{kind:"at", at:"2026-12-06T13:00", tz:"Pacific/Kiritimati"}`. If daylight saving skips that time, choose another; if it occurs twice, say which occurrence.
- The Control UI's **Run at** field uses your browser's timezone and the first occurrence of a repeated time.

**Staggering:** Recurring top-of-hour expressions (minute `0` with a wildcard hour field) are staggered by up to 5 minutes. For cron schedules, use `--exact` (**Exact timing** in the Control UI) for precise timing, or `--stagger 30s` for an explicit window.

**On-exit:** The job disables itself when its payload is queued; re-enable it to watch again. Disabling or changing the watch cancels its pending exit. The saved requester's access is rechecked before each command start; if they can no longer run host commands, the watch records an error and you must recreate it from an authorized account. If the Gateway cannot confirm cleanup of the watched process tree, it refuses to rearm: stop any remaining processes, then restart the Gateway.

**Control UI hours:** **Hourly → Between hours** includes the last hour: 08:00–22:00 runs at 22:00. **Run now** works outside that range unless you enable **Only run during set hours**, which can use its own time zone.

### Heartbeat task migration

Run `openclaw doctor --fix` to convert heartbeat configuration, monitor jobs, and structured scratch tasks (July 2026 and later shapes) into ordinary editable `agentTurn` jobs. Conversions keep job IDs, history, scratch, disabled state, schedules, and tool authority. If an import is ambiguous, Doctor keeps the source and reports it. Later Doctor runs do not overwrite your edits or recreate deleted monitors. For older versions, see [Heartbeat migration](/gateway/heartbeat).

### Monitoring policies

| Field                                    | Behavior                                                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `activeHours: { start, end, timezone? }` | Runs only inside this window. Start is inclusive; end is exclusive. Overnight windows are supported.                                           |
| `idleOnly: true`                         | Waits until the whole agent is quiet, including other cron jobs and foreground sessions. On busy shared agents the job may defer indefinitely. |
| `payload.skipIfScratchEmpty: true`       | Skips an agent turn with explicitly empty [scratch](/automation/cron-jobs/payloads#job-scratch-and-quiet-results). Missing scratch still runs. |

`activeHours.start` and `end` use `HH:MM`; only `end` accepts `24:00`. Equal start and end define an empty window. `timezone` accepts `user` (default, from `agents.defaults.userTimezone`), `local` (Gateway host), or an IANA timezone, independent of the cron `--tz`.

Outside its window, an `at` job waits until the window opens; `every` and `cron` schedules skip the occurrence and show **Skipped** without adding history. A manual force-run bypasses cadence but still respects active hours.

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

Supply both endpoints when adding a window; `automations edit` can change one. Use `--clear-active-hours` to remove the window, `--no-idle-only` to turn off idle-only, or `--clear-idle-only` to remove that stored policy. For where results go, see [Owner delivery](/automation/cron-jobs/delivery#owner-delivery-and-direct-messages).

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

The batch is appended to the system-event text or agent-turn message. Command payloads cannot use stream schedules. If matching exceeds its processing budget, the source stops with an error; check the expression and Gateway load, then re-enable the job.

Lines that arrive while a payload runs, or within the 30-second trigger interval, merge into one pending batch. `streamDroppedBatches` and `streamCoalescedBatches` count drops and merges. Failed payloads are not retried. For WebSockets, bridge with an argv command such as `websocat wss://example.invalid/events`.

Disabling or removing the job stops the process. Fast failures restart with error backoff; five consecutive runs shorter than 60 seconds put the job in an error state with a failure alert until you re-enable it. On Linux, if the Gateway cannot confirm cleanup of a crashed stream, stop the workload through its service or container manager, restart the Gateway, and re-enable the job.

With `trigger.script`, the gate runs once per batch and receives it as frozen `trigger.streamBatch`: `fire: false` drops the batch, `fire: true` appends it to the payload. A script payload also receives the batch this way, but cannot be combined with a condition gate.

#### Stream approval

The `automations` tool requires the creator turn to expose `exec` for the stream's location. With `tools.exec.ask: "always"`, creating a stream asks the user to approve that persistent watcher, which then keeps running across restarts until disabled or deleted.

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

- Changes to `command`, `cwd`, matching, or batching, `enabled: true`, and clearing restart exhaustion need fresh approval. Disabling, deleting, and unrelated edits do not.
- Without approval, nothing is saved, regardless of `askFallback`. After a declined, expired, or canceled request, ask the agent for a new proposal. `security: "deny"` still refuses.
- Approval covers only that watcher's saved command and paths, for its lifetime. Each process start rechecks the requester's access and role; a requester who now needs a sandbox cannot restart a Gateway stream.
- Sandbox exec can authorize a stream only in a dedicated container. Node-only exec cannot create streams. Full unattended Gateway exec needs no question.
- An approved save returns `streamExecutionApproval` with `approvalId`, `decision: "allow-once"`, `source: "operator"`, and a message. A refusal returns `saved: false` with `outcome` `operator-denied`, `expired`, or `cancelled` and leaves an existing watcher unchanged.
- In the Control UI, a proposal shows **Start watching** or **Save watcher change** with **Cancel**.
- Older host streams without a saved requester stop with an error; re-enable them to capture your authority.

To check a watcher, use `automations get`; the result includes `enabled` and `state.streamStatus`. A disabled watcher with an unconfirmed stop may still be running. To stop one, `update` it with `job: { enabled: false }`, or turn off **Active** on the **Automations** page (it then shows **Paused**). Disabling a watcher does not stop separate background processes.

#### Sandboxed streams

An agent using a local Docker sandbox can run a stream in a dedicated container, with the same workspace, mounts, user, filesystem access, network restrictions, and `setupCommand`. Commands and working directories are guest paths. There is no host fallback.

Each start creates a fresh container that does not share the agent container's temporary files or services, and only mounted data persists. Install dependencies in the image or `setupCommand`. Each stream container gets its own resource limits.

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

- This needs a local Docker Unix socket; other sandbox backends and remote Docker endpoints cannot create persistent streams.
- Recreate older sandbox streams without a recoverable requester from an authenticated turn.
- Removing or recreating the sandbox removes its stream containers. Replacement is blocked while the original Docker daemon is unreachable or changed, or if the recorded machine identity is missing or changed after a host reboot.
- To list Docker streams and uncertain cleanup, run `openclaw doctor --lint --only core/doctor/legacy-cron-store --severity-min info --json`.
- Before downgrading, stop sandbox streams. Older versions quarantine these jobs, and after upgrading again you must restore or recreate them.

### Dynamic cadence (pacing)

Recurring jobs can set `pacing.min` and/or `pacing.max` to durations such as `15m` or `4h`. Use `--pacing-min` and `--pacing-max` with `automations add|edit`; `--clear-pacing` removes both.

During an agent-turn run, a paced job can call the `automations` tool with `action: "next_check"` and `in: "30m"`. The proposal is measured from successful completion and clamped to the bounds; without one, the normal schedule applies. Failed, timed-out, and skipped runs discard proposals; a failed paced check retries with error backoff. Condition-triggered jobs keep their 30-second minimum interval.

### `/loop` chat shortcut

In chat, the owner-only `/loop [interval] <prompt>` command creates a recurring agent-turn job bound to that conversation. Give an interval such as `5m`, or omit it to let the loop self-pace between 1 minute and 1 hour. Use `/loop status` to list loops and `/loop stop [name]` to remove them.

### Day-of-month and day-of-week use OR logic

[croner](https://github.com/Hexagon/croner) parses cron expressions. When both the day-of-month and day-of-week fields are non-wildcard, **either** match fires the job, as in Vixie cron.

```bash
# Intended: "9 AM on the 15th, only if it's a Monday"
# Actual:   "9 AM on every 15th, AND 9 AM on every Monday"
0 9 15 * 1
```

To require both, use croner's `+` modifier (`0 9 15 * +1`), or schedule on one field and check the other in the job.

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

An event trigger adds a headless condition script to an `every`, `cron`, or `stream` schedule. The payload runs only when the script returns `fire: true`.

This read-only PR CI gate (`watch-pr-ci.js`) compares the exact PR head and individual check identities:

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
- `exec` in a trigger waits for the command and returns `status: "completed"` or `"failed"`; `yieldMs` has no effect. Only `background: true` with the `process` tool allowed returns `status: "running"` and a `sessionId`. Read output from `aggregated`; a leftover process is reported in `response.warningText`.
- Compare with `trigger.state` to deduplicate, and scope large repositories to the checks you care about so state stays small.
- Do not use a change-only gate for a requested recurring report.

### Trigger contract

Return `{ fire, message?, state?, checks? }`:

- `message` is appended to the system-event text or agent-turn message.
- `state` (max 16 KB) is saved and passed back as frozen `trigger.state`. If a fired payload or its required delivery fails, the returned state is **not** saved, so the next check can fire again. Keep scripts read-only and put actions in the payload.
- [`checks`](/automation/cron-jobs/delivery#owner-conversation-repair) requests repair or verifies recovery, even with `fire: false`.

Other rules:

- `once: true` disables the watcher after its first successful fired run.
- Trigger schedules have a 30-second minimum interval. Each evaluation has a 30-second budget and up to 5 tool calls. Up to three conditions evaluate at once.
- `fire: false` adds no run history for scheduled checks. Manual runs (`openclaw automations run <job-id>` or `action: "run"`) evaluate the gate first and record a quiet result as skipped (`trigger condition not met`). The tool defaults to `runMode: "due"`; pass `runMode: "force"` to check now.
- Saving a condition or script payload rejects code that would fail every run: a call to a tool, including a built-in one, that a finite `toolsAllow` does not match, a `fire` value that is not `true` or `false`, or reading `.stdout`, `.stderr`, `.output`, or `.text` from an `exec()` result. Code inside branches, loops, or `try`/`catch` is not checked.
- A new or changed enabled `every` watcher inside its active hours runs its first check right after save. `cron` schedules wait for their first time.
- `openclaw doctor --fix` converts trigger scripts that call `tools.call('exec', args)` and read `.result.details`. It reports those it cannot convert and does not convert script payloads.
- Changing the condition script or script payload resets saved state. Changing only timing, name, or execution settings does not rearm a run-once watcher whose run is in progress.
- Removing or disabling a job during evaluation cancels it before the payload starts.

#### MCP tools in scripts

Condition scripts and script payloads call MCP tools as `MCP.<server>.<tool>({ ...input })`. MCP is opt-in per server: `toolsAllow` (`--tools`) must name the server as an exact tool (`wispr-flow__search_meetings`) or a server glob (`wispr-flow__*`). A bare `*`, missing `toolsAllow`, or unprefixed glob starts no server. The agent's tool policy, before-tool-call hooks, and approvals still apply. Connecting and calls count toward the evaluation budget. If a server fails to start and the script then fails, the error ends with `MCP server "<name>" is unavailable: <reason>`.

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
