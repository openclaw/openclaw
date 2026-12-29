---
doc-schema-version: 1
summary: "Payload kinds, agent-turn flags, command and script payloads, and session execution styles"
read_when:
  - Choosing a system-event, agent-turn, command, or script payload
  - Setting a per-job model, thinking level, or tool policy
  - Deciding between main, current, isolated, and custom sessions
title: "Automation payloads"
sidebarTitle: "Payloads"
---

What an [automation](/automation/cron-jobs) runs and which session it runs in.

## Payloads

Every job carries exactly one payload kind, chosen by flag:

| Payload       | Flag                                           | Runs                                                       |
| ------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| System event  | `--system-event <text>`                        | An ordinary turn in the owning agent’s main session        |
| Agent message | `--message <text>`                             | A model-backed agent turn                                  |
| Command       | `--command <shell>` or `--command-argv <json>` | A shell/process on the Gateway host, no model call         |
| Script        | `--script <file\|->`                           | A headless code-mode script using the owning agent's tools |

Doctor converts heartbeat monitors into editable `agentTurn` jobs; see [Heartbeat migration](/gateway/heartbeat).

### Agent-turn options

<a id="param-message" />
<a id="param-model" />
<a id="param-fallbacks" />
<a id="param-clear-fallbacks" />
<a id="param-clear-model" />
<a id="param-thinking" />
<a id="param-clear-thinking" />
<a id="param-light-context" />
<a id="param-skip-if-scratch-empty" />
<a id="param-include-reasoning" />
<a id="param-tools" />

The `--clear-*` flags apply to `automations edit` and cannot be combined with the flag they clear.

A detached agent-turn job (`isolated` or `current` session target) can explicitly reference a skill in its message with `$skill-name` (or a leading `/skill_name`), including manual-only skills. Manual-only skills are rendered with their `SKILL.md` path; ordinary file-backed skills are rendered by name. The two forms do not combine in one message: when the message starts with a leading `/skill_name`, only that skill is selected and any `$skill-name` later in the text stays literal. Referencing a known skill outside the agent's allowlist fails the run before any model request; a `$name` that matches no known skill stays literal text, and bundled skills render without an error. Session-targeted jobs (`main` or `session:<id>`) do not expand references; the text reaches the model as written. References inside Markdown code stay literal, trigger data appended at run time (event, condition, or stream content) never selects skills, and a run admitted from an external hook never expands references. Jobs saved before this behavior existed keep treating skill-like text literally until you edit the message while the job is detached; creating a detached job or editing a detached job's message opts it in, while renaming, rescheduling, or retargeting the session target does not. Replacing the message while the job is session-targeted (`main` or `session:<id>`) opts it back out: that text stays literal even if the job later moves to a detached target, until the message is edited while detached. The opt-in is tied to the exact message that earned it, so replacing the text on an older Gateway that does not know the opt-in also leaves the replacement literal after re-upgrade. Copying a job creates a new job, so a copy of a legacy detached job uses explicit references even though the original stays literal. Control UI preserves the message exactly as written, including leading indentation, so a schedule-only save never turns indented code into a command.

| Flag                                                    | Effect                                                                                                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--message <text>`                                      | Prompt text (required). A whitespace-only message counts as missing.                                                                                          |
| `--model <model>`                                       | Model override. An unresolved or disallowed model fails the run with a validation error.                                                                      |
| `--clear-model`                                         | Remove the model override and follow normal precedence.                                                                                                       |
| `--fallbacks <list>`                                    | Comma-separated fallback models, for example `openai/gpt-5.6-sol,openrouter/meta-llama/llama-3.3-70b-instruct:free`. `--fallbacks ""` runs with no fallbacks. |
| `--clear-fallbacks`                                     | Remove the fallback override and follow configured fallbacks.                                                                                                 |
| `--thinking <level>`                                    | `off\|minimal\|low\|medium\|high\|xhigh\|adaptive\|max\|ultra`. Available levels depend on the model and runtime.                                             |
| `--clear-thinking`                                      | Remove the thinking override.                                                                                                                                 |
| `--light-context`                                       | Skip workspace bootstrap file injection.                                                                                                                      |
| `--skip-if-scratch-empty`, `--no-skip-if-scratch-empty` | Skip the turn when its stored scratch is explicitly empty. Missing scratch still runs.                                                                        |
| `--include-reasoning`, `--no-include-reasoning`         | Include returned reasoning with a meaningful result. Reasoning alone does not turn a quiet check into a notification.                                         |
| `--tools <list>`                                        | Restrict the job's tools, for example `exec,read`. `--tools ""` disables all agent tools, including those used by a condition trigger.                        |
| `--clear-tools`                                         | Restore `*` (the owner session's current tool policy).                                                                                                        |

#### Tool policy

- Without `--tools` (or with `*`), each run uses the owner session's current tool policy. Policy changes apply from the next run.
- Jobs from a `read-only` owner session stay `read-only` and cannot use exec.
- Jobs that spawn subagents still count toward `agents.defaults.subagents.maxSpawnDepth`.
- Agent-created jobs can use only tools available at creation. Fix the reported name or runtime, or remove unavailable tools. Scripts use only listed MCP servers.
- If policy metadata is missing, reauthorize the job as a signed-in operator, or have its creator recreate it.
- Scheduled turns can manage only their own job.
- Starting a job manually does not give it the caller's extra permissions.

For Codex Gateway shell access, use `--tools exec,process`; Codex shows these as `gateway_exec` and `gateway_process`. Naming `exec` cannot widen the creator's access or move the command to another host.

#### Channel reads and Discord writes

With `message` in the tool list, scheduled turns can read supported channels. Operator jobs use the operator's read policy; channel-created jobs keep their creator's account. Delivery settings grant no read access.

Scheduled turns can also `edit`, `delete`, `pin`, and `unpin` Discord messages. This needs `message` in the tool policy, an enabled account and action, the bot's Discord permissions, and a Discord plugin with [scheduled write support](/plugins/sdk-channel-plugins#scheduled-channel-administration). Operator-created jobs can also use `channel-edit`.

Jobs created from a Discord account can use `channel-edit` only after an authenticated Discord turn authorizes them, and Discord's current permissions must allow the edit. Editing the job without a matching Discord requester clears the permission. To authorize again, ask the agent in the original Discord conversation to edit the job with a finite `toolsAllow` list that includes `message`, or recreate it there.

#### Operator continuations and linked jobs

A signed-in operator can ask the agent to schedule an `agentTurn` back into the same conversation with `sessionTarget: "session:<same session key>"`, or link a new `isolated` or `current` job to it. The job can then finish authorized work, such as merging that conversation's PR, without another message from you. It never exceeds your original scopes, tool limits, or sandbox.

- Each run checks your access and disables the job if revoked; recreate it from a signed-in turn.
- In token or password mode, changing the shared secret disables jobs created through it. After signing in with the new one, check and re-enable them. Jobs created through [trusted-proxy authentication](/gateway/trusted-proxy-auth) are refused if you remove the user from `allowUsers`, change its identity scopes, or leave trusted-proxy mode.
- Changing what the job runs from an unauthenticated context removes this access. Renaming, pausing, and enabling keep it.
- Jobs created by guests, scripts, or `cron.add` from the CLI, and jobs for another conversation, do not get this access. To bind an older job, see [Binding older jobs](/cli/cron#binding-older-jobs-to-their-conversation).
- Resets keep the conversation link. Removing or archiving the conversation pauses the job.
- Disabling or removing a job cancels its active run, but a turn it started in another session (for example with `sessions_send`) keeps running.

While an `at` continuation in a named conversation waits for a result, it can call `automations` with `action: "next_check"` and `in: "3m"` to run itself again.

An agent-created job cannot use another conversation’s saved workspace or worktree. Create it from the target conversation instead.

#### Channel requesters and account-bound jobs

Linked senders use their current roles. Command owners retain owner access. Unlinked senders use `gateway.roles.default` and its sandbox.

If `last` fails, choose a `delivery.channel` configured for the job's account and set `delivery.to`.

`openclaw automations status` counts `reauthorizationRequired` jobs. In the creator's original signed-in chat, resave `toolsAllow` with `toolsAllowMode: "exact"` to exclude `cron.defaultTools`. Visible non-MCP tools skip MCP discovery unless stream approval is required.

Re-enable failed one-time jobs to retry, or reschedule first.

If chat can't renew Gateway access, pause the job under **Automations**. Recreate it from the intended channel account. Schedule one-time replacements in advance.

### Inference account continuity

Scheduled runs use the same account order, keys, and fallbacks as an interactive turn of that agent. Main-session system events use the main session's model. Tool and delivery accounts are separate.

To pin an account, use `model@profile`, for example `openclaw automations edit <jobId> --model "openai/gpt-4.1@work"`. List accounts with `openclaw gateway call models.authStatus`. For Claude CLI's native login, select `anthropic/<model>@anthropic:claude-cli`.

- A pinned run uses only that account. If the profile no longer exists, the run stops before inference; choose another profile or remove the pin with `--model <provider/model>`.
- If no account can run the job, the run fails with the provider's sign-in error and the job stays enabled.

Model precedence for isolated jobs, highest first:

1. Per-job payload `model`
2. Gmail hook model override, when the run came from Gmail and that override is allowed
3. User-selected stored automation-session model
4. Agent/default model

A job with `--model` but no explicit or configured fallback list runs with no fallbacks. A user-selected session model is an [exact selection](/concepts/model-failover#selection-source-policy) in every session style: if it fails, the run fails instead of using configured fallbacks, but per-job `--fallbacks` still apply.

Fast mode for isolated runs resolves from stored session `fastMode`, then `agents.entries.*.fastModeDefault`, `agents.defaults.fastModeDefault`, and the model's `params.fastMode`. Auto mode uses `params.fastAutoOnSeconds` (default 60 seconds).

#### Local endpoint preflight

Before an isolated run, OpenClaw checks that local providers are reachable. This covers `api: "ollama"` and `api: "openai-completions"` providers whose `baseUrl` is loopback, private-network, or `.local`, except those with [`localService`](/gateway/local-model-services) or those reached through a proxy. If `NO_PROXY` makes the connection direct, OpenClaw still checks it.

- The run is marked `skipped` only when every candidate in the fallback chain is unreachable.
- Results are reused for 5 minutes across scheduled runs; **Run Now** checks again immediately.
- Skipped runs can alert; see [failure notifications](/automation/cron-jobs/delivery#failure-notifications).

### Job scratch and quiet results

Each job can keep private task context in scratch, capped at 256 KiB. Scratch is injected into the run and omitted from job lists, definitions, and history.

<Warning>
Do not put API keys, tokens, or other secrets in scratch. It becomes model prompt
context even though it is omitted from job-list and history responses.
</Warning>

```bash
openclaw automations scratch <job-id> --set "Check only for newly blocked work."
openclaw automations scratch <job-id> --json
```

Clear scratch with `--unset`. Use `--expected-revision <n>` to avoid overwriting a newer version. If allowed, the run's own `automations` tool has these actions:

- `scratch_get` returns content and its revision. For large content, continue with the returned `nextRead` until `nextOffset` is null. If a page is truncated, retry the same offset with a smaller `maxChars`. If the revision changes, start again.
- `scratch_set` replaces the whole content (or clears it with `null`) and requires `expectedRevision`. On a conflict, read again and reconcile.
- `record_result` takes one outcome: `no_change`, `progress`, `done`, `blocked`, or `needs_attention`. All except `no_change` need a 1–2000 character summary. It sends no notification. [`stop: true`](/automation/cron-jobs/managing-jobs#when-plans-change) turns it off. Include [checks](/automation/cron-jobs/delivery#owner-conversation-repair) to request or verify repair.

Use a normal final reply for a visible result and `NO_REPLY` for silence. `blocked` and `needs_attention` stay visible in Automations until a later `progress` or `done`. The last meaningful result is included in the next prompt. `HEARTBEAT.md` is not read.

With `payload.skipIfScratchEmpty: true`, scratch containing only blank text, comments, headings, or empty checklists completes the run without a model call. History shows `Automation scratch is explicitly empty`.

### Command payloads

Command payloads run a process on the Gateway host without a model turn, record stdout/stderr in history, and support `announce`, `webhook`, and `none` delivery.

<Note>
Command payloads run outside agent `tools.exec` policy and approval prompts. For command jobs, on-exit jobs, and Gateway-hosted streams, you need `operator.admin` to create the job, change what runs, enable it, or run it manually. Verified owners with `operator.write` can still pause, rename, delete, or [transfer eligible jobs](/gateway/operator-scopes#automations). If your role requires a sandbox, you can save only a disabled draft; use an `agentTurn` job instead.

When an agent-turn automation's exec needs approval, the run waits for a connected approval surface. **Always allow** grants later occurrences; see [Standing grants for automations](/tools/exec-approvals#standing-grants-for-automations).
</Note>

```bash
openclaw automations create "*/15 * * * *" \
  --name "Queue depth check" \
  --command "scripts/check-queue.sh" \
  --command-cwd "/srv/app" \
  --announce \
  --channel telegram \
  --to "-1001234567890"
```

`--command <shell>` runs through `sh -lc` on macOS and Linux, or `cmd.exe /d /s /c` on Windows (use `cmd.exe` syntax such as `%VAR%`). Use `--command-argv '["node","scripts/report.mjs"]'` for exact arguments without shell parsing. If a Windows job fails with `spawn sh ENOENT`, run `openclaw cron edit <job-id> --command <shell>` to store the Windows shell.

| Flag                          | Effect                                             |
| ----------------------------- | -------------------------------------------------- |
| `--command-cwd`               | Working directory                                  |
| `--command-env KEY=VALUE`     | Environment override (repeatable)                  |
| `--command-input`             | Text written to stdin                              |
| `--timeout-seconds`           | Run timeout; default 10 minutes                    |
| `--no-output-timeout-seconds` | Fail when the process prints nothing for this long |
| `--output-max-bytes`          | Captured output cap                                |

On `automations edit`, `--command-env` replaces all stored overrides; repeat every variable to keep.

Delivery sends stdout, stderr if stdout is empty, or a labeled block for both. Stdout of only `NO_REPLY` posts nothing to chat, even on failure or with stderr. History keeps stderr, as do completion webhooks for successful runs. Exit code `0` records `ok`; a non-zero exit, signal, or timeout records `error` and can trigger failure alerts.

On Linux, leftover child processes are stopped after the command exits (services started with `setsid` keep running). If the Gateway crashes mid-command, the command is not rerun. Scheduled Linux backups need the [full Gateway install](/platforms/linux#cli-and-ssh-alternative).

### Script payloads

Script payloads run JavaScript without an agent turn. They are on by default; `cron.triggers.enabled: false` disables script payloads, condition triggers, and stream schedules. Script jobs support only `main` and `isolated` session targets.

```bash
openclaw automations create "0 * * * *" \
  --name "Hourly queue check" \
  --script ./automation/check-queue.js \
  --script-timeout-seconds 300 \
  --script-tool-budget 50 \
  --session isolated \
  --announce
```

`--script <file|->` reads JavaScript from a file or stdin. `--script-timeout-seconds` defaults to 300 (max 900); `--script-tool-budget` defaults to 50 calls (max 200).

- **Access:** Scripts created through the Gateway (including the CLI) need `operator.write` to use arbitrary tools. A script limited to `sessions_list`, `sessions_history`, and `sessions_search` needs `operator.sessions.read`; one with no tools needs no extra scope. If a job is refused, have an administrator grant write access or narrow its tools. If your role requires a sandbox, use `agentTurn`.
- **Automation actions:** Scripts can use only status, list, get, remove, runs, and `next_check` for their own job. To resume a conversation later, schedule an `agentTurn`.
- **MCP:** Follow the [MCP rules for condition scripts](/automation/cron-jobs/schedules#mcp-tools-in-scripts). Connection time counts against the script timeout and each call against the tool budget.

The script may return an object with these optional fields:

| Field       | Effect                                                                                                                                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notify`    | Text delivered through the job's delivery mode. If omitted, nothing is delivered. For a `main` job, it is posted as a chat notice.                                                                                           |
| `checks`    | [Request repair or verify recovery](/automation/cron-jobs/delivery#owner-conversation-repair) independently of `notify`.                                                                                                     |
| `result`    | A dashboard outcome shaped like `record_result`, for example `{ outcome: "needs_attention", summary: "Disk usage is 96%." }`. Sends nothing.                                                                                 |
| `wake`      | `"now"` processes `notify` (or a compact completion event) in the session immediately. The legacy `"next-heartbeat"` waits for an eligible scheduled automation.                                                             |
| `state`     | JSON state, max 16 KB, saved only after a successful run with confirmed required delivery. The next run receives it as frozen `trigger.state`. A script payload cannot be combined with a condition trigger on the same job. |
| `nextCheck` | A duration such as `"15m"`, valid only for jobs with pacing enabled.                                                                                                                                                         |

Throws, timeouts, exhausted tool budgets, invalid results, and `nextCheck` without pacing are run errors. They count toward backoff and failure alerts, and do not save state.

## Authoring recurring jobs

Keep the model for judgment and move repeatable work into code:

- Put listing, diffing, dedupe, and checkpoints in a workspace script the payload runs in a single `exec` call.
- Keep detailed instructions in a workspace file and reference it from the message (for example, "Follow `scripts/<job>.md`").
- Name the exact tool ids and argument shapes, and cap `toolsAllow` to what the run needs.
- Use a condition trigger only when a separate read-only check can skip the run. Use a [command](#command-payloads) or [script](#script-payloads) payload for entirely mechanical work.
- Throw from JavaScript or exit non-zero from a command on failure. A script that returns an error field still succeeds and triggers no [failure alert](/automation/cron-jobs/delivery#failure-notifications).
- Use a lighter model for summaries, triage, and status checks, with `--fallbacks` to escalate on failure.

## Execution styles

| Style           | `--session` value   | Runs in                                | Best for                        |
| --------------- | ------------------- | -------------------------------------- | ------------------------------- |
| Main session    | `main`              | Owning agent's main session            | Reminders, system events        |
| Isolated        | `isolated`          | Dedicated `cron:<jobId>`               | Reports, background chores      |
| Current session | `current`           | Child run of the creating conversation | Context-aware recurring work    |
| Custom session  | `session:custom-id` | Persistent named session               | Workflows that build on history |

Agent-turn jobs default to the creating conversation when the request carries session context; otherwise (including most CLI and API callers) they default to `isolated`. System events default to `main`; command and script payloads default to `isolated`.

With `announce`, results go to the delivery destination, or to the creating conversation when there is no external route. See [Automation delivery](/automation/cron-jobs/delivery).

### Codex apps in scheduled automations

Automations created in Codex can keep the app access of the thread that created them, within current app policy. They require the same Codex profile and account. Revoked apps, account or runtime changes, and interactive approvals stop the run with a recovery message. See [Native Codex plugins](/plugins/codex-native-plugins#scheduled-automations).

<AccordionGroup>
  <Accordion title="Main session vs current vs isolated vs custom">
    **Main session** jobs use the owning agent’s main session and its context. They do not delay daily or idle resets. Agent turns can announce to a chat, including the owner's DM; system-event and script jobs cannot. Webhook delivery works for all.

    **Current-session** jobs run in their own `cron:<jobId>` session but can read recent messages from the creating conversation. They use its memory, workspace, working directory, and required sandbox. Model and credentials follow the scheduled agent. A removed or archived conversation pauses the job. A removed worktree is [restored](/concepts/managed-worktrees#restore-a-removed-workspace) before the agent runs; if it cannot be, the run fails. Resetting the conversation during a run ends the run.

    **Isolated** jobs run a fresh agent turn each time.

    **Custom sessions** (`session:xxx`) retain context and wait for active work. [Web chat messages wait](/concepts/queue-steering) during scheduled turns. Jobs reuse the saved workspace and worktree; a removed worktree is restored the same way. New sessions start in the agent workspace. Use `delivery: { mode: "none" }` for quiet work.

    To return to the current conversation later (for example, to recheck CI), add a one-shot `at` job with `payload: { kind: "agentTurn", message: "Instructions for your next turn" }` and `sessionTarget: "session:<your session key from Runtime>"`.

    With `session.scope: "global"`, `session:global` targets the agent's global conversation.

  </Accordion>
  <Accordion title="What 'fresh session' means for isolated jobs">
    Each run gets a new transcript and session id. Thinking, fast, and verbose settings, labels, and model or auth overrides you selected carry over. Conversation context, channel routing, send or queue policy, and elevation do not.

    Use **Reset** in the session menu's **Advanced** settings to remove a saved override.

    Messages sent to the job's `cron:<jobId>` session reach only its latest run. Put information later runs need in the payload or [scratch](#job-scratch-and-quiet-results).

  </Accordion>
  <Accordion title="Unattended run contract">
    Isolated automation and hook turns are unattended. Return the deliverable, not a plan or question. Quiet checks return `NO_REPLY` and, if `automations` is allowed, can record `{"action":"record_result","outcome":"no_change"}`. Use `no_change`, not `done`, for routine upkeep so it stays out of **Unread** in the Control UI.

    A completed model run does not prove the task succeeded. A reply that says the task is blocked is ordinary output and does not trigger retries or failure alerts. See [Failure notifications](/automation/cron-jobs/delivery#failure-notifications).

    A trusted job's instructions can ask for a question or plan, and the agent may turn off finished jobs. External hook turns cannot.

  </Accordion>
  <Accordion title="Subagent and Discord delivery">
    A finished child does not resume an isolated automation turn. To act on child results, spawn with `collect: true` and collect them with `agents_wait` before ending the turn. Fire-and-forget is fine when the child's output is the deliverable.

    Delivery sends the final child output. With `delivery.mode: "none"`, it is recorded but not sent. If a child returns only `NO_REPLY` and [missing-answer recovery](/tools/subagents/announce#announce) finds nothing, the automation fails.

    For text-only Discord announce targets, the final text is sent once. Media and structured payloads are delivered separately.

  </Accordion>
</AccordionGroup>
