---
summary: "CLI reference for `openclaw automations` (schedule and run background jobs)"
read_when:
  - You want scheduled jobs and wakeups
  - You are debugging automation execution and logs
title: "Automations (cron)"
---

# `openclaw automations`

Create, run, and inspect scheduled jobs. `openclaw cron` is the same command. For concepts and guides, see [Automations](/automation/cron-jobs).

The Gateway must be running. All subcommands accept the usual connection flags, such as `--token` and either `--port <port>` or `--url <url>`.

## Permissions

| Action                                                           | Needs                                  |
| ---------------------------------------------------------------- | -------------------------------------- |
| Edit, pause, resume, run, or delete your own jobs                | `operator.write` as the verified owner |
| Create jobs, or manage other people's jobs                       | `operator.admin`                       |
| Change, enable, or run command, on-exit, and Gateway stream jobs | `operator.admin`                       |
| Use `scratch` from the CLI                                       | `operator.admin`                       |

A shared profile does not prove that you own a job. See [Operator scopes](/gateway/operator-scopes#automations).

## Create jobs quickly

Put the schedule first and the prompt second. `create` and `add` are the same.

```bash
openclaw automations create "0 7 * * *" \
  "Summarize overnight updates." \
  --name "Morning brief" \
  --agent ops
```

Send the result to a webhook instead of a chat:

```bash
openclaw automations create "0 18 * * 1-5" \
  "Summarize today's deploys as JSON." \
  --name "Deploy digest" \
  --webhook "https://example.invalid/openclaw/cron"
```

Run a shell command without a model:

```bash
openclaw automations create "*/15 * * * *" \
  --name "Queue depth check" \
  --command "scripts/check-queue.sh" \
  --command-cwd "/srv/app" \
  --announce \
  --channel telegram \
  --to "-1001234567890"
```

Set `--agent` for agent and script jobs. Without it, the job belongs to the agent in `--session-key`, then to the default agent. If there is neither, creation fails.

### What the job does

Choose one:

| Flag                    | Job                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `--message <text>`      | Agent turn. Same as the prompt in second position.                                 |
| `--command <shell>`     | Shell command on the Gateway host. Windows uses `cmd.exe` syntax, such as `%VAR%`. |
| `--command-argv <json>` | Command without a shell, such as `'["node","scripts/report.mjs"]'`.                |
| `--script <path>`       | [Script](/automation/cron-jobs/payloads#script-payloads). `-` reads stdin.         |
| `--system-event <text>` | Event for the main session.                                                        |

Options for command jobs: `--command-cwd <path>`, `--command-env KEY=VALUE`, `--command-input <text>`, `--no-output-timeout-seconds <n>`, and `--output-max-bytes <n>`. Exit code 0 is a success; anything else is an error.

`--timeout-seconds <n>` limits agent and command jobs. `0` removes the scheduler's limit, but model and command limits still apply. Script jobs use `--script-timeout-seconds`.

If a Windows job fails with `spawn sh ENOENT`, save it again with `openclaw cron edit <job-id> --command <shell>`.

`--display-name <name>` sets the label in lists. `edit --clear-display-name` removes it.

## Schedule types

In first position, use a cron expression or `every <duration>`, such as `"every 10m"`. Phrases such as `"every day at 9am"` do not work; use `"0 9 * * *"`.

Or use one of these flags. `edit` accepts the same flags.

| Flag                      | Schedule                                                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--at <when>`             | Once, at an ISO time or after a duration such as `20m`. Times without an offset are UTC unless you add `--tz`.                                                                                                 |
| `--every <duration>`      | Repeated, such as `10m`, `1h`, or `1d`.                                                                                                                                                                        |
| `--cron <expression>`     | Cron with five or six fields. Options: `--tz <iana>`, `--exact` to run exactly on time, `--stagger <duration>` for the delay window. Without them, jobs at the top of the hour can start up to 5 minutes late. |
| `--on-exit <shell>`       | Once, when this command exits. Option: `--on-exit-cwd <path>`.                                                                                                                                                 |
| `--stream-command <json>` | Each time this long-running command prints output. Options: `--stream-cwd`, `--stream-mode line\|match`, `--stream-match <regex>`, `--stream-batch-ms`, `--stream-max-batch-bytes`.                            |

See [Automation schedules](/automation/cron-jobs/schedules#schedule-types) for time zones, streams, and catch-up after downtime. To run a job only when a condition is met, add `--trigger-script <path>` (`-` reads stdin). Add `--trigger-once` to disable the job after the first successful run. `edit --clear-trigger` removes the condition.

### Monitoring policies

| Flag                                                         | Effect                                                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `--active-hours-start <HH:MM>`, `--active-hours-end <HH:MM>` | Run only in this window. The end is not included and can be `24:00`. The window can cross midnight. |
| `--active-hours-timezone <zone>`                             | IANA zone, `user` (default), or `local` for the Gateway host. Separate from `--tz`.                 |
| `--idle-only`                                                | Let your own chats go first.                                                                        |
| `--skip-if-scratch-empty`                                    | Skip an agent turn when its [scratch](#scratch) exists but is empty.                                |
| `--include-reasoning`                                        | Add the model's reasoning to the result.                                                            |

The last three have a `--no-` form. `edit --clear-active-hours` and `edit --clear-idle-only` remove those policies. Manual runs also respect the time window. See [Monitoring policies](/automation/cron-jobs/schedules#monitoring-policies).

## Sessions

| `--session`    | The job runs in                                                       |
| -------------- | --------------------------------------------------------------------- |
| `isolated`     | A new session for each run. Default for jobs created in a terminal.   |
| `current`      | The conversation where you create the job. Default when there is one. |
| `main`         | The agent's main session.                                             |
| `session:<id>` | One fixed session.                                                    |

`--light-context` runs an isolated agent job without the workspace bootstrap files. On `add` or `create`, pass a message with `--message` or as a positional argument; `--light-context` is rejected with `--system-event`, `--command`, `--command-argv`, or `--script` before reading script input.

### Run independently of a conversation

`--session isolated` gives each run its own session. It does **not** remove a job's link to the conversation that created it. Use `--standalone` for a recurring duty that should keep running after you archive or delete that conversation.

```bash
openclaw automations add "0 7 * * *" "Summarize overnight updates." \
  --name "Morning brief" --standalone --tools read --no-deliver

openclaw automations get <jobId>
openclaw automations edit <jobId> --standalone --expected-config-revision <configRevision>
```

| Option                                  | Use                                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `--standalone`                          | Create an independent job or detach an existing job as its owner.                               |
| `--expected-config-revision <revision>` | Required with `edit --standalone`. Pass the `configRevision` you reviewed in `automations get`. |

Sign in as the job's owner. Review the prompt or script, allowed tools, paths, and delivery in the output of `get`. Pass the `configRevision` from that same output. If the job changes, review it again before retrying. This authorizes execution under your account in the agent's workspace, without the conversation's workspace, memory, or grants. Paths in the prompt or script are not rewritten.

Use a time-based script or agent turn and choose no delivery, a webhook, or an explicit external channel, account (`--account`), and recipient. For new jobs, omit `--session-key`. Detach an existing `current` or `isolated` job separately from other edits, between runs. Its ID, run history, schedule, delivery, and enabled state stay the same. A paused job stays paused until you run `openclaw automations enable <jobId>`.

Detaching removes the link without keeping a copy of the original conversation identifiers on the job. Automatic repair requests no longer go to the original conversation. For separate failure alerts, use a webhook or set the external channel, recipient, and sending account (`--failure-alert-account-id`). Specify any required thread explicitly before detaching.

Jobs with a pending owner transfer, a pinned execution target, a separate app grant, or an account binding that cannot be carried over stay unchanged. Create a new standalone job for those cases.

### Binding older jobs to their conversation

Older jobs can know their conversation only by session key. They still use its memory. To also give them the conversation's resources, ask the agent in that conversation to bind the job. You must be a Control UI administrator or the channel owner. `openclaw automations bind` does not work from a terminal.

### Remove a job

Removing a job cancels its active run. Run history is kept. If session cleanup fails, find the session with `openclaw sessions list --json` and run `openclaw sessions delete <key> --yes`.

## Delivery

`add`, `list`, and `show` tell you where the result will go, or why it cannot be delivered.

| Flag                             | Effect                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `--announce`                     | Send the final result to a chat. Default for isolated jobs. `--deliver` is an old name.                 |
| `--no-deliver`                   | Do not send the result. The agent can still use its `message` tool.                                     |
| `--webhook <url>`                | POST the result. Not with the chat flags.                                                               |
| `--channel <channel>`            | Chat channel.                                                                                           |
| `--to <dest>`                    | Chat or recipient. A prefix such as `telegram:123` also selects the channel. IDs can be case-sensitive. |
| `--thread-id <id>`               | Topic or thread. Pass it again when you change `--to`.                                                  |
| `--account <id>`                 | Channel account.                                                                                        |
| `--delivery-target owner`        | Send to the owner's direct messages. Not with `--to`, `--thread-id`, or `--webhook`.                    |
| `--direct-policy <allow\|block>` | Allow direct messages. Default: `allow`.                                                                |
| `--best-effort-deliver`          | Do not fail the job when delivery fails. `--no-best-effort-deliver` turns this off.                     |

A main-chat reminder (`--system-event`) can still reply to the last chat saved for that session, even with `--webhook`. To skip automatic chat replies, use `--message` with `--session isolated` and `--no-deliver`.

If you do not set a destination, the result goes to the conversation that created the job. A job created in a terminal needs a chat, a webhook, or `--no-deliver`. If that conversation is deleted, delivery fails; set a destination or create the job again.

`edit` removes single settings with `--clear-channel`, `--clear-to`, `--clear-thread-id`, `--clear-account`, `--clear-delivery-target`, and `--clear-direct-policy`.

See [Automation delivery](/automation/cron-jobs/delivery).

### Failure alerts

`openclaw automations edit <job-id>` sets alerts for a job:

| Flag                                                                          | Effect                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| `--failure-alert`, `--no-failure-alert`                                       | Turn alerts on or off.                               |
| `--failure-alert-after <n>`                                                   | Alert after this many errors in a row.               |
| `--failure-alert-cooldown <duration>`                                         | Shortest time between alerts. Default: 1 hour.       |
| `--failure-alert-mode <mode>`                                                 | `announce` or `webhook`.                             |
| `--failure-alert-channel`, `--failure-alert-to`, `--failure-alert-account-id` | Alert destination.                                   |
| `--failure-alert-thread-id <id>`                                              | Alert topic. Pass it again when you change the chat. |
| `--failure-alert-include-skipped`, `--failure-alert-exclude-skipped`          | Count skipped runs or not.                           |

Alerts go to the job's alert destination, then to the one in `cron.failureAlert`, then to the job's own chat. The same unresolved failure repeats at most once a day. See [Failure notifications](/automation/cron-jobs/delivery#failure-notifications).

<a id="silent-token-suppression" />

### Quiet results

If the whole final reply is `NO_REPLY`, in capitals, nothing is sent:

```text
NO_REPLY
```

If `NO_REPLY` is the first line and more text follows, only that line is removed. Other spellings, such as `no_reply` or `NO_REPLY.`, are sent as text. A command that prints only `NO_REPLY` also sends nothing.

## Run and inspect jobs

```bash
openclaw automations list
openclaw automations list --all --agent ops --query backup --json
openclaw automations show <job-id>
openclaw automations get <job-id>
openclaw automations status
openclaw automations enable <job-id>
openclaw automations disable <job-id>
openclaw automations remove <job-id>
openclaw automations run <job-id>
openclaw automations run <job-id> --wait --wait-timeout 10m --poll-interval 2s
openclaw automations runs <job-id> --run-id <run-id>
openclaw automations runs <job-id> --status error --query timeout
openclaw automations runs --all --status error --limit 20
```

- `list` shows enabled jobs of all agents. `--all` adds disabled jobs. `--query` searches IDs, names, descriptions, and agents, but not prompts.
- `show` accepts a job ID, an exact job name, or the full display name from `list`. Name matching ignores case. IDs take precedence. If several jobs match, retry with one of the listed IDs.
- `show` prints a readable view. `get` prints the stored job as JSON.
- `list`, `show`, and `scratch` need `--json` for JSON. Most other commands always print JSON.

### Manual runs

`run` requests an immediate run and returns a `runId`. Running a disabled job leaves its schedule disabled. Interrupting the CLI does not stop the run.

Manual runs still check the job's trigger. If the condition is false, OpenClaw records the run as `skipped` without starting the job.

If you used an always-false trigger only to prevent scheduled runs, disable the schedule and remove that trigger in one edit. You can then run the job on demand with the same ID.

```bash
openclaw automations edit <job-id> --disable --clear-trigger
openclaw automations run <job-id> --wait
```

| Flag                         | Effect                                                                   |
| ---------------------------- | ------------------------------------------------------------------------ |
| `--wait`                     | Wait for the result. Exits `0` only for `completionStatus: "succeeded"`. |
| `--wait-timeout <duration>`  | Default: `10m`.                                                          |
| `--poll-interval <duration>` | Default: `2s`.                                                           |
| `--due`                      | Run only if the job is due.                                              |

### Run history

| Flag                          | Values                                                   |
| ----------------------------- | -------------------------------------------------------- |
| `--all`                       | History of all jobs. Do not add a job ID.                |
| `--status <status>`           | `all`, `ok`, `error`, `skipped`                          |
| `--delivery-status <status>`  | `delivered`, `not-delivered`, `unknown`, `not-requested` |
| `--query <text>`              | Search summaries and errors.                             |
| `--sort <order>`              | `asc`, `desc`                                            |
| `--limit <n>`, `--offset <n>` | Paging.                                                  |

### Read the status

| Status                        | Meaning                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `idle`, `running`, `disabled` | Current state.                                                                                              |
| `ok`                          | The job ran.                                                                                                |
| `ok (suppressed)`             | It ran and chose to send nothing. `show` gives the reason.                                                  |
| `ok (not delivered)`          | It ran, but the result was not sent. Check the destination.                                                 |
| `delivery unknown`            | It ran, but delivery is not confirmed, for example after a webhook timeout. Check before you send it again. |
| `error`                       | It failed. A refused command also counts as an error.                                                       |
| `skipped`                     | It did not run. See `state.lastError`.                                                                      |
| `waiting`                     | It will try again at `Next`, or later.                                                                      |

If a job is skipped because it has no owner, run `openclaw doctor --fix`, set `agents.defaults.systemAgent.agentId`, or run `openclaw cron edit <job-id> --agent <id>`.

### Retries and one-time jobs

- A repeated job that fails waits longer before each new try: 30s, 1m, 5m, 15m, then 60m. After a success it returns to its schedule. Temporary provider errors are first retried after 30s, 1m, and 5m, without an alert.
- An `--at` job is deleted after it succeeds. Use `--keep-after-run` to keep it. If the run or a required delivery fails, it stays disabled.
- An `--on-exit` job is not retried after an error.
- If a supported local provider is unreachable, [preflight](/automation/cron-jobs/payloads#local-endpoint-preflight) considers configured fallbacks before skipping the run. Start the server and run the job.

Run history is kept for 7 days, up to 2,000 runs per job. Sessions of isolated runs are deleted after `cron.sessionRetention` (default `24h`; `false` keeps them).

## Models

| Flag                 | Remove with         | Effect                                                                                                      |
| -------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| `--model <ref>`      | `--clear-model`     | Model for the job. If it is not allowed or not found, the run fails.                                        |
| `--fallbacks <list>` | `--clear-fallbacks` | Models to try next, separated by commas. `""` means none. Default: configured fallbacks.                    |
| `--thinking <level>` | `--clear-thinking`  | Thinking level.                                                                                             |
| `--access <program>` | `--clear-access`    | `standard`, `daybreak_blue`, or `daybreak_red`. See [Per-job Access](/automation/cron-jobs#per-job-access). |

An isolated job uses the Gmail-hook model, then `--model`, then the model saved in its session, then the agent's default. Fast mode follows the session, then `agents.entries.*.fastModeDefault`, `agents.defaults.fastModeDefault`, and the model's `params.fastMode`.

If a job uses another provider or account than your chats, run `openclaw doctor`. It lists jobs with their own model.

## Scratch

Each job can keep private notes, such as a checklist, which the agent sees on every run:

```bash
openclaw automations scratch <job-id>                  # print
openclaw automations scratch <job-id> --json           # print with the revision
openclaw automations scratch <job-id> --set "text"     # replace
openclaw automations scratch <job-id> --file notes.md  # replace from a file (- for stdin)
openclaw automations scratch <job-id> --unset          # remove
```

The limit is 256 KiB. **Do not store secrets in it**, because it is sent to the model. If someone else changed it, the write fails; use `--expected-revision <n>` to be strict. See [Job scratch](/automation/cron-jobs/payloads#job-scratch-and-quiet-results).

## Common edits

```bash
# Send to another chat or topic
openclaw automations edit <job-id> --announce --channel slack --to "channel:C1234567890"
openclaw automations edit <job-id> --announce --channel telegram --to "-1001234567890" --thread-id 42

# Send an agent job to a webhook or turn off automatic delivery
openclaw automations edit <job-id> --webhook "https://example.invalid/openclaw/cron"
openclaw automations edit <job-id> --no-deliver

# Change the agent or the session
openclaw automations edit <job-id> --agent ops
openclaw automations edit <job-id> --clear-agent
openclaw automations edit <job-id> --session "session:daily-brief"

# Use a small context
openclaw automations edit <job-id> --light-context
```

Command job with all limits:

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

## Migrating older jobs

Run `openclaw doctor --fix`. It updates old job fields, `cron.webhook` settings, and heartbeat jobs. See [Heartbeat migration](/gateway/heartbeat).

`openclaw doctor --fix` imports old `jobs.json` and `jobs-state.json` files and archives `runs/*.jsonl` history.

`--wake` and `wakeMode` have no effect on scheduled jobs. For direct wakes, see [system events](/cli/system#system-event).

## Related

- [CLI reference](/cli)
- [Automations](/automation/cron-jobs)
