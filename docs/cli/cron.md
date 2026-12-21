---
summary: "CLI reference for `openclaw automations` (schedule and run background jobs)"
read_when:
  - You want scheduled jobs and wakeups
  - You are debugging automation execution and logs
title: "Automations (cron)"
---

# `openclaw automations`

Manage automation jobs for the Gateway scheduler. The command registers as `openclaw cron` with `openclaw automations` as an alias. Every subcommand below works with either spelling.

<Tip>
Run `openclaw automations --help` for the full command surface. See [Automations](/automation/cron-jobs) for the conceptual guide.
</Tip>

<Note>
Verified owners with `operator.write` can edit, pause, resume, run, and delete their jobs. Shared profiles don't prove ownership. Creating jobs and managing others' jobs require `operator.admin`.

Command jobs, on-exit jobs, and Gateway-hosted streams require `operator.admin` for executable changes, enabling, and manual runs. Owners can pause, rename, delete, or [transfer eligible jobs](/gateway/operator-scopes#automations).

CLI scratch commands request `operator.admin`. Direct owner scratch writes require `operator.write`.
</Note>

Every automation subcommand accepts the shared Gateway connection options. Use
`--port <port>` for a Gateway on a non-default local port, or `--url <url>` for
an explicit WebSocket URL. Do not combine them. Connection options such as
`--port`, `--url`, and `--token` may appear before or after the subcommand.

Automation commands require a running Gateway. Remote and explicit URL targets
keep their device authentication and pairing requirements.

Ctrl-C or SIGTERM cancels a pending read (`list`, `show`, `status`, `get`, `runs`,
or read-only `scratch`) and exits with status 130 or 143. Interrupting an `add` or
`edit` already sent to the Gateway does not undo it.

File inputs for `--script`, `--trigger-script`, and `scratch --file` must be regular files; symbolic links to regular files are supported. FIFOs and other special files are rejected without waiting for input. To pipe content, use `-` to read from stdin instead.

## Create jobs quickly

`openclaw automations create` is an alias for `openclaw automations add`. For new jobs, put the schedule first and the prompt second:

```bash
openclaw automations create "0 7 * * *" \
  "Summarize overnight updates." \
  --name "Morning brief" \
  --agent ops
```

For agent or command jobs, `--timeout-seconds` accepts non-negative whole seconds.
`--timeout-seconds 0` disables the scheduler's wall-clock ceiling; agent/provider
timeouts and command-runner limits still apply. Omitting it keeps the default on
create and the stored value on edit. System-event jobs reject
`--timeout-seconds`; script jobs use `--script-timeout-seconds` instead.

Use `--webhook <url>` when the job should POST the finished payload instead of delivering to a chat target:

```bash
openclaw automations create "0 18 * * 1-5" \
  "Summarize today's deploys as JSON." \
  --name "Deploy digest" \
  --webhook "https://example.invalid/openclaw/cron"
```

Use `--command` for script-based shell-style jobs that run inside the OpenClaw scheduler without starting an isolated agent/model run:

```bash
openclaw automations create "*/15 * * * *" \
  --name "Queue depth check" \
  --command "scripts/check-queue.sh" \
  --command-cwd "/srv/app" \
  --announce \
  --channel telegram \
  --to "-1001234567890"
```

`--command <shell>` stores the Gateway host's shell: `argv: ["sh", "-lc", <shell>]` on macOS and Linux, or `argv: ["cmd.exe", "/d", "/s", "/c", <shell>]` on Windows, where the command uses `cmd.exe` syntax such as `%VAR%`. If the Gateway cannot report its platform, the command fails and asks for `--command-argv`. A Windows job that fails with `spawn sh ENOENT` has a stored `sh -lc` argv; rerun `openclaw cron edit <job-id> --command <shell>` to store the Windows shell. Use `--command-argv '["node","scripts/report.mjs"]'` for exact argv execution. Command jobs capture stdout/stderr, record normal run history, and route output through the same `announce`, `webhook`, or `none` delivery modes as isolated jobs. A command that prints only `NO_REPLY` is suppressed.

`automations add|edit --display-name <name>` labels list and detail views.
For on-exit and Gateway-hosted stream prompts, a non-admin owner's `--name` changes only this label.
Run `automations edit <job-id> --clear-display-name` separately to remove it.

Use `automations add|create --declaration-key <key>` when a script may create the
same job more than once. If a job with that key already exists, the command
updates its schedule, payload, delivery, and display name instead of creating a
second job. Repeat every option you want to keep, including the trigger options.
A run without `--trigger-script` removes the stored condition, and the job then
runs on every scheduled tick. To change only the schedule, use
`automations edit <job-id>`. The job keeps its original name. Omit `--disabled`
to leave the existing enabled state unchanged.

## Schedule types

For positional interval schedules, use `every <duration>`, such as `"every 10m"`.
Natural-language schedules such as `"every day at 9am sharp"` are not supported;
use `"0 9 * * *"` instead. Invalid cron expressions are rejected by the CLI with
the supplied expression and examples of valid syntax.

As an alternative to positional creation syntax, `automations add|create`
accepts one of these schedule flags. `automations edit` uses the same flags
to replace a job's schedule:

- `--at <when>` schedules one run from an ISO timestamp or a duration such
  as `20m`. Offset-less timestamps use UTC unless `--tz <iana>` is supplied.
- `--every <duration>` sets a recurring interval such as `10m`, `1h`, or
  `1d`.
- `--cron <expression>` sets a five- or six-field cron schedule. Use
  `--tz <iana>` for the evaluation timezone, `--exact` to disable staggering,
  or `--stagger <duration>` to set a stagger window.
- `--on-exit <shell>` starts a watched command and fires the job once when it
  exits. `--on-exit-cwd <path>` sets that command's working directory and
  requires `--on-exit`.
- `--stream-command <json>` takes a nonempty JSON array of nonempty strings as the
  arguments for a supervised long-lived command and fires the job from its
  batched output. `--stream-cwd <path>` sets the source's working directory.
  `--stream-mode line|match` selects every line or only matching lines.
  Match mode requires `--stream-match <regex>`, which is invalid in line mode.
  `--stream-batch-ms <n>` sets the quiet-window delay in milliseconds, and
  `--stream-max-batch-bytes <n>` sets the maximum UTF-8 bytes per batch.

`--tz` applies to cron schedules and offset-less `--at` timestamps, while
`--exact` and `--stagger` apply only to cron schedules. None of these three
flags is valid with exit or stream schedules. See
[Automation schedules](/automation/cron-jobs/schedules#schedule-types) for stream lifecycle,
batching limits, and trigger details.

On creation, omit `--command-cwd`, `--on-exit-cwd`, or `--stream-cwd` to use
the default working directory. An explicitly empty or whitespace-only path is
an error. When editing a stream job, `--stream-cwd ""` still clears its configured
working directory.

### Monitoring policies

Use these flags with `automations add|create` or `automations edit` for ordinary
monitoring jobs:

- `--active-hours-start <HH:MM>` and `--active-hours-end <HH:MM>` define an
  execution window. Start is inclusive; end is exclusive and also accepts
  `24:00`. Overnight windows work; equal endpoints define an empty window.
- `--active-hours-timezone <zone>` chooses an IANA timezone, `user` (the default,
  using the configured user timezone), or `local` (Gateway host). This is
  independent of the schedule's `--tz`.
- `--idle-only` gives foreground work priority. `--no-idle-only` turns that
  policy off.
- `--skip-if-scratch-empty` skips an agent turn with explicitly empty scratch.
  Missing scratch still runs. `--no-skip-if-scratch-empty` turns this off.
- `--include-reasoning` includes reasoning returned by an agent alongside a meaningful result;
  `--no-include-reasoning` keeps it out. This does not set the thinking level.

A new window requires both endpoints. An edit can update just one field of an
existing window. `automations edit --clear-active-hours` removes the window;
`--clear-idle-only` removes the stored idle policy. Do not combine a clear flag
with its corresponding set flag. The scratch and reasoning flags require an
agent-turn payload (`--message` on creation).

Manual force-runs bypass cadence but still respect the execution window and
the job's authority and delivery policies. See
[Monitoring policies](/automation/cron-jobs/schedules#monitoring-policies).

## Sessions

`--session` accepts `main`, `isolated`, `current`, or `session:<id>`.

Agent-turn jobs default to the creating conversation when session context is available; otherwise (including ordinary CLI calls) they use `isolated`.

An isolated job created from a conversation with `announce` and no external route posts its result into that conversation. CLI jobs without a creating session need a resolvable channel route, webhook delivery, or `--no-deliver`.

<AccordionGroup>
  <Accordion title="Session keys">
    - `main` binds to the agent's main session.
    - `isolated` creates a fresh transcript and session id for each run.
    - `current` binds to the active session at creation time.
    - `session:<id>` pins to an explicit persistent session key.

  </Accordion>
  <Accordion title="Isolated session semantics">
    Isolated runs reset conversation context: channel and group routing, send/queue policy, elevation, origin, and ACP runtime binding. Explicit user-selected model or auth overrides can carry across runs.
  </Accordion>
</AccordionGroup>

Use `automations edit <job-id> --clear-session-key` to remove a job's stored
session key. It can't be combined with `--session-key`.

### Binding older jobs to their conversation

Older jobs may name their conversation only by session key. They run with that conversation's current memory, and keep running without it if the conversation is removed or archived. Binding is not needed for memory. To bind one so later runs use the conversation's resources as a linked child run, ask the agent in that conversation to bind it (the automations tool's `bind` action) from an owner turn: a Control UI administrator or the configured channel owner. Bind refuses jobs recorded to another conversation, jobs already bound, and turns without owner authority. `openclaw automations bind` from a shell has no conversation and is refused. A bind from an authenticated Control UI turn also stores that turn's operator source, so each occurrence rechecks the device and access grant.

Removing an automation with an active run requests cancellation of that run; the JSON response includes `activeRunCancellationRequested: true`. An admitted automation can remove its own job without cancelling its active run; if the caller cannot be confirmed as that exact run, self-removal fails without changes. Isolated session cleanup can report `sessionCleanup: "pending"` until the run stops. Run history is kept. If session cleanup fails, find the session with `openclaw sessions list --json` and retry with `openclaw sessions delete <key> --yes`.

## Delivery

`openclaw automations add`, `openclaw automations list`, and `openclaw automations show <job-id>` preview the resolved delivery route. For `channel: "last"`, the preview shows a conversation commit, the resolved channel route, or why delivery will be blocked.

Provider-prefixed targets can disambiguate unresolved announce channels. For example, `to: "telegram:123"` selects Telegram when `delivery.channel` is omitted or `last`. Only prefixes advertised by the loaded plugin are provider selectors. If `delivery.channel` is explicit, the prefix must match that channel. `channel: "whatsapp"` with `to: "telegram:123"` is rejected. Service prefixes such as `imessage:` and `sms:` remain channel-owned target syntax.

<Note>
Isolated `automations add` jobs default to `--announce` delivery. Use `--no-deliver` to keep output internal. `--deliver` is a deprecated alias for `--announce`.
</Note>

### Delivery ownership

Isolated automation chat delivery is shared between the agent and the runner:

- The agent can send directly using the `message` tool when a chat route is available.
- `announce` sends the final result unless a verified matching send already did so (progress sends with `final: false` don't count), then adds confirmed delivery to the destination chat's transcript.
- `webhook` posts the finished payload to a URL.
- `none` disables automatic conversation results and external notifications.

An explicit destination receives the result instead of the creating conversation. With no external route, the creating conversation receives it. Implicit agent-turn announcements and routeless WebChat results follow that conversation through edits, branch switches, and resets, and fail visibly if it was deleted; recreate the job or set an explicit destination. Command and script announcements keep an already resolved route. Retries do not duplicate results. See [Automation delivery](/automation/cron-jobs/delivery).

Use `automations add|create --webhook <url>` or `automations edit <job-id> --webhook <url>` to set webhook delivery. Do not combine `--webhook` with chat delivery flags such as `--announce`, `--no-deliver`, `--channel`, `--to`, `--thread-id`, or `--account`.

`automations edit <job-id>` can unset individual delivery routing fields with `--clear-channel`, `--clear-to`, `--clear-thread-id`, and `--clear-account` (each is rejected when combined with its matching set flag). Unlike `--no-deliver`, which disables automatic results and notifications, these remove the stored field so the job resolves that part of its route from defaults again.

Changing `--to` to another chat or topic, or setting `--to` on a job that used a remembered recipient, drops the stored topic; the same chat without an encoded topic keeps it. Pass `--thread-id` in the same edit to choose or keep a topic.

`--announce` enables the conversation result and notification flow. `--no-deliver` disables that automatic flow but does not remove the agent's `message` tool when a chat route is available.

Internal session keys may be lowercase; do not use them as a source for case-sensitive provider IDs such as Matrix room IDs.

### Owner targets and direct-message policy

`--delivery-target owner` resolves a positively identified owner DM dynamically
instead of following the last group conversation. It cannot be combined with
`--to`, `--thread-id`, or `--webhook`. On edit, it clears a previous explicit
recipient and thread; setting an explicit recipient replaces owner targeting.
Use `--clear-delivery-target` to remove it.

`--direct-policy allow|block` controls direct/DM delivery for the job. The
default is `allow`; `block` prohibits DMs. Use `--clear-direct-policy` to remove
the stored policy. These policies support agent-turn jobs in any supported session,
including `main`, and non-main command or script jobs with chat delivery.
They cannot be set and cleared in the same command.

### Failure delivery

Changing the failure-alert recipient with `--failure-alert-to` clears the previous recipient's topic. To select a topic in the new chat, pass `--failure-alert-thread-id` in the same edit. The same applies to `cron.update` edits of `delivery.failureDestination.to` with `threadId`.

When a failure alert inherits the announcement chat, moving to another chat with `--to` or `--clear-to` replaces the failure topic with the new announcement topic, even while announcements are off. Changing the announcement topic in the same chat keeps the separate failure topic. Naming a chat for the first time also resets the inherited failure topic, so pass `--failure-alert-thread-id` in the same edit to keep a separate one.

An explicitly selected failure topic requests a direct alert. After a move, the alert goes directly to the new chat even if the recipient encodes the topic or has no topic. A conversation-owned job without an explicit failure destination still requests repair first.

Failure notifications resolve in this order:

1. Route fields in the job's `failureAlert` object.
2. `delivery.failureDestination` on the job, layered over the global destination fields on `cron.failureAlert` (`mode`, `channel`, `to`, `accountId`). `openclaw doctor --fix` merges a legacy `cron.failureDestination` block into them.
3. The job's primary announce target (when neither of the above resolves to a concrete destination).

Jobs with one of those routes send a failure notice from the first failure, with a 1-hour cooldown; the same unresolved failure repeats at most daily. Owned jobs send it to their owner conversation's agent, which fixes the problem or tells you. A per-job or global `failureAlert` object turns on and tunes the policy even without a route. `failureAlert: false` disables execution and required-delivery failure alerts for the job. Global `enabled: false` disables inheritance unless the job has its own `failureAlert`. `delivery.bestEffort: true` suppresses inherited/default execution alerts, but not an explicit per-job policy. Terminal one-shot failures bypass `after`. Operator cancellations and runs ended by a Gateway restart stay quiet. For failures that stop an automation, see [Disabled automations](/automation/cron-jobs/delivery#retired-models-and-disabled-jobs).

Repeated failures with the same cause count as one incident, across Gateway restarts. A changed cause or destination can notify after the cooldown. A successful run clears the incident silently; skipped runs and unknown delivery outcomes do not.

<Note>
Main-session system-event and script jobs may only use `delivery.failureDestination` when primary delivery mode is `webhook`. Agent-turn and isolated jobs accept it in all modes.
</Note>

Chat failure notifications include the run start time in the agent's configured user timezone. Webhook message text stays stable and exposes the instant as `runAtMs`.

Agent failures in isolated runs, including model and provider failures, are job errors even without a reply. Command jobs record `ok` for exit code 0, and `error` for a non-zero exit, signal, timeout, or no-output timeout.

Delivery failure is separate: `status: "ok"` with `completionStatus: "failed"` does not count toward the execution streak or backoff. Delivery-failure alerts go to the failure destination without the `after` threshold, honor `failureAlert.cooldownMs` (default 1 hour), and never retry the route that just failed. An unresolved announce target (for example, no configured channels) is a delivery-only failure; configure the destination before the next run.

If an isolated run times out before the first model request, `automations show` and `automations runs` show a phase-specific error such as `setup timed out before runner start` or a stall naming the startup phase, such as `context-engine`.

## Scheduling

### One-shot jobs

`--at <datetime>` schedules a one-shot run. Offset-less datetimes are treated as UTC unless you also pass `--tz <iana>`, which interprets the wall-clock time in the given timezone.

Use an IANA timezone such as `America/New_York`. Invalid timestamps and nonexistent daylight-saving local times are `--at` errors.

<Note>
One-shot jobs delete only after `completionStatus: "succeeded"`. Required-delivery failure or unknown completion leaves the job disabled with no next run. Intentional silence and successful runs with `delivery.bestEffort: true` delete normally. Use `--keep-after-run` to preserve successful jobs too.
</Note>

An `at` job ends after a permanent error or exhausted retries. An `on-exit` job ends on any execution error, because retrying would rerun the watched command; its owner is notified.

### Recurring jobs

Human-readable output keeps millisecond precision for intervals and stagger windows, such as `every 1m 30s` for `--every 90s` and `stagger 1s 1ms` for `--stagger 1001ms`; relative next-run and last-run labels stay rounded. Use `automations show <job-id>` when the list column is truncated.

Recurring jobs use exponential retry backoff after consecutive errors: 30s, 1m, 5m, 15m, 60m. The schedule returns to normal after the next successful run.

For provider network failures, request timeouts, overloads, rate limits, and server errors (not the job's own execution timeout), the scheduler first re-runs the job after 30s, 1m, and 5m (or at the next scheduled run when sooner), and alerts only if those also fail.

Skipped runs are tracked separately from execution errors. They do not affect retry backoff, but `openclaw automations edit <job-id> --failure-alert-include-skipped` can opt failure alerts into repeated skipped-run notifications.

A local configured model provider has a base URL on loopback, on a private network, or on `.local`. For isolated jobs that target such a provider with `api: "ollama"` or `api: "openai-completions"`, the scheduler first checks that the endpoint accepts connections. If it does not, the run is recorded as `skipped` and retried on a later schedule; the result is reused for 5 minutes. After starting the server, use **Run Now** (`openclaw automations run <job-id>`) to check a previously unreachable endpoint again immediately.

Automation jobs and run history live in the SQLite state database. Edit schedules with `openclaw automations add|edit|remove`. If legacy `jobs.json`, `<name>-state.json`, or `runs/*.jsonl` files remain, install OpenClaw `2026.9.7` and run `openclaw doctor --fix` before upgrading to the latest version. Supported `jobs-quarantine.json` sidecars are still imported and archived with a `.migrated` suffix.

### Manual runs

Manually running a disabled job does not enable its schedule or create automatic retries. Use `openclaw automations enable <job-id>` to resume scheduled runs.

`openclaw automations run <job-id>` force-runs by default and returns once the Gateway queues the run, with `{ ok: true, enqueued: true, runId }`; the job may still be waiting for a slot. Use the returned `runId` to inspect the result:

```bash
openclaw automations run <job-id>
openclaw automations runs <job-id> --run-id <run-id>
```

A forced run skips the job's `trigger.script` condition gate and executes the payload directly. An `agentTurn` payload therefore wakes the model even if the gate would return `fire: false`. The `automations` tool also skips the gate when called with `action: "run", runMode: "force"`; its default `runMode` is `"due"`.

Add `--wait` when a script should block until that exact queued run records a terminal status:

```bash
openclaw automations run <job-id> --wait --wait-timeout 10m --poll-interval 2s
```

With `--wait`, the CLI calls `cron.run`, then polls `cron.runs` for the returned `runId`. JSON reports payload execution as `status` and whole-run completion as `completionStatus`. The command exits `0` only for `completionStatus: "succeeded"`. `failed`, `unknown`, execution errors or skips, a missing `runId`, and timeout expiry exit non-zero (default `10m`, polled every `2s` by default). `--poll-interval` must be greater than zero. Completed JSON output is flushed before exit, so it can be piped to a JSON reader.

If a one-shot is outside its active hours, `--wait` reports `skipped` and exits non-zero; the scheduled one-shot stays pending. Interrupting the CLI stops waiting; the run continues in the Gateway.

<Note>
Use `--due` to test the condition gate when the job is currently due, or wait for its scheduled evaluation. Unlike a forced run, `--due` honors `trigger.script`; it does not make a job due early. If `--due --wait` does not enqueue a run, the command returns the normal non-run response instead of polling. An enqueued run skipped by the gate exits non-zero with `--wait`.
</Note>

## Models

`automations add|edit --model <ref>` selects an allowed model for the job. `automations add|edit --fallbacks <list>` sets per-job fallback models, for example `--fallbacks openrouter/gpt-4.1-mini,openai/gpt-5`. Pass `--fallbacks ""` for a strict run with no fallbacks. `automations edit <job-id> --clear-fallbacks` removes the per-job fallback override. `automations edit <job-id> --clear-model` removes the per-job model override (not combinable with `--model`). `automations add|edit --thinking <level>` sets a per-job thinking override; `automations edit <job-id> --clear-thinking` removes it (not combinable with `--thinking`).

<Warning>
If the model is not allowed or cannot be resolved, the scheduler fails the run with an explicit validation error. It does not fall back to the job's agent or default model selection.
</Warning>

The automation `--model` is a **job primary**, not a chat-session `/model` override. That means:

- Configured model fallbacks still apply when the selected job model fails.
- Per-job payload `fallbacks` replaces the configured fallback list when present.
- An empty per-job fallback list (`--fallbacks ""` or `fallbacks: []` in the job payload/API) makes the run strict.
- With `--model` and no configured fallback list, the agent primary is not used as a hidden retry target.
- Local-provider preflight checks walk configured fallbacks before marking a run `skipped`.

When every local provider is unreachable, `automations runs` and `automations show` show the skipped status and reason; start the provider or correct its endpoint. Repeated preflight skips alert through the failure-alert route without `failureAlert.includeSkipped`; explicit alert opt-outs still apply. Recurring jobs stay enabled and resume once the endpoint is reachable.

`openclaw doctor` reports jobs that already have `payload.model` set, including provider namespace counts and mismatches against `agents.defaults.model`. Use that check when auth, provider, or billing behavior looks different between live chat and scheduled jobs.

### Isolated automation model precedence

Isolated automation runs resolve the active model in this order:

1. Gmail-hook override.
2. Per-job `--model`.
3. Stored automation-session model override (when the user selected one).
4. Agent or default model selection.

### Fast mode

Isolated automation fast mode follows the resolved live model selection. It resolves stored session `fastMode`, per-agent `agents.entries.*.fastModeDefault`, global `agents.defaults.fastModeDefault`, then selected-model `params.fastMode`. When the resolved mode is `auto`, the cutoff uses the selected model's `params.fastAutoOnSeconds` value, defaulting to 60 seconds.

## Run output and denials

### Silent token suppression

For text-only isolated automation announcements, only a completed final whose entire text trims to uppercase `NO_REPLY` suppresses direct outbound delivery and the fallback queued summary path. Reasoning closed with a tag such as `</think>` before that token still counts.

For example, this final reply sends no chat message:

```text
NO_REPLY
```

A literal leading `NO_REPLY\n` strips that one control line and delivers the rest unchanged. Lowercase `no_reply`, `NO_REPLY.`, quoted or JSON forms, and a trailing `NO_REPLY` after a report are visible text. For media payloads, silent model text can be removed while tool-owned media is still delivered.

Human-readable `automations list` and `automations show` label successful intentional suppression as `ok (suppressed)`, not a delivery warning. `automations show` includes `last delivery suppression` with the recorded reason (`empty`, `silent`, `heartbeat`, or `channel_transform`). JSON keeps `deliveryStatus: "not-delivered"` and the separate `deliverySuppressionReason`. Genuine delivery failures without an intentional reason still show `ok (not delivered)` when execution succeeded.

Successful runs with an unconfirmed delivery outcome, such as a webhook timeout, show `delivery unknown`; this does not mean delivery failed, and JSON status stays `ok`.

### Structured denials

Isolated runs count a run as denied only from structured denial metadata (exec-tool errors coded `SYSTEM_RUN_DENIED` or `INVALID_REQUEST`, including inside a node-host `UNAVAILABLE` wrapper), not from refusal-like prose. `automations list` and run history show the denial reason instead of `ok`.

## Retention

- `cron.sessionRetention` prunes completed isolated run sessions. The default is `24h`. Set `false`, or a zero duration such as `"0h"`, to disable it.
- Terminal run history is retained for 7 days, and `lost` rows for 24 hours. An additional ceiling keeps only the newest 2000 rows per job and history class.

## Migrating older jobs

Run `openclaw doctor --fix` to convert supported July 2026 and later heartbeat
configuration and monitor jobs to ordinary editable agent-turn automations.
After migration, edit or disable the job itself; config reloads, restarts, and later
Doctor runs do not overwrite edits or recreate deleted jobs. Legacy `system heartbeat` controls apply only to converted/default jobs. See [Heartbeat migration](/gateway/heartbeat).

Use the schedule to control when a job runs. For scheduled jobs, the `--wake`
flag and the `wakeMode` field (`now`, `next-heartbeat`) are deprecated and have no effect.

A direct `wake` action still uses `mode`. With a `sessionKey`, including one
inherited from the caller, both modes queue the event immediately. See
[system event timing](/cli/system#system-event).

<Note>
If you have automation jobs from before the current delivery and store format, run `openclaw doctor --fix`. Doctor normalizes legacy job fields (`jobId`, `schedule.cron`, top-level delivery fields including `threadId`, and payload `provider` aliases) and migrates `notify: true` jobs using the legacy `cron.webhook` config key to explicit webhook delivery, then removes that key.
</Note>

## Common edits

Update delivery settings without changing the message:

```bash
openclaw automations edit <job-id> --announce --channel telegram --to "123456789"
```

Disable delivery for an isolated job:

```bash
openclaw automations edit <job-id> --no-deliver
```

Enable lightweight bootstrap context for an isolated job:

```bash
openclaw automations edit <job-id> --light-context
```

Announce to a specific channel:

```bash
openclaw automations edit <job-id> --announce --channel slack --to "channel:C1234567890"
```

Announce to a Telegram forum topic:

```bash
openclaw automations edit <job-id> --announce --channel telegram --to "-1001234567890" --thread-id 42
```

Create an isolated job with lightweight bootstrap context:

```bash
openclaw automations create "0 7 * * *" \
  "Summarize overnight updates." \
  --name "Lightweight morning brief" \
  --session isolated \
  --light-context \
  --no-deliver
```

`--light-context` applies to isolated agent-turn jobs only. For automation runs, lightweight mode keeps bootstrap context empty instead of injecting the full workspace bootstrap set.

Create a command job with exact argv, cwd, env, stdin, and output limits:

```bash
openclaw automations create "*/30 * * * *" \
  --name "Position export" \
  --command-argv '["node","scripts/export-position.mjs"]' \
  --command-cwd "/srv/app" \
  --command-env "NODE_ENV=production" \
  --command-input '{"mode":"summary"}' \
  --timeout-seconds 120 \
  --no-output-timeout-seconds 30 \
  --output-max-bytes 65536 \
  --webhook "https://example.invalid/openclaw/cron"
```

## Common admin commands

Manual run and inspection:

```bash
openclaw automations list
openclaw automations list --agent ops
openclaw automations list --all --agent ops --query backup --json
openclaw automations get <job-id>
openclaw automations get <job-id> --json
openclaw automations show <job-id>
openclaw automations run <job-id>
openclaw automations run <job-id> --due
openclaw automations run <job-id> --wait --wait-timeout 10m
openclaw automations run <job-id> --wait --wait-timeout 10m --poll-interval 2s
openclaw automations runs <job-id> --limit 50
openclaw automations runs <job-id> --limit 50 --json
openclaw automations runs <job-id> --run-id <run-id>
openclaw automations runs <job-id> --status error --query timeout
openclaw automations runs <job-id> --delivery-status not-delivered
openclaw automations runs <job-id> --sort asc --offset 200 --limit 50
```

`automations runs` is the preferred spelling. `cron runs` and the leaf-local
`--id <job-id>` form remain supported compatibility aliases.

Run-history filters are applied by the Gateway before paging. Use `--status`
with `all`, `ok`, `error`, or `skipped`; use `--delivery-status` with
`delivered`, `not-delivered`, `unknown`, or `not-requested`. `--query <text>`
searches run summaries and errors, case-insensitively. `--sort asc|desc` selects oldest-first or newest-first order, and
`--offset <n>` advances through the result set using the page metadata returned
by the previous command.

`openclaw automations list` shows enabled jobs across agents by default, including jobs whose owner cannot be resolved. Pass `--all` to include disabled jobs, or `--agent <id>` to filter by the effective normalized agent ID. Ownership resolves from the job's declared agent, its agent-scoped session key, then the configured system agent. Unresolved jobs do not match an agent filter. The `cron list` alias has the same behavior.

`--query <text>` searches job IDs, names, descriptions, declared agent IDs, and
display names, case-insensitively, and combines with `--all`, `--agent`, and
`--json`. It does not search payloads; use `automations runs <job-id> --query
<text>` for run summaries and errors.

The human-readable Agent ID column shows the effective owner. JSON list rows preserve the declared `agentId` and include `effectiveAgentId`, which is `null` when ownership is unresolved.

A job with an unresolved owner is skipped with an explanation in `state.lastError`; other jobs continue. To repair it, run `openclaw doctor --fix`, set `agents.defaults.systemAgent.agentId`, or run `openclaw cron edit <job-id> --agent <id>`.

`--json` always requests JSON output. Commands whose product is already a machine-readable result emit JSON results by default: `add`/`create`, `status`, `enable`, `disable`, `rm`/`remove`/`delete`, `run`, `edit`, `get`, and `runs`. They accept `--json` as the explicit machine-output spelling. `openclaw automations get <job-id>` returns the stored job JSON directly. Use `automations show <job-id>` when you want the human-readable view with delivery-route preview.

`list` and `show` use human-readable output by default and switch to JSON with `--json`. `scratch` reads raw scratch content by default. With `--json` it prints the scratch plus revision metadata. Scratch writes return the revision result as JSON by default, and accept `--json` as the explicit machine-output spelling.

When a job is waiting to retry admission, `list` and `show` display `waiting` and the reason; `Next` is the next attempt, not a guaranteed run time.

`automations show` also accepts an exact job name, case-insensitively; job IDs take precedence. If several jobs match, it lists their IDs (in `error.matches` with `--json`); retry with the ID.

`automations list --json` and `automations show <job-id> --json` include a top-level `status` field on each job, computed from `enabled`, `state.runningAtMs`, and `state.lastRunStatus`. Values: `disabled`, `running`, `ok`, `error`, `skipped`, or `idle`. Human output may add a failure count to repeated `error` statuses.

`automations runs` entries include delivery diagnostics with the intended automation target, the resolved target, message-tool sends, fallback use, and delivered state.

Private per-job scratch for checklists and other run context:

```bash
openclaw automations scratch <job-id>                  # print current scratch content
openclaw automations scratch <job-id> --json           # scratch plus revision metadata
openclaw automations scratch <job-id> --set "text"     # replace scratch with exact text
openclaw automations scratch <job-id> --file notes.md  # replace scratch from a file (- for stdin)
openclaw automations scratch <job-id> --unset          # remove the scratch row
```

Scratch is stored in the shared state database, capped at 256 KiB, and never included in `automations list`/`automations get`/`automations runs` output. Writes fail if scratch changed since the command read it; pass `--expected-revision <n>` to pin a revision. Present scratch becomes bounded model prompt context, so do not store secrets in it. See [Job scratch and quiet results](/automation/cron-jobs/payloads#job-scratch-and-quiet-results) for self-scoped scratch and result actions.

For a job with `--skip-if-scratch-empty`, blank text, comments, headings, fence
markers, and empty checklist stubs skip the run. `--unset` removes scratch;
missing scratch still runs. Use `automations disable <job-id>` to stop the job
regardless of scratch content.

Agent and session retargeting:

```bash
openclaw automations edit <job-id> --agent ops
openclaw automations edit <job-id> --clear-agent
openclaw automations edit <job-id> --session current
openclaw automations edit <job-id> --session "session:daily-brief"
```

Changing the agent on a linked isolated job changes who runs it, not which conversation created it.

`openclaw automations add` warns when `--agent` is omitted on agent-turn or script jobs. Ownership then resolves from an agent-qualified `--session-key`, then `agents.defaults.systemAgent.agentId` (or the sole agent); it is not pinned to `main`. If no owner resolves, creation fails.

Delivery tweaks:

```bash
openclaw automations edit <job-id> --announce --channel slack --to "channel:C1234567890"
openclaw automations edit <job-id> --webhook "https://example.invalid/openclaw/cron"
openclaw automations edit <job-id> --best-effort-deliver
openclaw automations edit <job-id> --no-best-effort-deliver
openclaw automations edit <job-id> --no-deliver
```

### History across automations

Use `openclaw automations runs --all` to query the existing Gateway history across
visible automations without looking up each job ID. Filters and pagination apply
to the combined history:

```bash
openclaw automations runs --all --status error --limit 20
openclaw automations runs --all --sort asc --offset 20 --limit 20
```

Do not combine `--all` with a positional job ID or `--id`.

## Related

- [CLI reference](/cli)
- [Automations](/automation/cron-jobs)
